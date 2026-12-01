use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use clap::{Args, ValueEnum};
use feedback_app::FeedbackService;
use serde::Serialize;

use crate::error::CliError;
use crate::output;
use crate::workspace::discover_workspace_root;

/// Supported AI coding agent platforms for `init-skill` (`DESIGN.md §7.2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum SkillTarget {
    Antigravity,
    Claude,
    Codex,
    Generic,
}

impl From<SkillTarget> for feedback_mcp::SkillTarget {
    fn from(value: SkillTarget) -> Self {
        match value {
            SkillTarget::Antigravity => Self::Antigravity,
            SkillTarget::Claude => Self::Claude,
            SkillTarget::Codex => Self::Codex,
            SkillTarget::Generic => Self::Generic,
        }
    }
}

#[derive(Debug, Args)]
pub struct InitSkillArgs {
    /// Target agent runtime for the generated `SKILL.md` workflow guide.
    #[arg(long, value_enum, default_value = "antigravity")]
    pub target: SkillTarget,

    /// Custom destination file path (defaults to the target's conventional workspace path).
    #[arg(long, value_name = "PATH")]
    pub out: Option<PathBuf>,

    /// Overwrite an existing `SKILL.md` file at the destination path.
    #[arg(long)]
    pub force: bool,
}

#[derive(Debug, Args)]
pub struct McpArgs {
    /// Optional log file path for MCP diagnostics (writes to stderr with ANSI disabled if omitted).
    #[arg(long, value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
struct InitSkillOutput {
    target: feedback_mcp::SkillTarget,
    path: PathBuf,
    bytes: usize,
    overwritten: bool,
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

pub fn run_init_skill(
    explicit_workspace: Option<&Path>,
    args: &InitSkillArgs,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    let workspace_root = discover_workspace_root(explicit_workspace)?;
    let target: feedback_mcp::SkillTarget = args.target.into();

    let dest = match &args.out {
        Some(out) if out.is_absolute() => out.clone(),
        Some(out) => workspace_root.join(out),
        None => workspace_root.join(target.default_relative_path()),
    };

    let existed = dest.exists();
    if existed && !args.force {
        return Err(CliError::usage(format!(
            "skill file `{}` already exists; pass --force to overwrite",
            dest.display()
        )));
    }

    if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|err| {
            CliError::io(format!(
                "failed to create skill directory `{}`: {err}",
                parent.display()
            ))
        })?;
    }

    let markdown = feedback_mcp::render_skill_markdown(target);
    fs::write(&dest, markdown.as_bytes()).map_err(|err| {
        CliError::io(format!(
            "failed to write skill file `{}`: {err}",
            dest.display()
        ))
    })?;

    if json {
        output::print_json(&InitSkillOutput {
            target,
            path: dest,
            bytes: markdown.len(),
            overwritten: existed,
        })?;
    } else if !quiet {
        println!(
            "Wrote {} skill guide to {}",
            target.display_name(),
            dest.display()
        );
    }

    Ok(())
}
