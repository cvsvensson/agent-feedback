#![forbid(unsafe_code)]
//! Workspace automation tasks (`codegen`, `build`, `dist`, `demo`).

mod build;
mod codegen;
mod demo;
mod dist;
mod notices;

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(name = "xtask", about = "Agent Feedback workspace automation")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Export canonical JSON Schemas and TypeScript bindings from `feedback-domain`.
    Codegen(codegen::CodegenArgs),
    /// Build the viewer assets and embed them into `agent-feedback`.
    Build(build::BuildArgs),
    /// Build release binary, VS Code extension media/bin, and `.vsix` package under `dist/`.
    Dist(dist::DistArgs),
    /// Reset `dist/demo-workspace/` to demo files with comments in every state, for trying the extension.
    Demo {
        /// Folder to reset instead of `dist/demo-workspace/`.
        #[arg(long)]
        dir: Option<std::path::PathBuf>,
    },
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::Codegen(args) => codegen::run(args),
        Command::Build(args) => build::run(args),
        Command::Dist(args) => dist::run(args),
        Command::Demo { dir } => demo::run(dir),
    }
}
