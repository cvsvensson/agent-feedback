use feedback_app::AppError;
use feedback_domain::{DomainError, FeedbackDetail};
use feedback_store::StoreError;
use serde::Serialize;

/// Unified CLI error mapped deterministically to exit codes `1..=6` (`DESIGN.md §7.2`).
#[derive(Debug)]
pub enum CliError {
    App(AppError),
    Usage {
        message: String,
    },
    UnsupportedCommand {
        command: &'static str,
        milestone: &'static str,
    },
    Io(String),
}

impl CliError {
    pub fn usage(message: impl Into<String>) -> Self {
        Self::Usage {
            message: message.into(),
        }
    }

    pub fn unsupported_command(command: &'static str, milestone: &'static str) -> Self {
        Self::UnsupportedCommand { command, milestone }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::Io(message.into())
    }

    /// Deterministic CLI exit code (`DESIGN.md §7.2`):
    /// - `1`: I/O or internal error
    /// - `2`: Validation / usage / path-escape / unsupported command error
    /// - `3`: Not found / ambiguous short ID
    /// - `4`: ETag optimistic concurrency conflict
    /// - `5`: Invalid state transition / unauthorized actor
    /// - `6`: Lock timeout
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::App(err) => err.exit_code(),
            Self::Usage { .. } | Self::UnsupportedCommand { .. } => 2,
            Self::Io(_) => 1,
        }
    }

    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::App(app_err) => app_error_code(app_err),
            Self::Usage { .. } => "validation_error",
            Self::UnsupportedCommand { .. } => "unsupported",
            Self::Io(_) => "internal_error",
        }
    }

    pub fn details(&self) -> Option<&FeedbackDetail> {
        match self {
            Self::App(AppError::EtagConflict { detail }) => Some(detail.as_ref()),
            _ => None,
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::App(err) => write!(f, "{err}"),
            Self::Usage { message } => write!(f, "{message}"),
            Self::UnsupportedCommand { command, milestone } => write!(
                f,
                "subcommand `{command}` is not implemented yet (scheduled for {milestone})"
            ),
            Self::Io(message) => write!(f, "{message}"),
        }
    }
}

impl From<AppError> for CliError {
    fn from(err: AppError) -> Self {
        Self::App(err)
    }
}

impl From<DomainError> for CliError {
    fn from(err: DomainError) -> Self {
        Self::App(AppError::Domain(err))
    }
}

impl From<StoreError> for CliError {
    fn from(err: StoreError) -> Self {
        Self::App(AppError::from(err))
    }
}

const fn app_error_code(err: &AppError) -> &'static str {
    match err {
        AppError::Domain(domain_err) => domain_err.error_code(),
        AppError::PathEscape { .. } => "path_escape",
        AppError::NotFound { .. } => "not_found",
        AppError::EtagConflict { .. } => "etag_conflict",
        AppError::LockTimeout(_) => "lock_timeout",
        AppError::Unsupported(_) => "unsupported",
        AppError::Store(store_err) => match store_err {
            StoreError::Domain(domain_err) => domain_err.error_code(),
            StoreError::EtagConflict { .. } => "etag_conflict",
            StoreError::LockTimeout { .. } => "lock_timeout",
            StoreError::CorruptThreadFile { .. }
            | StoreError::Io { .. }
            | StoreError::Serialization(_) => "internal_error",
        },
        AppError::Internal(_) => "internal_error",
    }
}

#[derive(Serialize)]
struct ErrorEnvelope<'a> {
    error: ErrorBody<'a>,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'static str,
    message: &'a str,
    exit_code: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<&'a FeedbackDetail>,
}

/// Prints a formatted error (`--json` structured envelope or human text) to `stderr`.
pub fn print_error(err: &CliError, json: bool) {
    let message = err.to_string();
    if json {
        let envelope = ErrorEnvelope {
            error: ErrorBody {
                code: err.error_code(),
                message: &message,
                exit_code: err.exit_code(),
                details: err.details(),
            },
        };
        if let Ok(serialized) = serde_json::to_string_pretty(&envelope) {
            eprintln!("{serialized}");
            return;
        }
    }

    eprintln!("error: {message}");
    if let Some(detail) = err.details() {
        eprintln!(
            "hint: current thread `{}` etag is `{}`",
            detail.item.id.short_id(),
            detail.etag
        );
    }
}

/// Prints a raw `clap` usage error in the same structured format when `--json` is active.
pub fn print_usage_error(message: &str, json: bool) {
    let err = CliError::usage(message.trim_end());
    print_error(&err, json);
}
