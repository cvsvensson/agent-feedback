//! Workspace automation tasks (`codegen`, `build`, `dist`).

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
    /// Build frontend assets and embed them into `agent-feedback` (implemented in Task 1C).
    Build,
    /// Build release distribution artifacts (implemented in Task 4B).
    Dist,
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::Codegen(args) => codegen::run(args),
        Command::Build => {
            anyhow::bail!("`xtask build` is not implemented yet (scheduled for Task 1C)")
        }
        Command::Dist => {
            anyhow::bail!("`xtask dist` is not implemented yet (scheduled for Task 4B)")
        }
    }
}
