use feedback_app::AppError;
use feedback_domain::{DomainError, FeedbackStatus};
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::ErrorData;
use thiserror::Error;

/// Errors returned when starting or running the stdio MCP server.
#[derive(Debug, Error)]
pub enum McpServerError {
    #[error("MCP initialization failed: {0}")]
    Initialize(Box<rmcp::service::ServerInitializeError>),

    #[error("MCP background task failed: {0}")]
    Join(#[from] tokio::task::JoinError),

    #[error("MCP server terminated unexpectedly: {0}")]
    Runtime(String),
}

impl From<rmcp::service::ServerInitializeError> for McpServerError {
    fn from(err: rmcp::service::ServerInitializeError) -> Self {
        Self::Initialize(Box::new(err))
    }
}

/// Converts application/domain errors from tool execution into caller-visible
/// MCP `CallToolResult::error` payloads (`isError: true`).
pub(crate) fn app_error_to_tool_result(err: AppError) -> CallToolResult {
    let (code, message) = match &err {
        AppError::Domain(domain_err) => (domain_err.error_code(), domain_err.to_string()),
        AppError::PathEscape { .. } => ("path_escape", err.to_string()),
        AppError::NotFound { .. } => ("not_found", err.to_string()),
        AppError::EtagConflict { detail } => {
            let status_label = match detail.item.status {
                FeedbackStatus::Open => "open",
                FeedbackStatus::Resolved => "resolved",
            };
            (
                "etag_conflict",
                format!(
                    "etag mismatch for thread `{}`: current etag is `{}` (status: `{status_label}`). \
                     Call `get_feedback` to inspect the latest state or retry with expected_etag=\"{}\".",
                    detail.item.id, detail.etag, detail.etag
                ),
            )
        }
        AppError::LockTimeout(_) => ("lock_timeout", err.to_string()),
        AppError::Store(_) => ("store_error", err.to_string()),
        AppError::Unsupported(_) => ("unsupported", err.to_string()),
        AppError::Internal(_) => ("internal_error", err.to_string()),
    };

    CallToolResult::error(vec![ContentBlock::text(format!("[{code}] {message}"))])
}

/// Maps application/domain errors from `resources/read` into JSON-RPC protocol errors.
pub(crate) fn app_error_to_mcp_error(err: AppError) -> ErrorData {
    match err {
        AppError::NotFound { .. } | AppError::Domain(DomainError::NotFound { .. }) => {
            ErrorData::resource_not_found(err.to_string(), None)
        }
        AppError::Domain(
            DomainError::Validation(_)
            | DomainError::ShortIdTooShort { .. }
            | DomainError::ShortIdAmbiguous { .. },
        )
        | AppError::PathEscape { .. }
        | AppError::Unsupported(_) => ErrorData::invalid_params(err.to_string(), None),
        other => ErrorData::internal_error(other.to_string(), None),
    }
}
