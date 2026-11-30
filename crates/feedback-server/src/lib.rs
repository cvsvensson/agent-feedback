//! Axum HTTP+WS Browser Studio server and NDJSON stdio JSON-RPC bridge for VS Code.

pub mod auth;
pub mod error;
pub mod routes;
pub mod server;
pub mod static_ui;
pub mod stdio_rpc;

pub use auth::generate_session_token;
pub use error::{ApiError, ApiErrorBody, ApiErrorEnvelope};
pub use routes::{build_router, ApiCapabilities, ApiInfoResponse, AppState};
pub use server::{build_server_router, FeedbackServer, RunningServer, ServerConfig};
