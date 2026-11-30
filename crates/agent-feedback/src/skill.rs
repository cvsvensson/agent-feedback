use std::path::PathBuf;

use clap::{Args, ValueEnum};

use crate::error::CliError;

/// Supported AI coding agent platforms for `init-skill` (`DESIGN.md §7.2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum SkillTarget {
    Antigravity,
    Claude,
    Codex,
    Generic,
}

#[derive(Debug, Args)]
pub struct InitSkillArgs {
    /// Target agent runtime for the generated `SKILL.md` workflow guide.
    #[arg(long, value_enum, default_value = "generic")]
    pub target: SkillTarget,
}

#[derive(Debug, Args)]
pub struct McpArgs {
    /// Allow AI agents to call `resolve_feedback` directly (disabled by default).
    #[arg(long)]
    pub allow_agent_resolve: bool,
    /// Optional log file path for MCP diagnostics.
    #[arg(long, value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum ExportFormat {
    Html,
    Json,
    Markdown,
}

#[derive(Debug, Args)]
pub struct ExportArgs {
    /// Export format (`html`, `json`, or `markdown`).
    #[arg(long, value_enum, default_value = "html")]
    pub format: ExportFormat,
    /// Destination output path.
    #[arg(long, value_name = "PATH")]
    pub out: Option<PathBuf>,
    /// Omit full documents and embed only annotated crops.
    #[arg(long)]
    pub crop_only: bool,
}

#[derive(Debug, Args)]
pub struct ImportArgs {
    /// Path to collaborator `FeedbackPatchBundle` `.json` delta patch.
    pub patch: PathBuf,
}

pub fn run_mcp(_args: &McpArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "mcp",
        "Milestone 2 / Task 2C",
    ))
}

pub fn run_init_skill(_args: &InitSkillArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "init-skill",
        "Milestone 2 / Task 2C",
    ))
}

pub fn run_export(_args: &ExportArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "export",
        "Milestone 3 / Task 3B",
    ))
}

pub fn run_import(_args: &ImportArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "import",
        "Milestone 3 / Task 3B",
    ))
}

pub fn run_gc() -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "gc",
        "Milestone 2 / Task 2B",
    ))
}
