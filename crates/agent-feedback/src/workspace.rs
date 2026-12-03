use std::fs;
use std::path::{Path, PathBuf};

use feedback_app::{AppError, FeedbackService, ServiceConfig};
use feedback_domain::{DomainError, LineSpan, SafeRelativePath};

use crate::error::CliError;

/// Discovers the workspace root from `--workspace`, or the nearest ancestor that has comments
/// or contains `.git`, falling back to `std::env::current_dir()`.
pub fn discover_workspace_root(explicit: Option<&Path>) -> Result<PathBuf, CliError> {
    if let Some(path) = explicit {
        if !path.is_dir() {
            return Err(CliError::usage(format!(
                "workspace path `{}` does not exist or is not a directory",
                path.display()
            )));
        }
        return Ok(path.to_path_buf());
    }

    let cwd = std::env::current_dir().map_err(|err| {
        CliError::io(format!("failed to determine current working directory: {err}"))
    })?;

    Ok(find_ancestor_workspace(&cwd).unwrap_or(cwd))
}

/// Searches `start` and its ancestors for a folder with a store or a `.git` entry.
pub fn find_ancestor_workspace(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|dir| ServiceConfig::new(*dir).has_store() || dir.join(".git").exists())
        .map(Path::to_path_buf)
}

/// Resolves a user-supplied target path that exists relative to the current directory (or is
/// absolute) into a workspace-relative POSIX path; any other path is returned as given, for the
/// service to check.
///
/// When `allow_workspace_root_as_none` is `true`, `.` or the workspace root directory itself
/// resolves to `Ok(None)`.
pub fn normalize_target_path(
    service: &FeedbackService,
    raw: &str,
    allow_workspace_root_as_none: bool,
) -> Result<Option<String>, CliError> {
    let trimmed = raw.trim();
    if allow_workspace_root_as_none && matches!(trimmed, "." | "./" | ".\\") {
        return Ok(None);
    }

    let candidate = Path::new(trimmed);
    let resolved = if candidate.is_absolute() {
        Some(candidate.to_path_buf())
    } else if trimmed.is_empty() || has_parent_traversal(trimmed) {
        None
    } else {
        std::env::current_dir()
            .ok()
            .map(|cwd| cwd.join(candidate))
            .filter(|from_cwd| fs::symlink_metadata(from_cwd).is_ok())
    };
    match resolved {
        Some(path) => Ok(
            canonicalize_inside_workspace(service, &path, trimmed, allow_workspace_root_as_none)?
                .map(SafeRelativePath::into_string),
        ),
        None => Ok(Some(trimmed.to_string())),
    }
}

fn canonicalize_inside_workspace(
    service: &FeedbackService,
    path: &Path,
    display_raw: &str,
    allow_workspace_root_as_none: bool,
) -> Result<Option<SafeRelativePath>, CliError> {
    let canon = fs::canonicalize(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            if is_lexical_outside_workspace(service.workspace_root(), path) {
                AppError::PathEscape {
                    path: display_raw.to_string(),
                }
            } else {
                AppError::not_found("workspace file", display_raw)
            }
        } else {
            AppError::PathEscape {
                path: display_raw.to_string(),
            }
        }
    })?;

    let root = service.workspace_root();
    if !canon.starts_with(root) {
        return Err(AppError::PathEscape {
            path: display_raw.to_string(),
        }
        .into());
    }

    if canon == root || (allow_workspace_root_as_none && canon.is_dir()) {
        return if allow_workspace_root_as_none {
            Ok(None)
        } else {
            Err(DomainError::validation_field(
                "path",
                "expected a file path inside the workspace, got workspace root",
            )
            .into())
        };
    }

    let rel_os = canon
        .strip_prefix(root)
        .map_err(|_| AppError::PathEscape {
            path: display_raw.to_string(),
        })?;
    let rel = SafeRelativePath::from_relative_path(rel_os).ok_or_else(|| AppError::PathEscape {
        path: display_raw.to_string(),
    })?;
    Ok(Some(rel))
}

fn is_lexical_outside_workspace(root: &Path, path: &Path) -> bool {
    path.is_absolute() && !path.starts_with(root)
}

fn has_parent_traversal(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|seg| seg == "..")
}

/// Parses `--lines <start>[-<end>]` into a validated 1-based [`LineSpan`].
pub fn parse_line_span(raw: &str) -> Result<LineSpan, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::usage("--lines value must not be empty"));
    }

    let span = if let Some((start_raw, end_raw)) = trimmed.split_once('-') {
        let start = start_raw.trim().parse::<u32>().map_err(|_| {
            CliError::usage(format!(
                "invalid --lines start `{start_raw}` in `{trimmed}`; expected N or N-M"
            ))
        })?;
        let end = end_raw.trim().parse::<u32>().map_err(|_| {
            CliError::usage(format!(
                "invalid --lines end `{end_raw}` in `{trimmed}`; expected N or N-M"
            ))
        })?;
        LineSpan::new(start, end)
    } else {
        let line = trimmed.parse::<u32>().map_err(|_| {
            CliError::usage(format!(
                "invalid --lines value `{trimmed}`; expected N or N-M"
            ))
        })?;
        LineSpan::new(line, line)
    };

    span.validate().map_err(DomainError::from)?;
    Ok(span)
}
