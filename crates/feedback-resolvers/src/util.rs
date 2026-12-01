use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use feedback_domain::{LineSpan, SafeRelativePath, Sha256Hex};
use unicode_normalization::UnicodeNormalization;

use crate::error::ResolverError;

/// Largest file a resolver reads: sources, sidecars and SyncTeX data (after decompression).
pub const MAX_RESOLVER_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Most files a resolver visits in one workspace walk or include graph.
pub const MAX_RESOLVER_FILES: usize = 4096;

/// Reads a regular file of at most [`MAX_RESOLVER_FILE_BYTES`]; `None` if it is missing,
/// unreadable, not a regular file, or larger.
pub fn read_bounded(path: &Path) -> Option<Vec<u8>> {
    if !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_RESOLVER_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_RESOLVER_FILE_BYTES).then_some(bytes)
}

/// [`read_bounded`] for UTF-8 text.
pub fn read_bounded_to_string(path: &Path) -> Option<String> {
    String::from_utf8(read_bounded(path)?).ok()
}

/// Computes canonical workspace root, rejecting missing or unreadable roots.
pub fn canonicalize_workspace_root(workspace_root: &Path) -> Result<PathBuf, ResolverError> {
    fs::canonicalize(workspace_root).map_err(ResolverError::Io)
}

/// Resolves a validated [`SafeRelativePath`] inside `canonical_root`, rejecting symlink escapes.
pub fn resolve_jailed_path(
    canonical_root: &Path,
    rel: &SafeRelativePath,
) -> Result<PathBuf, ResolverError> {
    let mut joined = canonical_root.to_path_buf();
    for seg in rel.as_str().split('/') {
        joined.push(seg);
    }
    let resolved = fs::canonicalize(&joined).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ResolverError::Io(err)
        } else {
            ResolverError::InvalidPath(rel.to_string())
        }
    })?;
    if !resolved.starts_with(canonical_root) {
        return Err(ResolverError::InvalidPath(rel.to_string()));
    }
    Ok(resolved)
}

/// Resolves a relative or absolute path named by workspace content (SyncTeX `Input:`, Typst
/// `#include`, `typst.toml`) against `base_dir`, returning it as a [`SafeRelativePath`] if it lies
/// inside `canonical_root`.
///
/// The path is checked lexically before the filesystem is touched, so a UNC or other outside
/// path never makes the OS open it (on Windows that would connect to an SMB server).
pub fn jail_external_or_rel_path(
    canonical_root: &Path,
    base_dir: &Path,
    raw_path: &str,
) -> Option<SafeRelativePath> {
    let mut cleaned = raw_path.trim().replace('\\', "/");
    if let Some(rest) = cleaned.strip_prefix("//?/") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            cleaned = rest.to_string();
        }
    }
    if cleaned.is_empty() || cleaned.starts_with("//") {
        return None;
    }

    let candidate_path = Path::new(&cleaned);
    let joined = if candidate_path.has_root() || candidate_path.is_absolute() {
        candidate_path.to_path_buf()
    } else {
        base_dir.join(candidate_path)
    };
    let rel_parts = lexical_rel_parts(canonical_root, &normalize_lexical_path(&joined))?;
    let lexical_rel = SafeRelativePath::new(rel_parts.join("/")).ok()?;

    // Inside the root lexically; now make sure no symlink leads back out.
    let inside = canonical_root.join(rel_parts.iter().collect::<PathBuf>());
    match fs::canonicalize(&inside) {
        Ok(canon) => path_components_to_safe_rel(canon.strip_prefix(canonical_root).ok()?),
        Err(_) => Some(lexical_rel),
    }
}

/// Components of `path` below `root`, compared without the `\\?\` verbatim prefix and, on
/// Windows, case-insensitively.
fn lexical_rel_parts(root: &Path, path: &Path) -> Option<Vec<String>> {
    let root_keys = comparable_components(root)?;
    let path_keys = comparable_components(path)?;
    if path_keys.len() <= root_keys.len() || path_keys[..root_keys.len()] != root_keys[..] {
        return None;
    }
    path.components()
        .skip(root.components().count())
        .map(|comp| match comp {
            Component::Normal(s) => s.to_str().map(str::to_string),
            _ => None,
        })
        .collect()
}

fn comparable_components(path: &Path) -> Option<Vec<String>> {
    use std::path::Prefix;
    path.components()
        .map(|comp| {
            let key = match comp {
                Component::Prefix(prefix) => match prefix.kind() {
                    Prefix::Disk(d) | Prefix::VerbatimDisk(d) => format!("{}:", char::from(d)),
                    Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                        format!("//{}/{}", server.to_str()?, share.to_str()?)
                    }
                    _ => comp.as_os_str().to_str()?.to_string(),
                },
                other => other.as_os_str().to_str()?.to_string(),
            };
            Some(if cfg!(windows) {
                key.to_lowercase()
            } else {
                key
            })
        })
        .collect()
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn path_components_to_safe_rel(rel: &Path) -> Option<SafeRelativePath> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_str()?),
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        SafeRelativePath::new(parts.join("/")).ok()
    }
}
/// Computes SHA-256 of a workspace file if readable.
pub fn hash_workspace_file(abs_path: &Path) -> Option<Sha256Hex> {
    read_bounded(abs_path).map(|bytes| Sha256Hex::hash_bytes(&bytes))
}

/// Computes 0-based byte `(start, content_end)` ranges for every 1-based line in `source`.
pub fn line_byte_ranges(source: &str) -> Vec<(usize, usize)> {
    let mut lines = Vec::new();
    let bytes = source.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel_nl) => {
                let nl = pos + rel_nl;
                let content_end = if nl > pos && bytes[nl - 1] == b'\r' {
                    nl - 1
                } else {
                    nl
                };
                lines.push((pos, content_end));
                pos = nl + 1;
            }
            None => {
                lines.push((pos, bytes.len()));
                pos = bytes.len();
            }
        }
    }
    lines
}

/// Maps a UTF-8 byte index to its 1-based line number (clamped to `[1, lines.len()]`).
pub fn byte_to_line(lines: &[(usize, usize)], byte_idx: usize) -> u32 {
    if lines.is_empty() {
        return 1;
    }
    let idx = lines.partition_point(|&(start, _)| start <= byte_idx);
    let zero_based = idx.saturating_sub(1).min(lines.len() - 1);
    (zero_based + 1) as u32
}

/// Maps `(start_byte, end_byte)` in `source` to a 1-based inclusive [`LineSpan`].
pub fn bytes_to_line_span(
    lines: &[(usize, usize)],
    start_byte: usize,
    end_byte: usize,
) -> LineSpan {
    let s_line = byte_to_line(lines, start_byte);
    let e_pos = end_byte.saturating_sub(1).max(start_byte);
    let e_line = byte_to_line(lines, e_pos).max(s_line);
    LineSpan::new(s_line, e_line)
}

/// Symmetrically normalizes text: NFKC ligature expansion, soft-hyphen removal,
/// line-break de-hyphenation, and whitespace collapse.
pub fn normalize_text(input: &str) -> String {
    let stream: Vec<(usize, char)> = input.char_indices().collect();
    normalize_char_stream(&stream).0
}

/// Normalizes a stream of `(orig_byte_offset, char)` pairs while returning a byte-index map
/// from every byte index in the normalized `String` back to the original source byte offset.
pub fn normalize_char_stream(chars: &[(usize, char)]) -> (String, Vec<usize>) {
    // 1) Strip soft hyphens, zero-width spaces, and `\r` before `\n`; expand NFKC.
    let mut expanded: Vec<(usize, char)> = Vec::with_capacity(chars.len());
    for i in 0..chars.len() {
        let (off, ch) = chars[i];
        if ch == '\u{00AD}' || ch == '\u{200B}' {
            continue;
        }
        if ch == '\r' && chars.get(i + 1).is_some_and(|&(_, next)| next == '\n') {
            continue;
        }
        if ch == '\r' {
            for c in "\n".chars() {
                expanded.push((off, c));
            }
            continue;
        }
        for nfkc_ch in ch.nfkc() {
            expanded.push((off, nfkc_ch));
        }
    }

    // 2) Line-break de-hyphenation: `<alpha>-[ \t]*\n[ \t]*<alpha>` -> `<alpha><alpha>`.
    let mut dehyph: Vec<(usize, char)> = Vec::with_capacity(expanded.len());
    let mut i = 0;
    while i < expanded.len() {
        if expanded[i].1 == '-'
            && dehyph.last().is_some_and(|&(_, prev)| prev.is_alphabetic())
        {
            let mut j = i + 1;
            while j < expanded.len() && (expanded[j].1 == ' ' || expanded[j].1 == '\t') {
                j += 1;
            }
            if j < expanded.len() && expanded[j].1 == '\n' {
                let mut k = j + 1;
                while k < expanded.len() && (expanded[k].1 == ' ' || expanded[k].1 == '\t') {
                    k += 1;
                }
                if k < expanded.len() && expanded[k].1.is_alphabetic() {
                    i = k;
                    continue;
                }
            }
        }
        dehyph.push(expanded[i]);
        i += 1;
    }

    // 3) Collapse whitespace runs to single ASCII space and track per-byte origin offsets.
    let mut out = String::with_capacity(dehyph.len());
    let mut byte_map: Vec<usize> = Vec::with_capacity(dehyph.len() + 1);
    let mut prev_space = false;
    let mut last_off = 0usize;

    for &(off, ch) in &dehyph {
        last_off = off;
        if ch.is_whitespace() {
            if !out.is_empty() && !prev_space {
                out.push(' ');
                byte_map.push(off);
                prev_space = true;
            }
        } else {
            let mut buf = [0u8; 4];
            let encoded = ch.encode_utf8(&mut buf);
            out.push_str(encoded);
            for _ in 0..encoded.len() {
                byte_map.push(off);
            }
            prev_space = false;
        }
    }

    if out.ends_with(' ') {
        out.pop();
        byte_map.pop();
    }
    byte_map.push(last_off);

    (out, byte_map)
}

/// Scores how well surrounding text at `(norm_start..norm_end)` matches optional `prefix`/`suffix`.
pub fn score_affix_context(
    norm_doc: &str,
    norm_start: usize,
    norm_end: usize,
    norm_prefix: &str,
    norm_suffix: &str,
) -> f64 {
    let p_score = if norm_prefix.is_empty() {
        None
    } else {
        let actual_pre = tail_chars(&norm_doc[..norm_start], norm_prefix.chars().count().max(120));
        let denom = norm_prefix.chars().count().max(1) as f64;
        Some(common_suffix_chars(norm_prefix, actual_pre) as f64 / denom)
    };
    let s_score = if norm_suffix.is_empty() {
        None
    } else {
        let actual_suf = head_chars(&norm_doc[norm_end..], norm_suffix.chars().count().max(120));
        let denom = norm_suffix.chars().count().max(1) as f64;
        Some(common_prefix_chars(norm_suffix, actual_suf) as f64 / denom)
    };

    match (p_score, s_score) {
        (Some(p), Some(s)) => 0.5 * p + 0.5 * s,
        (Some(p), None) => p,
        (None, Some(s)) => s,
        (None, None) => 0.5,
    }
}

pub fn tail_chars(s: &str, count: usize) -> &str {
    if count == 0 || s.is_empty() {
        return "";
    }
    let start = s
        .char_indices()
        .rev()
        .take(count)
        .last()
        .map_or(0, |(idx, _)| idx);
    &s[start..]
}

pub fn head_chars(s: &str, count: usize) -> &str {
    if count == 0 || s.is_empty() {
        return "";
    }
    let end = s
        .char_indices()
        .nth(count)
        .map_or(s.len(), |(idx, _)| idx);
    &s[..end]
}

pub fn common_prefix_chars(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(ca, cb)| ca == cb).count()
}

pub fn common_suffix_chars(a: &str, b: &str) -> usize {
    a.chars()
        .rev()
        .zip(b.chars().rev())
        .take_while(|(ca, cb)| ca == cb)
        .count()
}

/// Strips optional leading section numbers (e.g. `"1.1 Methodology"` -> `"methodology"`)
/// for fuzzy outline/heading comparison.
pub fn normalize_heading_title(raw: &str) -> String {
    let trimmed = normalize_text(raw);
    let stripped = trimmed
        .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
        .trim_start();
    stripped.to_lowercase()
}

/// Strips common figure/table caption prefixes (`"Figure 1: ..."`, `"Table 2. ..."`) for caption lookup.
pub fn strip_caption_prefix(raw: &str) -> String {
    let norm = normalize_text(raw);
    let lower = norm.to_lowercase();
    for prefix in ["figure ", "fig. ", "fig ", "table ", "listing ", "algorithm "] {
        if lower.starts_with(prefix) {
            let rest = &norm[prefix.len()..];
            let after_num = rest.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
            if let Some(after_sep) = after_num.trim_start().strip_prefix(':').or_else(|| after_num.trim_start().strip_prefix('.')) {
                return after_sep.trim().to_string();
            }
        }
    }
    norm
}
