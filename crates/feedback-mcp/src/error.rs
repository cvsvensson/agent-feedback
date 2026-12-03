use feedback_app::AppError;
use feedback_domain::DomainError;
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
    let code = match &err {
        AppError::Store(_) => "store_error",
        _ => err.error_code(),
    };
    let message = match &err {
        AppError::EtagConflict { detail } => format!(
            "etag mismatch for thread `{}`: current etag is `{}` (status: `{}`). \
             Call `get_feedback` to inspect the latest state or retry with expected_etag=\"{}\".",
            detail.item.id,
            detail.etag,
            detail.item.status.as_str(),
            detail.etag
        ),
        _ => err.to_string(),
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
