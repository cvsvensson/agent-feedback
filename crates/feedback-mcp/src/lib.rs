#![forbid(unsafe_code)]
//! Stdio MCP server (`rmcp`) exposing tools, prompts, resources and multimodal `ImageContent`.

pub mod error;
pub mod server;

pub use error::McpServerError;
pub use server::{
    run_mcp_on, run_mcp_stdio, CreateFeedbackParams, DeleteFeedbackParams, FeedbackMcpServer,
    FixOpenFeedbackPromptParams, GetFeedbackParams, ListFeedbackParams, ReopenFeedbackParams,
    ReplyFeedbackParams, ResolveFeedbackParams,
};
