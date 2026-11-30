use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};
use clap::Args;

#[derive(Debug, Args)]
pub struct BuildArgs {
    /// Build `agent-feedback` with the Cargo `--release` profile.
    #[arg(long)]
    pub release: bool,
}

pub fn run(args: BuildArgs) -> Result<()> {
    let root = workspace_root()?;
    build_ui(&root)?;
    build_agent_feedback(&root, args.release)?;
    Ok(())
}

pub(crate) fn workspace_root() -> Result<PathBuf> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .context("xtask manifest directory has no workspace root parent")
}

pub(crate) fn npm_binary() -> &'static str {
    if cfg!(windows) {
        "npm.cmd"
    } else {
        "npm"
    }
}

pub(crate) fn build_ui(root: &Path) -> Result<()> {
    let npm_bin = npm_binary();
    println!("xtask build: `{npm_bin} --workspace @agent-feedback/ui run build:app`");

    let status = Command::new(npm_bin)
        .args(["--workspace", "@agent-feedback/ui", "run", "build:app"])
        .current_dir(root)
        .status()
        .with_context(|| format!("failed to spawn `{npm_bin}`"))?;

    if !status.success() {
        bail!("frontend UI build failed with status {status}");
    }
    Ok(())
}

fn build_agent_feedback(root: &Path, release: bool) -> Result<()> {
    let cargo_bin = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let mut cmd = Command::new(&cargo_bin);
    cmd.args([
        "build",
        "-p",
        "agent-feedback",
        "--features",
        "feedback-server/embed-ui",
    ]);
    if release {
        cmd.arg("--release");
    }

    println!(
        "xtask build: `cargo build -p agent-feedback --features feedback-server/embed-ui{}`",
        if release { " --release" } else { "" }
    );

    let status = cmd
        .current_dir(root)
        .status()
        .context("failed to spawn `cargo`")?;

    if !status.success() {
        bail!("`agent-feedback` Cargo build failed with status {status}");
    }
    Ok(())
}
