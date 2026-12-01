use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use feedback_domain::{AuthorKind, FeedbackStatus, SelectorKind};

use crate::skill::{InitSkillArgs, McpArgs};

#[derive(Debug, Parser)]
#[command(
    name = "agent-feedback",
    version,
    about = "Editor-independent human-in-the-loop and AI agent feedback CLI"
)]
pub struct Cli {
    /// Workspace root directory (defaults to nearest `.agent-feedback` / `.git` ancestor or cwd).
    #[arg(long, global = true, value_name = "PATH")]
    pub workspace: Option<PathBuf>,

    /// Emit machine-readable JSON on `stdout` and structured JSON errors on `stderr`.
    #[arg(long, global = true)]
    pub json: bool,

    /// Suppress non-essential diagnostic and confirmation output.
    #[arg(short = 'q', long, global = true)]
    pub quiet: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Start the single-file viewer HTTP server and launch it in the default browser.
    Open(OpenArgs),
    /// Run the HTTP/WebSocket server or NDJSON JSON-RPC 2.0 `--stdio-rpc` bridge.
    Serve(ServeArgs),
    /// Run the stdio MCP server (`rmcp`).
    Mcp(McpArgs),
    /// List feedback threads with status counts and optional filters.
    List(ListArgs),
    /// Show full details for a single feedback thread (UUID or >=6-char prefix).
    Get(GetArgs),
    /// Create a new `open` feedback thread anchored to a workspace file.
    Create(CreateArgs),
    /// Append a reply comment to a feedback thread (user replies on `resolved` reopen).
    Reply(ReplyArgs),
    /// Mark a feedback thread as `resolved` (with an optional closing reply note).
    Resolve(ResolveArgs),
    /// Reopen a feedback thread back to `open` (with an optional reply note).
    Reopen(ReopenArgs),
    /// Physically delete a feedback thread file from disk.
    Delete(DeleteArgs),
    /// Use Incoming threads: accept them as ordinary threads that agents can see.
    Adopt(DecideArgs),
    /// Dismiss Incoming threads: delete them and keep them from coming back.
    Dismiss(DecideArgs),
    /// Trigger re-anchoring / refresh broadcast across workspace threads.
    Refresh(RefreshArgs),
    /// Prune unreferenced binary PNG blobs from `.agent-feedback/blobs/`.
    Gc,
    /// Initialize `.agent-feedback/` storage in the workspace.
    Init(InitArgs),
    /// Emit an agent `SKILL.md` workflow guide.
    InitSkill(InitSkillArgs),
    /// Inspect workspace store health, drift status, and stale/corrupt files.
    Doctor,
}

#[derive(Debug, Args)]
pub struct OpenArgs {
    /// Optional workspace file path to open immediately in the viewer.
    pub target: Option<String>,
    /// Loopback TCP port to bind (0 selects an available ephemeral port).
    #[arg(long, default_value_t = 0)]
    pub port: u16,
    /// Print the viewer URL without launching a web browser.
    #[arg(long)]
    pub no_browser: bool,
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// Loopback socket address for the HTTP/WebSocket server.
    #[arg(long, default_value = "127.0.0.1:0", value_name = "ADDR", conflicts_with = "stdio_rpc")]
    pub http: String,
    /// Run NDJSON JSON-RPC 2.0 over stdin/stdout.
    #[arg(long)]
    pub stdio_rpc: bool,
    /// Explicit session bearer token (auto-generated when omitted).
    #[arg(long, value_name = "SECRET", conflicts_with = "stdio_rpc")]
    pub token: Option<String>,
}

#[derive(Debug, Args)]
pub struct ListArgs {
    /// Filter by thread status (`open`, `resolved`).
    #[arg(long, value_enum, value_delimiter = ',')]
    pub status: Vec<CliStatus>,
    /// Filter by workspace-relative target path or `source_hints` path.
    #[arg(long)]
    pub path: Option<String>,
    /// Filter by anchor selector kind.
    #[arg(long, value_enum)]
    pub kind: Option<CliSelectorKind>,
    /// Case-insensitive substring search across quotes, comments, and paths.
    #[arg(long)]
    pub search: Option<String>,
    /// Maximum number of threads to return.
    #[arg(long)]
    pub limit: Option<u32>,
    /// Number of matched threads to skip.
    #[arg(long)]
    pub offset: Option<u32>,
    /// Also list Incoming threads (from a PDF or the repository, not yet adopted).
    #[arg(long)]
    pub incoming: bool,
}

#[derive(Debug, Args)]
pub struct GetArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Include embedded snapshot blob path details when available.
    #[arg(long)]
    pub embed_images: bool,
}

#[derive(Debug, Args)]
pub struct CreateArgs {
    /// Workspace-relative path to the target file.
    #[arg(long)]
    pub file: String,
    /// Optional 1-based line or inclusive range (`N` or `N-M`); creates `WholeArtifact` if omitted.
    #[arg(long, value_name = "START[-END]")]
    pub lines: Option<String>,
    /// Initial review comment body.
    #[arg(long)]
    pub message: String,
    /// Author kind creating the thread (`user` by default).
    #[arg(long = "as", value_enum, default_value = "user")]
    pub r#as: CliActor,
}

#[derive(Debug, Args)]
pub struct ReplyArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Reply comment body.
    #[arg(long)]
    pub message: String,
    /// Author kind (`user` by default; `user` reply on a `resolved` thread reopens it).
    #[arg(long = "as", value_enum, default_value = "user")]
    pub r#as: CliActor,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct ResolveArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Optional closing reply note appended before resolving.
    #[arg(long)]
    pub reply: Option<String>,
    /// Author kind resolving the thread (`user` by default; allowed for both `user` and `agent`).
    #[arg(long = "as", value_enum, default_value = "user")]
    pub r#as: CliActor,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct ReopenArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Optional reply note appended before reopening.
    #[arg(long)]
    pub reply: Option<String>,
    /// Author kind reopening the thread (`user` by default).
    #[arg(long = "as", value_enum, default_value = "user")]
    pub r#as: CliActor,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct DeleteArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct DecideArgs {
    /// Full UUIDs or >=6-character short ID prefixes.
    #[arg(required_unless_present = "from")]
    pub ids: Vec<String>,
    /// Every Incoming thread from one source: `repository` or the workspace path of a PDF.
    #[arg(long, value_name = "SOURCE", conflicts_with = "ids")]
    pub from: Option<String>,
}

#[derive(Debug, Args)]
pub struct RefreshArgs {
    /// Optional thread UUID or >=6-character short ID prefix.
    pub id: Option<String>,
    /// Optional workspace-relative artifact path.
    #[arg(long)]
    pub path: Option<String>,
}

#[derive(Debug, Args)]
pub struct InitArgs {
    /// Add `.agent-feedback/` to `.git/info/exclude` for private solo workflows.
    #[arg(long)]
    pub private: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliStatus {
    Open,
    Resolved,
}

impl From<CliStatus> for FeedbackStatus {
    fn from(value: CliStatus) -> Self {
        match value {
            CliStatus::Open => Self::Open,
            CliStatus::Resolved => Self::Resolved,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliSelectorKind {
    #[value(alias = "whole-artifact")]
    WholeArtifact,
    #[value(alias = "text-range")]
    TextRange,
    #[value(alias = "diff-range")]
    DiffRange,
    #[value(alias = "markdown-block")]
    MarkdownBlock,
    #[value(alias = "pdf-text")]
    PdfText,
    #[value(alias = "spatial-region")]
    SpatialRegion,
}

impl From<CliSelectorKind> for SelectorKind {
    fn from(value: CliSelectorKind) -> Self {
        match value {
            CliSelectorKind::WholeArtifact => Self::WholeArtifact,
            CliSelectorKind::TextRange => Self::TextRange,
            CliSelectorKind::DiffRange => Self::DiffRange,
            CliSelectorKind::MarkdownBlock => Self::MarkdownBlock,
            CliSelectorKind::PdfText => Self::PdfText,
            CliSelectorKind::SpatialRegion => Self::SpatialRegion,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliActor {
    User,
    Agent,
}

impl From<CliActor> for AuthorKind {
    fn from(value: CliActor) -> Self {
        match value {
            CliActor::User => Self::User,
            CliActor::Agent => Self::Agent,
        }
    }
}
