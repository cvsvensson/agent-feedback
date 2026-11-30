use std::fs;
use std::path::{Path, PathBuf};

use feedback_app::{AppError, FeedbackService};
use feedback_domain::{Author, DomainError, LineSpan, SafeRelativePath};

use crate::error::CliError;

/// Discovers the workspace root from `--workspace`, or the nearest ancestor containing
/// `.agent-feedback` / `.git`, falling back to `std::env::current_dir()`.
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

/// Searches `start` and its ancestors for `.agent-feedback` or `.git`.
pub fn find_ancestor_workspace(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|ancestor| ancestor.join(".agent-feedback").exists() || ancestor.join(".git").exists())
        .map(Path::to_path_buf)
}

/// Normalizes a user-supplied target path into a jailed workspace-relative POSIX path.
///
/// When `allow_workspace_root_as_none` is `true`, `.` or the workspace root directory itself
/// resolves to `Ok(None)`. Escapes outside `service.workspace_root()` fail with exit code `2`.
pub fn normalize_target_path(
    service: &FeedbackService,
    raw: &str,
    allow_workspace_root_as_none: bool,
) -> Result<Option<SafeRelativePath>, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainError::validation_field("path", "path must not be empty").into());
    }
    if trimmed.contains('\0') || trimmed.chars().any(char::is_control) {
        return Err(
            DomainError::validation_field("path", "path must not contain control characters").into(),
        );
    }

    if trimmed == "." || trimmed == "./" || trimmed == ".\\" {
        return if allow_workspace_root_as_none {
            Ok(None)
        } else {
            Err(DomainError::validation_field(
                "path",
                "expected a file path inside the workspace, got `.`",
            )
            .into())
        };
    }

    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return canonicalize_inside_workspace(service, candidate, trimmed, allow_workspace_root_as_none);
    }

    if !has_parent_traversal(trimmed) {
        if let Ok(cwd) = std::env::current_dir() {
            let from_cwd = cwd.join(candidate);
            if fs::symlink_metadata(&from_cwd).is_ok() {
                return canonicalize_inside_workspace(
                    service,
                    &from_cwd,
                    trimmed,
                    allow_workspace_root_as_none,
                );
            }
        }
    }

    let safe_rel = SafeRelativePath::from_lossy_platform_path(trimmed).map_err(|err| match err {
        DomainError::Validation(_) => AppError::PathEscape {
            path: trimmed.to_string(),
        },
        other => AppError::Domain(other),
    })?;
    let _ = service.resolve_jailed_path(&safe_rel)?;
    Ok(Some(safe_rel))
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
    let posix = path_to_posix(rel_os).ok_or_else(|| AppError::PathEscape {
        path: display_raw.to_string(),
    })?;
    Ok(Some(SafeRelativePath::new(posix)?))
}

fn is_lexical_outside_workspace(root: &Path, path: &Path) -> bool {
    path.is_absolute() && !path.starts_with(root)
}

fn has_parent_traversal(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|seg| seg == "..")
}

fn path_to_posix(rel: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(seg) => parts.push(seg.to_str()?),
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Normalizes a `--path` filter string into POSIX workspace-relative syntax without requiring the file on disk.
pub fn normalize_filter_path(raw: &str) -> Result<String, CliError> {
    let safe = SafeRelativePath::from_lossy_platform_path(raw.trim())?;
    Ok(safe.into_string())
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

pub fn build_human_author(name: Option<String>) -> Result<Author, CliError> {
    let resolved = match name {
        Some(explicit) => explicit,
        None => std::env::var("AGENT_FEEDBACK_AUTHOR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("USER")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .or_else(|| {
                std::env::var("USERNAME")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .unwrap_or_else(|| "Human".to_string()),
    };
    let author = Author::human(resolved);
    author.validate().map_err(DomainError::from)?;
    Ok(author)
}

pub fn build_agent_author(name: Option<String>) -> Result<Author, CliError> {
    let resolved = match name {
        Some(explicit) => explicit,
        None => std::env::var("AGENT_FEEDBACK_AGENT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "agent".to_string()),
    };
    let author = Author::agent(resolved);
    author.validate().map_err(DomainError::from)?;
    Ok(author)
}
