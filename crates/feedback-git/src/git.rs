use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use feedback_domain::{
    ArtifactContent, ArtifactTarget, DiffBasis, DiffChangeKind, DiffHunk, DiffLine, DiffLineKind,
    GitDiffFileSummary, MediaType, SafeRelativePath, Sha256Hex,
};

use crate::error::GitError;

const AGENT_FEEDBACK_EXCLUDE_PATHSPEC: &str = ":!.agent-feedback";
const AGENT_FEEDBACK_PREFIX: &str = ".agent-feedback/";

/// A pathspec matching exactly `path`, without glob or magic interpretation. Per-path
/// `:(literal)` keeps the `:!.agent-feedback` exclusion working, which `GIT_LITERAL_PATHSPECS`
/// would turn into a literal path.
fn literal_pathspec(path: &SafeRelativePath) -> String {
    format!(":(literal){}", path.as_str())
}
const TEXT_SNIFF_BYTES: usize = 8192;

const BINARY_EXTENSIONS: &[&str] = &[
    "7z", "a", "avi", "bin", "bmp", "class", "dll", "dmg", "doc", "docx", "dylib", "eot", "exe",
    "flac", "gif", "gz", "ico", "iso", "jar", "jpeg", "jpg", "lib", "mov", "mp3", "mp4", "o",
    "obj", "ogg", "otf", "pdb", "pdf", "png", "ppt", "pptx", "pyc", "pyo", "rar", "so", "tar",
    "tiff", "ttf", "wasm", "wav", "webm", "webp", "woff", "woff2", "xls", "xlsx", "xz", "zip",
];

/// Pure-Rust Git CLI provider executing local `git` commands with `.agent-feedback` exclusion
/// and non-interactive environment guards (`DESIGN.md §4.1`).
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
        if validate_git_rev(rev).is_err() || is_excluded_rel_path(rel_path.as_str()) {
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
        if is_excluded_rel_path(rel_path.as_str()) {
            return None;
        }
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

        let mut base_args = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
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
        raw_args.extend(["--", ".", AGENT_FEEDBACK_EXCLUDE_PATHSPEC]);

        let raw_out = self.run_git_checked(workspace_root, &raw_args)?;
        let raw_entries = parse_raw_z(&raw_out.stdout)?;

        // Collect `--numstat -z` line counts & binary flags.
        let mut stat_args: Vec<&str> = base_args;
        stat_args.extend(["--numstat", "-z"]);
        for rev in &owned_revs {
            stat_args.push(rev);
        }
        stat_args.extend(["--", ".", AGENT_FEEDBACK_EXCLUDE_PATHSPEC]);

        let stat_out = self.run_git_checked(workspace_root, &stat_args)?;
        let numstats = parse_numstat_z(&stat_out.stdout);

        let mut summaries = Vec::with_capacity(raw_entries.len());
        let mut seen_paths = HashMap::<String, usize>::new();

        for raw in raw_entries {
            if is_excluded_rel_path(raw.new_path.as_str())
                || raw
                    .old_path
                    .as_ref()
                    .is_some_and(|p| is_excluded_rel_path(p.as_str()))
            {
                continue;
            }
            let stat = numstats
                .get(&(
                    raw.old_path.as_ref().map(|p| p.as_str().to_string()),
                    raw.new_path.as_str().to_string(),
                ))
                .or_else(|| numstats.get(&(None, raw.new_path.as_str().to_string())))
                .copied()
                .unwrap_or_default();

            let media_type = classify_diff_media_type(&raw.new_path, stat.is_binary);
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
                if seen_paths.contains_key(rel_path.as_str())
                    || is_excluded_rel_path(rel_path.as_str())
                {
                    continue;
                }
                let Ok(abs_path) = resolve_jailed_path(workspace_root, &rel_path) else {
                    continue;
                };
                if !abs_path.is_file() {
                    continue;
                }
                let (is_binary, additions) = inspect_untracked_file(&rel_path, &abs_path);
                let media_type = classify_diff_media_type(&rel_path, is_binary);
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

    /// Reads the structured [`ArtifactContent::Diff`] payload for an [`ArtifactTarget::GitDiffEntry`].
    pub fn read_diff(
        &self,
        workspace_root: &Path,
        target: &ArtifactTarget,
    ) -> Result<ArtifactContent, GitError> {
        let ArtifactTarget::GitDiffEntry {
            new_path,
            old_path,
            change_kind,
            basis,
            media_type,
            ..
        } = target
        else {
            return Err(GitError::InvalidTarget(
                "read_diff requires ArtifactTarget::GitDiffEntry".to_string(),
            ));
        };

        basis.validate()?;
        if is_excluded_rel_path(new_path.as_str())
            || old_path
                .as_ref()
                .is_some_and(|p| is_excluded_rel_path(p.as_str()))
        {
            return Err(GitError::InvalidPath(new_path.to_string()));
        }

        if !self.is_git_repo(workspace_root) {
            return Err(GitError::CommandFailed(format!(
                "`{}` is not inside a git repository",
                workspace_root.display()
            )));
        }

        let mut base_args = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
        let mut owned_revs: Vec<String> = Vec::new();
        let allow_untracked = match basis {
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

        // 1) Fetch raw metadata for blob OIDs and actual change kind.
        let mut raw_args: Vec<&str> = base_args.clone();
        raw_args.extend(["--raw", "-z"]);
        for rev in &owned_revs {
            raw_args.push(rev);
        }
        let old_spec = old_path
            .as_ref()
            .filter(|old| *old != new_path)
            .map(literal_pathspec);
        let new_spec = literal_pathspec(new_path);
        raw_args.push("--");
        if let Some(old) = &old_spec {
            raw_args.push(old);
        }
        raw_args.push(&new_spec);
        raw_args.push(AGENT_FEEDBACK_EXCLUDE_PATHSPEC);

        let raw_out = self.run_git_checked(workspace_root, &raw_args)?;
        let raw_entries = parse_raw_z(&raw_out.stdout)?;
        let matched_raw = raw_entries
            .into_iter()
            .find(|entry| entry.new_path == *new_path || entry.old_path.as_ref() == Some(new_path));

        // 2) Fetch unified patch output.
        let mut patch_args: Vec<&str> = base_args;
        for rev in &owned_revs {
            patch_args.push(rev);
        }
        patch_args.push("--");
        if let Some(old) = &old_spec {
            patch_args.push(old);
        }
        patch_args.push(&new_spec);
        patch_args.push(AGENT_FEEDBACK_EXCLUDE_PATHSPEC);

        let patch_out = self.run_git_checked(workspace_root, &patch_args)?;
        let mut patch_str = String::from_utf8_lossy(&patch_out.stdout).into_owned();

        // Handle untracked working-tree additions via `git diff --no-index`.
        if patch_str.is_empty() && matched_raw.is_none() && allow_untracked {
            if let Ok(abs_path) = resolve_jailed_path(workspace_root, new_path) {
                if abs_path.is_file() && self.is_untracked_file(workspace_root, new_path) {
                    patch_str = self.diff_untracked_file(workspace_root, new_path)?;
                }
            }
        }

        let (hunks, patch_binary) = parse_unified_diff(&patch_str);
        let new_sha256 = self.compute_new_sha256(
            workspace_root,
            basis,
            matched_raw.as_ref().map(|r| r.change_kind).unwrap_or(*change_kind),
            new_path,
        );

        let (resolved_change_kind, resolved_old_path, old_blob_oid, new_blob_oid) =
            match matched_raw {
                Some(raw) => (
                    raw.change_kind,
                    raw.old_path.or_else(|| old_path.clone()),
                    raw.old_blob_oid,
                    raw.new_blob_oid,
                ),
                None => (*change_kind, old_path.clone(), None, None),
            };

        let is_binary = patch_binary
            || (hunks.is_empty()
                && patch_str.is_empty()
                && new_sha256.is_some()
                && matches!(
                    media_type,
                    MediaType::Pdf | MediaType::RasterImage
                ));

        Ok(ArtifactContent::Diff {
            new_path: new_path.clone(),
            old_path: resolved_old_path,
            change_kind: resolved_change_kind,
            basis: basis.clone(),
            media_type: *media_type,
            is_binary,
            old_blob_oid,
            new_blob_oid,
            new_sha256,
            hunks,
            raw_patch: if patch_str.is_empty() {
                None
            } else {
                Some(patch_str)
            },
            old_raw_url: None,
            new_raw_url: None,
        })
    }

    fn compute_new_sha256(
        &self,
        workspace_root: &Path,
        basis: &DiffBasis,
        change_kind: DiffChangeKind,
        new_path: &SafeRelativePath,
    ) -> Option<Sha256Hex> {
        if change_kind == DiffChangeKind::Deleted {
            return None;
        }
        match basis {
            DiffBasis::WorkingTreeVsIndex | DiffBasis::WorkingTreeVsHead { .. } => {
                let abs = resolve_jailed_path(workspace_root, new_path).ok()?;
                let bytes = fs::read(abs).ok()?;
                Some(Sha256Hex::hash_bytes(&bytes))
            }
            DiffBasis::StagedVsHead { .. } => {
                let bytes = self.show_file_in_index(workspace_root, new_path)?;
                Some(Sha256Hex::hash_bytes(&bytes))
            }
            DiffBasis::CommitRange { head_oid, .. } => {
                let bytes = self.show_file_at_rev(workspace_root, head_oid, new_path)?;
                Some(Sha256Hex::hash_bytes(&bytes))
            }
        }
    }

    fn list_untracked_files(&self, workspace_root: &Path) -> Result<Vec<SafeRelativePath>, GitError> {
        let out = self.run_git_checked(
            workspace_root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "-uall",
                "--",
                ".",
                AGENT_FEEDBACK_EXCLUDE_PATHSPEC,
            ],
        )?;
        let mut files = Vec::new();
        for chunk in out.stdout.split(|&b| b == 0) {
            if chunk.len() < 4 {
                continue;
            }
            if &chunk[..3] == b"?? " {
                let raw_path = String::from_utf8_lossy(&chunk[3..]);
                if is_excluded_rel_path(&raw_path) {
                    continue;
                }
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
                "--",
                &literal_pathspec(path),
                AGENT_FEEDBACK_EXCLUDE_PATHSPEC,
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
    /// fsmonitor hook, no textconv or external diff drivers (refused per command), and no
    /// transport, so a partial clone cannot fetch through a configured `core.sshCommand`.
    fn run_git(&self, workspace_root: &Path, args: &[&str]) -> Result<Output, GitError> {
        Command::new("git")
            .args(["-c", "core.quotepath=false"])
            .args(["-c", "core.fsmonitor=false"])
            .args(["-c", "protocol.allow=never"])
            .args(args)
            .current_dir(workspace_root)
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .env("LANG", "C")
            .output()
            .map_err(GitError::from)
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

/// Parses unified diff output (`git diff`) into structured [`DiffHunk`]s and a binary flag.
pub fn parse_unified_diff(patch: &str) -> (Vec<DiffHunk>, bool) {
    let mut hunks = Vec::new();
    let mut is_binary = false;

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

        if raw_line.starts_with("Binary files ") && raw_line.ends_with(" differ")
            || raw_line == "GIT binary patch"
        {
            is_binary = true;
        }
    }

    if let Some(hunk) = current_hunk.take() {
        hunks.push(hunk);
    }

    (hunks, is_binary)
}

/// Classifies a diff entry's [`MediaType`] from its path extension and binary flag.
pub fn classify_diff_media_type(path: &SafeRelativePath, _is_binary: bool) -> MediaType {
    match path.extension().map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("md" | "qmd" | "mdx") => MediaType::Markdown,
        Some("pdf") => MediaType::Pdf,
        Some("svg") => MediaType::Svg,
        Some("png" | "jpg" | "jpeg" | "gif" | "webp") => MediaType::RasterImage,
        _ => MediaType::Text,
    }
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
    old_blob_oid: Option<String>,
    new_blob_oid: Option<String>,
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
        let old_oid = non_zero_oid(parts[2]);
        let new_oid = non_zero_oid(parts[3]);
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
                    old_blob_oid: old_oid,
                    new_blob_oid: new_oid,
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
                    old_blob_oid: old_oid,
                    new_blob_oid: new_oid,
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

fn non_zero_oid(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().all(|b| b == b'0') {
        None
    } else {
        Some(trimmed.to_string())
    }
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

fn is_excluded_rel_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let stripped = normalized.strip_prefix("./").unwrap_or(&normalized);
    stripped == ".agent-feedback" || stripped.starts_with(AGENT_FEEDBACK_PREFIX)
}

fn inspect_untracked_file(rel: &SafeRelativePath, abs_path: &Path) -> (bool, u32) {
    if let Some(ext) = rel.extension().map(|e| e.to_ascii_lowercase()) {
        if BINARY_EXTENSIONS.contains(&ext.as_str()) {
            return (true, 0);
        }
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
    if is_excluded_rel_path(rel.as_str()) {
        return Err(GitError::InvalidPath(rel.to_string()));
    }
    let canonical_root = fs::canonicalize(workspace_root)
        .map_err(|_| GitError::InvalidPath(workspace_root.display().to_string()))?;
    let mut joined = canonical_root.clone();
    for segment in rel.as_str().split('/') {
        joined.push(segment);
    }
    let canonical_target = fs::canonicalize(&joined)
        .map_err(|_| GitError::InvalidPath(rel.to_string()))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(GitError::InvalidPath(rel.to_string()));
    }
    Ok(canonical_target)
}
