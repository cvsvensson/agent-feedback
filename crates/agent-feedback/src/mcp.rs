use std::path::{Path, PathBuf};
use std::sync::Arc;

use clap::Args;
use feedback_app::FeedbackService;

use crate::error::CliError;
use crate::workspace::discover_workspace_root;

#[derive(Debug, Args)]
pub struct McpArgs {
    /// Optional log file path for MCP diagnostics (writes to stderr with ANSI disabled if omitted).
    #[arg(long, value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

pub fn run_mcp(explicit_workspace: Option<&Path>, _args: &McpArgs) -> Result<(), CliError> {
    let workspace_root = discover_workspace_root(explicit_workspace)?;
    let service = Arc::new(FeedbackService::new(workspace_root)?.for_agents());

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| CliError::io(format!("failed to start async runtime: {err}")))?;

    rt.block_on(async move {
        feedback_mcp::run_mcp_stdio(service)
            .await
            .map_err(|err| CliError::io(format!("MCP server failed: {err}")))
    })
}
