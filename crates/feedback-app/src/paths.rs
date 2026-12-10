use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use feedback_domain::{
    is_binary_extension, DomainError, MediaType, SafeRelativePath, IGNORED_WORKSPACE_DIRS,
};
use ignore::WalkBuilder;

use crate::error::AppError;

const TEXT_SNIFF_BYTES: usize = 8192;

/// Joins `rel` onto `canonical_root` and verifies that the target (or deepest existing ancestor)
/// stays strictly inside `canonical_root` after symlink resolution.
pub fn resolve_jailed_path(
    canonical_root: &Path,
    rel: &SafeRelativePath,
) -> Result<PathBuf, AppError> {
    let mut joined = canonical_root.to_path_buf();
    for segment in rel.as_str().split('/') {
        joined.push(segment);
    }

    // Check every existing path / ancestor from `joined` up to `canonical_root` for symlink escapes.
    let mut cursor: Option<&Path> = Some(&joined);
    while let Some(candidate) = cursor {
        match fs::symlink_metadata(candidate) {
            Ok(meta) => {
                // Dangling symlinks cannot be canonicalized; reject them as escapes/invalid targets.
                let resolved = fs::canonicalize(candidate).map_err(|_| {
                    if meta.file_type().is_symlink() {
                        AppError::PathEscape {
                            path: rel.as_str().to_string(),
                        }
                    } else {
                        AppError::not_found("workspace file", rel.as_str())
                    }
                })?;

                if !resolved.starts_with(canonical_root) {
                    return Err(AppError::PathEscape {
                        path: rel.as_str().to_string(),
                    });
                }

                // Append any non-existent suffix segments back onto the canonicalized ancestor.
                if candidate == joined {
                    return Ok(resolved);
                }
                let suffix = joined
                    .strip_prefix(candidate)
                    .map_err(|_| AppError::PathEscape {
                        path: rel.as_str().to_string(),
                    })?;
                return Ok(resolved.join(suffix));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if candidate == canonical_root {
                    return Ok(joined);
                }
                cursor = candidate.parent();
            }
            Err(err) => {
                return Err(AppError::Internal(format!(
                    "failed to inspect path `{}`: {err}",
                    rel.as_str()
                )));
            }
        }
    }

    Err(AppError::PathEscape {
        path: rel.as_str().to_string(),
    })
}

/// Parses an untrusted user/query path string, treating traversal (`..`), absolute paths,
/// Windows drive prefixes, UNC paths, and symlink escapes as [`AppError::PathEscape`] (HTTP 403).
pub fn resolve_untrusted_workspace_path(
    canonical_root: &Path,
    raw: &str,
) -> Result<(SafeRelativePath, PathBuf), AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainError::validation_field("path", "path must not be empty").into());
    }
    if trimmed.contains('\0') || trimmed.chars().any(char::is_control) {
        return Err(
            DomainError::validation_field("path", "path must not contain control characters").into(),
        );
    }
    if is_lexical_escape(trimmed) {
        return Err(AppError::PathEscape {
            path: trimmed.to_string(),
        });
    }

    let safe = SafeRelativePath::new(trimmed).map_err(|err| match err {
        DomainError::Validation(_) => AppError::PathEscape {
            path: trimmed.to_string(),
        },
        other => AppError::Domain(other),
    })?;
    let jailed = resolve_jailed_path(canonical_root, &safe)?;
    Ok((safe, jailed))
}

fn is_lexical_escape(raw: &str) -> bool {
    if raw.starts_with('/') || raw.starts_with('\\') {
        return true;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return true;
    }
    raw.split(['/', '\\'])
        .any(|seg| seg == ".." || seg == ".")
}

/// Classifies a workspace file's `MediaType` by extension and UTF-8 content sniffing.
/// Returns `None` for unknown binary blobs.
pub fn classify_workspace_media_type(
    rel: &SafeRelativePath,
    abs_path: &Path,
) -> Result<Option<MediaType>, AppError> {
    if let Some(ext) = rel.extension() {
        if let Some(media_type) = MediaType::from_extension(ext) {
            return Ok(Some(media_type));
        }
        if is_binary_extension(ext) {
            return Ok(None);
        }
    }

    if is_likely_utf8_text(abs_path)? {
        Ok(Some(MediaType::Text))
    } else {
        Ok(None)
    }
}

/// The `Content-Type` for a file at `path`: by its extension, else by `media_type`.
pub fn mime_type_for_path(path: impl AsRef<Path>, media_type: Option<MediaType>) -> &'static str {
    let ext = path.as_ref().extension().and_then(|e| e.to_str());
    if let Some(ext) = ext.map(str::to_ascii_lowercase) {
        match ext.as_str() {
            "pdf" => return "application/pdf",
            "svg" => return "image/svg+xml",
            "png" => return "image/png",
            "jpg" | "jpeg" => return "image/jpeg",
            "gif" => return "image/gif",
            "webp" => return "image/webp",
            "md" | "qmd" | "mdx" => return "text/markdown; charset=utf-8",
            "json" => return "application/json; charset=utf-8",
            "html" | "htm" => return "text/html; charset=utf-8",
            "css" => return "text/css; charset=utf-8",
            "js" | "mjs" | "cjs" => return "application/javascript; charset=utf-8",
            "xml" => return "application/xml; charset=utf-8",
            _ => {}
        }
    }
    match media_type {
        Some(MediaType::Pdf) => "application/pdf",
        Some(MediaType::Svg) => "image/svg+xml",
        Some(MediaType::Markdown) => "text/markdown; charset=utf-8",
        Some(MediaType::Text) => "text/plain; charset=utf-8",
        Some(MediaType::Notebook) => "application/x-ipynb+json",
        Some(MediaType::RasterImage) | None => "application/octet-stream",
    }
}

/// Checks whether a file contains no NUL bytes and starts with valid UTF-8.
pub fn is_likely_utf8_text(path: &Path) -> Result<bool, AppError> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppError::not_found("workspace file", path.display().to_string()));
        }
        Err(err) => {
            return Err(AppError::Internal(format!(
                "failed to open `{}`: {err}",
                path.display()
            )));
        }
    };

    let mut buf = [0u8; TEXT_SNIFF_BYTES];
    let n = file.read(&mut buf).map_err(|err| {
        AppError::Internal(format!("failed to read `{}`: {err}", path.display()))
    })?;
    let sample = &buf[..n];
    if sample.contains(&0) {
        return Ok(false);
    }

    match std::str::from_utf8(sample) {
        Ok(_) => Ok(true),
        Err(err) => {
            // Allow an incomplete multi-byte UTF-8 sequence split right at the 8KB buffer boundary.
            Ok(err.error_len().is_none() && (sample.len() - err.valid_up_to()) < 4)
        }
    }
}

/// RFC 3986 percent-encoding for URL query parameter values.
pub fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(hex_digit(byte >> 4));
                out.push(hex_digit(byte & 0x0f));
            }
        }
    }
    out
}

const fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

/// The workspace's files that ignore files (`.gitignore` and the like) and
/// [`IGNORED_WORKSPACE_DIRS`] leave in and `keep` accepts, with their canonical paths; files
/// whose canonical path leaves the workspace are skipped.
pub(crate) fn workspace_files<'a>(
    canonical_root: &'a Path,
    keep: impl Fn(&SafeRelativePath) -> bool + 'a,
) -> impl Iterator<Item = (SafeRelativePath, PathBuf)> + 'a {
    let mut builder = WalkBuilder::new(canonical_root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !IGNORED_WORKSPACE_DIRS.contains(&name.as_ref())
        });
    builder.build().filter_map(move |entry| {
        let entry = entry.ok()?;
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            return None;
        }
        let rel = SafeRelativePath::from_relative_path(entry.path().strip_prefix(canonical_root).ok()?)?;
        if !keep(&rel) {
            return None;
        }
        let canonical = fs::canonicalize(entry.path()).ok()?;
        canonical
            .starts_with(canonical_root)
            .then_some((rel, canonical))
    })
}
