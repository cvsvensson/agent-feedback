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
    /// Optional log file path for MCP diagnostics.
    #[arg(long, value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

pub fn run_mcp(_args: &McpArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "mcp",
        "Wave R1 / Task R1-MCP",
    ))
}

pub fn run_init_skill(_args: &InitSkillArgs) -> Result<(), CliError> {
    Err(CliError::unsupported_command(
        "init-skill",
        "Wave R1 / Task R1-MCP",
    ))
}
