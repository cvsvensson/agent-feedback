#![forbid(unsafe_code)]
//! Axum HTTP+WS single-file viewer server and NDJSON stdio JSON-RPC 2.0 bridge.

pub mod auth;
pub mod error;
pub mod routes;
pub mod server;
pub mod static_ui;
pub mod stdio_rpc;

pub use auth::generate_session_token;
pub use error::{ApiError, ApiErrorBody, ApiErrorEnvelope};
pub use routes::{build_router, ApiInfoResponse, AppState};
pub use server::{build_server_router, FeedbackServer, RunningServer, ServerConfig};
pub use stdio_rpc::{run_stdio_rpc, run_stdio_rpc_on, StdioRpcConfig};
