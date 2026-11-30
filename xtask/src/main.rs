//! Workspace automation tasks (`codegen`, `build`, `dist`).

mod build;
mod codegen;

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(name = "xtask", about = "AgentFeedback workspace automation")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Export canonical JSON Schemas and TypeScript bindings from `feedback-domain`.
    Codegen(codegen::CodegenArgs),
    /// Build frontend Studio assets and embed them into `agent-feedback`.
    Build(build::BuildArgs),
    /// Build release distribution artifacts (implemented in Task 4B).
    Dist,
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::Codegen(args) => codegen::run(args),
        Command::Build(args) => build::run(args),
        Command::Dist => {
            anyhow::bail!("`xtask dist` is not implemented yet (scheduled for Task 4B)")
        }
    }
}
