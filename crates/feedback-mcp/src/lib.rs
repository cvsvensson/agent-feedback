#![forbid(unsafe_code)]
//! Stdio MCP server (`rmcp`) exposing tools, prompts, resources, multimodal `ImageContent`,
//! and `SKILL.md` generation.

pub mod error;
pub mod server;
pub mod skill;

pub use error::McpServerError;
pub use server::{
    run_mcp_on, run_mcp_stdio, CreateFeedbackParams, DeleteFeedbackParams, FeedbackMcpServer,
    FixOpenFeedbackPromptParams, GetFeedbackParams, ListFeedbackParams, ReopenFeedbackParams,
    ReplyFeedbackParams, ResolveFeedbackParams,
};
pub use skill::{render_skill_markdown, SkillTarget};
