use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use feedback_domain::{
    is_binary_extension, ArtifactTarget, DiffBasis, DiffChangeKind, GitDiffFileSummary, MediaType,
    SafeRelativePath,
};

use crate::error::GitError;

/// A pathspec matching exactly `path`, without glob or magic interpretation.
fn literal_pathspec(path: &SafeRelativePath) -> String {
    format!(":(literal){}", path.as_str())
}
const TEXT_SNIFF_BYTES: usize = 8192;

/// Pure-Rust Git CLI provider executing local `git` commands with non-interactive environment
/// guards (`DESIGN.md §4.1`).
#[derive(Debug, Default, Clone, Copy)]
pub struct CliGitProvider;

impl CliGitProvider {
    pub fn new() -> Self {
        Self
    }

    /// Returns `true` if `workspace_root` resides inside a Git working tree.
    pub fn is_git_repo(&self, workspace_root: &Path) -> bool {
        let Ok(out) = self.run_git(workspace_root, &["rev-parse", "--is-inside-work-tree"]) else {
            return false;
        };
        out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "true"
    }

    /// Returns the current `HEAD` commit OID, or `None` if not a Git repo or `HEAD` is unborn.
    pub fn head_oid(&self, workspace_root: &Path) -> Option<String> {
        let out = self
            .run_git(workspace_root, &["rev-parse", "--verify", "--quiet", "HEAD"])
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if oid.is_empty() {
            None
        } else {
            Some(oid)
        }
    }

    /// Reads the raw bytes of `rel_path` at revision `rev` via `git show <rev>:<path>`.
    pub fn show_file_at_rev(
        &self,
        workspace_root: &Path,
        rev: &str,
        rel_path: &SafeRelativePath,
    ) -> Option<Vec<u8>> {
        if validate_git_rev(rev).is_err() {
            return None;
        }
        let spec = format!("{rev}:{}", rel_path.as_str());
        let out = self.run_git(workspace_root, &["show", &spec]).ok()?;
        if out.status.success() {
            Some(out.stdout)
        } else {
            None
        }
    }

    /// Reads the raw bytes of `rel_path` currently staged in the Git index (`git show :<path>`).
    pub fn show_file_in_index(
        &self,
        workspace_root: &Path,
        rel_path: &SafeRelativePath,
    ) -> Option<Vec<u8>> {
        let spec = format!(":{}", rel_path.as_str());
        let out = self.run_git(workspace_root, &["show", &spec]).ok()?;
        if out.status.success() {
            Some(out.stdout)
        } else {
            None
        }
    }

    /// Lists changed files across the requested [`DiffBasis`] (defaulting to [`DiffBasis::WorkingTreeVsIndex`]).
    pub fn list_diffs(
        &self,
        workspace_root: &Path,
        basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, GitError> {
        if !self.is_git_repo(workspace_root) {
            return Ok(Vec::new());
        }

        let effective_basis = basis.cloned().unwrap_or(DiffBasis::WorkingTreeVsIndex);
        effective_basis.validate()?;

        let mut base_args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--ignore-submodules=dirty",
            "-M",
        ];
        let mut owned_revs: Vec<String> = Vec::new();
        let include_untracked = match &effective_basis {
            DiffBasis::WorkingTreeVsIndex => true,
            DiffBasis::WorkingTreeVsHead { head_oid } => {
                validate_git_rev(head_oid)?;
                owned_revs.push(head_oid.clone());
                true
            }
            DiffBasis::StagedVsHead { head_oid } => {
                validate_git_rev(head_oid)?;
                base_args.push("--cached");
                owned_revs.push(head_oid.clone());
                false
            }
            DiffBasis::CommitRange {
                base_oid, head_oid, ..
            } => {
                validate_git_rev(base_oid)?;
                validate_git_rev(head_oid)?;
                owned_revs.push(base_oid.clone());
                owned_revs.push(head_oid.clone());
                false
            }
        };

        // Collect `--raw -z` metadata (change kind + blob OIDs).
        let mut raw_args: Vec<&str> = base_args.clone();
        raw_args.extend(["--raw", "-z"]);
        for rev in &owned_revs {
            raw_args.push(rev);
        }
        raw_args.extend(["--", "."]);

        let raw_out = self.run_git_checked(workspace_root, &raw_args)?;
        let raw_entries = parse_raw_z(&raw_out.stdout)?;

        // Collect `--numstat -z` line counts & binary flags.
        let mut stat_args: Vec<&str> = base_args;
        stat_args.extend(["--numstat", "-z"]);
        for rev in &owned_revs {
            stat_args.push(rev);
        }
        stat_args.extend(["--", "."]);

        let stat_out = self.run_git_checked(workspace_root, &stat_args)?;
        let numstats = parse_numstat_z(&stat_out.stdout);

        let mut summaries = Vec::with_capacity(raw_entries.len());
        let mut seen_paths = HashMap::<String, usize>::new();

        for raw in raw_entries {
            let stat = numstats
                .get(&(
                    raw.old_path.as_ref().map(|p| p.as_str().to_string()),
                    raw.new_path.as_str().to_string(),
                ))
                .or_else(|| numstats.get(&(None, raw.new_path.as_str().to_string())))
                .copied()
                .unwrap_or_default();

            let media_type = diff_media_type(&raw.new_path);
            let idx = summaries.len();
            seen_paths.insert(raw.new_path.as_str().to_string(), idx);
            summaries.push(GitDiffFileSummary {
                new_path: raw.new_path,
                old_path: raw.old_path,
                change_kind: raw.change_kind,
                media_type,
                basis: effective_basis.clone(),
                additions: stat.additions,
                deletions: stat.deletions,
                is_binary: stat.is_binary,
                open_count: 0,
                resolved_count: 0,
                total_count: 0,
            });
        }

        if include_untracked {
            for rel_path in self.list_untracked_files(workspace_root)? {
                if seen_paths.contains_key(rel_path.as_str()) {
                    continue;
                }
                let Ok(abs_path) = resolve_jailed_path(workspace_root, &rel_path) else {
                    continue;
                };
                if !abs_path.is_file() {
                    continue;
                }
                let (is_binary, additions) = inspect_untracked_file(&rel_path, &abs_path);
                let media_type = diff_media_type(&rel_path);
                summaries.push(GitDiffFileSummary {
                    new_path: rel_path,
                    old_path: None,
                    change_kind: DiffChangeKind::Added,
                    media_type,
                    basis: effective_basis.clone(),
                    additions,
                    deletions: 0,
                    is_binary,
                    open_count: 0,
                    resolved_count: 0,
                    total_count: 0,
                });
            }
        }

        summaries.sort_by(|a, b| a.new_path.cmp(&b.new_path));
        Ok(summaries)
    }

    /// The unified `git diff` patch for an [`ArtifactTarget::GitDiffEntry`]; empty when the
    /// entry has no change.
    pub fn read_patch(
        &self,
        workspace_root: &Path,
        target: &ArtifactTarget,
    ) -> Result<String, GitError> {
        let ArtifactTarget::GitDiffEntry {
            new_path,
            old_path,
            basis,
            ..
        } = target
        else {
            return Err(GitError::InvalidTarget(
                "read_patch requires ArtifactTarget::GitDiffEntry".to_string(),
            ));
        };

        basis.validate()?;

        if !self.is_git_repo(workspace_root) {
            return Err(GitError::CommandFailed(format!(
                "`{}` is not inside a git repository",
                workspace_root.display()
            )));
        }

        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--ignore-submodules=dirty",
            "-M",
        ];
        let allow_untracked = match basis {
            DiffBasis::WorkingTreeVsIndex => true,
            DiffBasis::WorkingTreeVsHead { head_oid } => {
                validate_git_rev(head_oid)?;
                args.push(head_oid.as_str());
                true
            }
            DiffBasis::StagedVsHead { head_oid } => {
                validate_git_rev(head_oid)?;
                args.extend(["--cached", head_oid.as_str()]);
                false
            }
            DiffBasis::CommitRange {
                base_oid, head_oid, ..
            } => {
                validate_git_rev(base_oid)?;
                validate_git_rev(head_oid)?;
                args.extend([base_oid.as_str(), head_oid.as_str()]);
                false
            }
        };

        let old_spec = old_path
            .as_ref()
            .filter(|old| *old != new_path)
            .map(literal_pathspec);
        let new_spec = literal_pathspec(new_path);
        args.push("--");
        if let Some(old) = &old_spec {
            args.push(old);
        }
        args.push(&new_spec);

        let out = self.run_git_checked(workspace_root, &args)?;
        let patch = String::from_utf8_lossy(&out.stdout).into_owned();

        if patch.is_empty() && allow_untracked {
            if let Ok(abs_path) = resolve_jailed_path(workspace_root, new_path) {
                if abs_path.is_file() && self.is_untracked_file(workspace_root, new_path) {
                    return self.diff_untracked_file(workspace_root, new_path);
                }
            }
        }
        Ok(patch)
    }

    fn list_untracked_files(&self, workspace_root: &Path) -> Result<Vec<SafeRelativePath>, GitError> {
        let out = self.run_git_checked(
            workspace_root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "-uall",
                "--ignore-submodules=dirty",
                "--",
                ".",
            ],
        )?;
        let mut files = Vec::new();
        for chunk in out.stdout.split(|&b| b == 0) {
            if chunk.len() < 4 {
                continue;
            }
            if &chunk[..3] == b"?? " {
                let raw_path = String::from_utf8_lossy(&chunk[3..]);
                if let Ok(rel) = SafeRelativePath::from_lossy_platform_path(&raw_path) {
                    files.push(rel);
                }
            }
        }
        Ok(files)
    }

    fn is_untracked_file(&self, workspace_root: &Path, path: &SafeRelativePath) -> bool {
        let Ok(out) = self.run_git(
            workspace_root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "-uall",
                "--ignore-submodules=dirty",
                "--",
                &literal_pathspec(path),
            ],
        ) else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        out.stdout
            .split(|&b| b == 0)
            .any(|chunk| chunk.starts_with(b"?? "))
    }

    fn diff_untracked_file(
        &self,
        workspace_root: &Path,
        rel_path: &SafeRelativePath,
    ) -> Result<String, GitError> {
        let out = self.run_git(
            workspace_root,
            &[
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--",
                "/dev/null",
                rel_path.as_str(),
            ],
        )?;
        // `git diff --no-index` exits 0 if equal, 1 if differences exist, >1 on error.
        match out.status.code() {
            Some(0) | Some(1) => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
            _ => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                Err(GitError::CommandFailed(format!(
                    "git diff --no-index failed: {}",
                    stderr.trim()
                )))
            }
        }
    }

    /// Runs `git` so that repository configuration cannot make it run other programs: no
    /// fsmonitor hook, no hooks from the hooks directory or from `hook.<name>.*` config
    /// (refreshing the index runs `post-index-change`), every configured clean/smudge filter
    /// blanked, no textconv or external diff drivers (refused per command), and no transport,
    /// so a partial clone cannot fetch through a configured `core.sshCommand`. Commands that
    /// read the worktree must pass `--ignore-submodules=dirty`: a submodule's git reads only
    /// the submodule's own config, whose filters are not blanked here.
    fn run_git(&self, workspace_root: &Path, args: &[&str]) -> Result<Output, GitError> {
        let mut cmd = git_command(workspace_root);
        // `--config-env` splits at the last `=`, so names containing `=` stay intact.
        for (section, name) in configured_subsections(workspace_root)? {
            if section == "filter" {
                for var in ["clean", "smudge", "process", "required"] {
                    cmd.arg(format!("--config-env=filter.{name}.{var}={EMPTY_ENV}"));
                }
            } else {
                cmd.arg(format!("--config-env=hook.{name}.enabled={FALSE_ENV}"));
            }
        }
        cmd.args(args).output().map_err(GitError::from)
    }

    fn run_git_checked(&self, workspace_root: &Path, args: &[&str]) -> Result<Output, GitError> {
        let out = self.run_git(workspace_root, args)?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(GitError::CommandFailed(format!(
                "git {} exited with {}: {}",
                args.join(" "),
                out.status,
                stderr.trim()
            )));
        }
        Ok(out)
    }
}

const EMPTY_ENV: &str = "AGENT_FEEDBACK_GIT_EMPTY";
const FALSE_ENV: &str = "AGENT_FEEDBACK_GIT_FALSE";

fn git_command(workspace_root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.quotepath=false"])
        .args(["-c", "core.fsmonitor=false"])
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(["-c", "protocol.allow=never"])
        .current_dir(workspace_root)
        .env(EMPTY_ENV, "")
        .env(FALSE_ENV, "false")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("LANG", "C");
    cmd
}

/// The `(section, name)` of every `filter.<name>.*` and `hook.<name>.*` key in the effective
/// configuration.
fn configured_subsections(workspace_root: &Path) -> Result<BTreeSet<(String, String)>, GitError> {
    let out = git_command(workspace_root)
        .args(["config", "-z", "--name-only", "--get-regexp", r"^(filter|hook)\."])
        .output()?;
    // `git config --get-regexp` exits 1 when no key matches.
    if !out.status.success() && out.status.code() != Some(1) {
        return Err(GitError::CommandFailed(format!(
            "git config exited with {}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(out
        .stdout
        .split(|&b| b == 0)
        .filter_map(|key| {
            let key = std::str::from_utf8(key).ok()?;
            let (section, rest) = key.split_once('.')?;
            let (name, _var) = rest.rsplit_once('.')?;
            Some((section.to_string(), name.to_string()))
        })
        .collect())
}

/// Line classification inside a parsed unified diff hunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DiffLineKind {
    Context,
    Added,
    Deleted,
    NoNewline,
}

#[derive(Debug, Clone)]
pub(crate) struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone)]
pub(crate) struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<DiffLine>,
}

/// Parses unified diff output (`git diff`) into [`DiffHunk`]s.
pub(crate) fn parse_unified_diff(patch: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();

    let mut current_hunk: Option<DiffHunk> = None;
    let mut cur_old: u32 = 0;
    let mut cur_new: u32 = 0;

    for raw_line in patch.lines() {
        if raw_line.starts_with("@@ ") {
            if let Some(hunk) = current_hunk.take() {
                hunks.push(hunk);
            }
            if let Some((old_start, old_count, new_start, new_count)) = parse_hunk_header(raw_line)
            {
                cur_old = old_start;
                cur_new = new_start;
                current_hunk = Some(DiffHunk {
                    header: raw_line.to_string(),
                    old_start,
                    old_count,
                    new_start,
                    new_count,
                    lines: Vec::new(),
                });
            }
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            if let Some(rest) = raw_line.strip_prefix(' ') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(cur_old),
                    new_line: Some(cur_new),
                    content: rest.to_string(),
                });
                cur_old += 1;
                cur_new += 1;
                continue;
            }
            if let Some(rest) = raw_line.strip_prefix('+') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_line: None,
                    new_line: Some(cur_new),
                    content: rest.to_string(),
                });
                cur_new += 1;
                continue;
            }
            if let Some(rest) = raw_line.strip_prefix('-') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Deleted,
                    old_line: Some(cur_old),
                    new_line: None,
                    content: rest.to_string(),
                });
                cur_old += 1;
                continue;
            }
            if raw_line.starts_with('\\') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::NoNewline,
                    old_line: None,
                    new_line: None,
                    content: raw_line.to_string(),
                });
                continue;
            }
            if raw_line.is_empty()
                && cur_old < hunk.old_start + hunk.old_count
                && cur_new < hunk.new_start + hunk.new_count
            {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(cur_old),
                    new_line: Some(cur_new),
                    content: String::new(),
                });
                cur_old += 1;
                cur_new += 1;
                continue;
            }

            // Leaving the hunk (e.g. next `diff --git` header).
            if let Some(finished) = current_hunk.take() {
                hunks.push(finished);
            }
        }
    }

    if let Some(hunk) = current_hunk.take() {
        hunks.push(hunk);
    }

    hunks
}

fn diff_media_type(path: &SafeRelativePath) -> MediaType {
    path.extension()
        .and_then(MediaType::from_extension)
        .unwrap_or(MediaType::Text)
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32)> {
    let rest = line.strip_prefix("@@ -")?;
    let end_marker = rest.find(" @@")?;
    let coords = &rest[..end_marker];
    let (old_part, new_part) = coords.split_once(" +")?;
    let (old_start, old_count) = parse_range_pair(old_part)?;
    let (new_start, new_count) = parse_range_pair(new_part)?;
    Some((old_start, old_count, new_start, new_count))
}

fn parse_range_pair(part: &str) -> Option<(u32, u32)> {
    match part.split_once(',') {
        Some((start_str, count_str)) => {
            let start = start_str.parse::<u32>().ok()?;
            let count = count_str.parse::<u32>().ok()?;
            Some((start, count))
        }
        None => {
            let start = part.parse::<u32>().ok()?;
            Some((start, 1))
        }
    }
}

#[derive(Debug, Clone)]
struct RawDiffEntry {
    change_kind: DiffChangeKind,
    old_path: Option<SafeRelativePath>,
    new_path: SafeRelativePath,
}

fn parse_raw_z(stdout: &[u8]) -> Result<Vec<RawDiffEntry>, GitError> {
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut entries = Vec::new();
    let mut i = 0;

    while i < tokens.len() {
        let token = tokens[i];
        if token.is_empty() {
            i += 1;
            continue;
        }
        let header = String::from_utf8_lossy(token);
        if !header.starts_with(':') {
            i += 1;
            continue;
        }
        let parts: Vec<&str> = header[1..].split_whitespace().collect();
        if parts.len() < 5 {
            i += 1;
            continue;
        }
        let status = parts[4];
        let status_char = status.chars().next().unwrap_or('M');

        match status_char {
            'R' | 'C' => {
                if i + 2 >= tokens.len() {
                    break;
                }
                let old_str = String::from_utf8_lossy(tokens[i + 1]);
                let new_str = String::from_utf8_lossy(tokens[i + 2]);
                i += 3;

                let Ok(old_path) = SafeRelativePath::from_lossy_platform_path(&old_str) else {
                    continue;
                };
                let Ok(new_path) = SafeRelativePath::from_lossy_platform_path(&new_str) else {
                    continue;
                };
                entries.push(RawDiffEntry {
                    change_kind: if status_char == 'R' {
                        DiffChangeKind::Renamed
                    } else {
                        DiffChangeKind::Copied
                    },
                    old_path: Some(old_path),
                    new_path,
                });
            }
            _ => {
                if i + 1 >= tokens.len() {
                    break;
                }
                let path_str = String::from_utf8_lossy(tokens[i + 1]);
                i += 2;

                let Ok(path) = SafeRelativePath::from_lossy_platform_path(&path_str) else {
                    continue;
                };
                let change_kind = match status_char {
                    'A' => DiffChangeKind::Added,
                    'D' => DiffChangeKind::Deleted,
                    _ => DiffChangeKind::Modified,
                };
                entries.push(RawDiffEntry {
                    change_kind,
                    old_path: None,
                    new_path: path,
                });
            }
        }
    }

    Ok(entries)
}

#[derive(Debug, Clone, Copy, Default)]
struct NumStat {
    additions: u32,
    deletions: u32,
    is_binary: bool,
}

type NumStatKey = (Option<String>, String);

fn parse_numstat_z(stdout: &[u8]) -> HashMap<NumStatKey, NumStat> {
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut map = HashMap::new();
    let mut i = 0;

    while i < tokens.len() {
        let token = tokens[i];
        if token.is_empty() {
            i += 1;
            continue;
        }
        let line = String::from_utf8_lossy(token);
        let mut cols = line.splitn(3, '\t');
        let Some(add_str) = cols.next() else {
            i += 1;
            continue;
        };
        let Some(del_str) = cols.next() else {
            i += 1;
            continue;
        };
        let Some(path_part) = cols.next() else {
            i += 1;
            continue;
        };

        let is_binary = add_str == "-" && del_str == "-";
        let stat = NumStat {
            additions: add_str.parse::<u32>().unwrap_or(0),
            deletions: del_str.parse::<u32>().unwrap_or(0),
            is_binary,
        };

        if path_part.is_empty() {
            // Rename/copy format in `-z`: `<add>\t<del>\t\0<old_path>\0<new_path>\0`.
            if i + 2 < tokens.len() {
                let old_str = String::from_utf8_lossy(tokens[i + 1]).into_owned();
                let new_str = String::from_utf8_lossy(tokens[i + 2]).into_owned();
                map.insert((Some(old_str), new_str), stat);
                i += 3;
                continue;
            }
            i += 1;
        } else {
            map.insert((None, path_part.to_string()), stat);
            i += 1;
        }
    }

    map
}

fn validate_git_rev(rev: &str) -> Result<(), GitError> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(GitError::InvalidTarget(format!(
            "invalid git revision `{rev}`"
        )));
    }
    Ok(())
}


fn inspect_untracked_file(rel: &SafeRelativePath, abs_path: &Path) -> (bool, u32) {
    if rel.extension().is_some_and(is_binary_extension) {
        return (true, 0);
    }
    let Ok(mut file) = File::open(abs_path) else {
        return (false, 0);
    };
    let mut sniff = [0u8; TEXT_SNIFF_BYTES];
    let Ok(n) = file.read(&mut sniff) else {
        return (false, 0);
    };
    if sniff[..n].contains(&0) {
        return (true, 0);
    }
    let Ok(bytes) = fs::read(abs_path) else {
        return (false, 0);
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return (true, 0);
    };
    let lines = u32::try_from(text.lines().count()).unwrap_or(u32::MAX);
    (false, lines)
}

pub(crate) fn resolve_jailed_path(
    workspace_root: &Path,
    rel: &SafeRelativePath,
) -> Result<PathBuf, GitError> {
    let canonical_root = fs::canonicalize(workspace_root)
        .map_err(|_| GitError::InvalidPath(workspace_root.display().to_string()))?;
    feedback_resolvers::util::resolve_jailed_path(&canonical_root, rel)
        .map_err(|_| GitError::InvalidPath(rel.to_string()))
}
