use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use feedback_domain::{FeedbackStatus, ResolutionDisposition, SelectorKind, Severity};

use crate::skill::{ExportArgs, ImportArgs, InitSkillArgs, McpArgs};

#[derive(Debug, Parser)]
#[command(
    name = "agent-feedback",
    version,
    about = "Editor-independent human-in-the-loop and agent feedback CLI & Browser Studio"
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
    /// Start the Browser Studio server and launch it in the default browser.
    Open(OpenArgs),
    /// Run the HTTP/WebSocket Studio server (or VS Code stdio JSON-RPC bridge).
    Serve(ServeArgs),
    /// List feedback threads with status counts and optional filters.
    List(ListArgs),
    /// Show full details for a single feedback thread (UUID or >=6-char prefix).
    Get(GetArgs),
    /// Create a new feedback thread anchored to a workspace file.
    Create(CreateArgs),
    /// Append a reply or clarification request to a feedback thread.
    Reply(ReplyArgs),
    /// Mark a feedback thread as `addressed` with fix summary and touched files (agent actor).
    Address(AddressArgs),
    /// Resolve a feedback thread (`human` actor by default).
    Resolve(ResolveArgs),
    /// Resolve all matching threads (defaults to all `addressed` threads as `fixed`).
    BulkResolve(BulkResolveArgs),
    /// Reopen a `needs_clarification`, `addressed`, or `resolved` thread back to `open`.
    Reopen(ReopenArgs),
    /// Soft-delete a feedback thread (tombstone safe for offline imports).
    Delete(DeleteArgs),
    /// Trigger re-anchoring / refresh broadcast across workspace threads.
    Refresh(RefreshArgs),
    /// Initialize `.agent-feedback/` storage in the workspace.
    Init(InitArgs),
    /// Inspect workspace store health, drift status, and stale/corrupt files.
    Doctor,
    /// Run the stdio MCP server (Milestone 2 / Task 2C).
    Mcp(McpArgs),
    /// Emit an agent `SKILL.md` workflow guide (Milestone 2 / Task 2C).
    InitSkill(InitSkillArgs),
    /// Export standalone HTML/Markdown/JSON review bundles (Milestone 3 / Task 3B).
    Export(ExportArgs),
    /// Idempotently import an offline collaborator JSON patch bundle (Milestone 3 / Task 3B).
    Import(ImportArgs),
    /// Prune unreferenced binary blob files (Milestone 2 / Task 2B).
    Gc,
}

#[derive(Debug, Args)]
pub struct OpenArgs {
    /// Optional workspace file path to open immediately in Studio.
    pub target: Option<String>,
    /// Loopback TCP port to bind (0 selects an available ephemeral port).
    #[arg(long, default_value_t = 0)]
    pub port: u16,
    /// Print the Studio URL without launching a web browser.
    #[arg(long)]
    pub no_browser: bool,
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// Loopback socket address for the HTTP/WebSocket server.
    #[arg(long, default_value = "127.0.0.1:0", value_name = "ADDR", conflicts_with = "stdio_rpc")]
    pub http: String,
    /// Run NDJSON JSON-RPC 2.0 over stdin/stdout (Milestone 3 / Task 3C).
    #[arg(long)]
    pub stdio_rpc: bool,
    /// Explicit session bearer token (auto-generated when omitted).
    #[arg(long, value_name = "SECRET")]
    pub token: Option<String>,
    /// Allow agent actors to resolve threads directly (disabled by default).
    #[arg(long)]
    pub allow_agent_resolve: bool,
}

#[derive(Debug, Args)]
pub struct ListArgs {
    /// Filter by one or more thread statuses (`open`, `needs_clarification`, `addressed`, `resolved`).
    #[arg(long, value_enum, value_delimiter = ',')]
    pub status: Vec<CliStatus>,
    /// Filter by workspace-relative target path or `source_hints` path.
    #[arg(long)]
    pub path: Option<String>,
    /// Filter by anchor selector kind.
    #[arg(long, value_enum)]
    pub kind: Option<CliSelectorKind>,
    /// Filter by severity level.
    #[arg(long, value_enum)]
    pub severity: Option<CliSeverity>,
    /// Filter by tag.
    #[arg(long)]
    pub tag: Option<String>,
    /// Case-insensitive substring search across quotes, messages, paths, and tags.
    #[arg(long)]
    pub search: Option<String>,
    /// Maximum number of threads to return.
    #[arg(long)]
    pub limit: Option<u32>,
    /// Number of matched threads to skip.
    #[arg(long)]
    pub offset: Option<u32>,
}

#[derive(Debug, Args)]
pub struct GetArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Include embedded snapshot details when available.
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
    /// Optional severity (`blocking`, `major`, `minor`, `nit`, `question`).
    #[arg(long, value_enum)]
    pub severity: Option<CliSeverity>,
    /// Optional tags (repeatable or comma-separated).
    #[arg(long = "tag", value_delimiter = ',')]
    pub tag: Vec<String>,
    /// Actor kind creating the thread (`human` by default).
    #[arg(long = "as", value_enum)]
    pub r#as: Option<CliActor>,
    /// Display name for the creating author.
    #[arg(long)]
    pub author_name: Option<String>,
    /// Initial status (`open` or `needs_clarification`; agent threads default to `needs_clarification`).
    #[arg(long, value_enum)]
    pub initial_status: Option<CliInitialStatus>,
}

#[derive(Debug, Args)]
pub struct ReplyArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Reply body or clarification question.
    #[arg(long)]
    pub message: String,
    /// Actor kind (`human` by default unless `--needs-clarification` is passed).
    #[arg(long = "as", value_enum)]
    pub r#as: Option<CliActor>,
    /// Display name for the replying author.
    #[arg(long)]
    pub author_name: Option<String>,
    /// Request clarification (`open` -> `needs_clarification`; defaults actor to `agent` when `--as` is omitted).
    #[arg(long)]
    pub needs_clarification: bool,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct AddressArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Summary of the changes made to address this feedback.
    #[arg(long)]
    pub summary: String,
    /// Workspace-relative path(s) modified while addressing the feedback.
    #[arg(long = "file-touched")]
    pub file_touched: Vec<String>,
    /// Optional Git commit OID associated with the fix.
    #[arg(long)]
    pub commit: Option<String>,
    /// Agent display name (defaults to `AGENT_FEEDBACK_AGENT` or `agent`).
    #[arg(long)]
    pub agent_name: Option<String>,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct ResolveArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Resolution disposition.
    #[arg(long, value_enum, default_value = "fixed")]
    pub disposition: CliDisposition,
    /// Optional resolution note.
    #[arg(long)]
    pub note: Option<String>,
    /// Actor kind (`human` by default).
    #[arg(long = "as", value_enum)]
    pub r#as: Option<CliActor>,
    /// Display name for the resolving author.
    #[arg(long)]
    pub author_name: Option<String>,
    /// Explicitly permit an agent actor to resolve this thread.
    #[arg(long)]
    pub allow_agent_resolve: bool,
    /// Expected thread `etag` for optimistic concurrency control.
    #[arg(long)]
    pub expected_etag: Option<String>,
}

#[derive(Debug, Args)]
pub struct BulkResolveArgs {
    /// Target status to bulk-resolve (`addressed` by default).
    #[arg(long, value_enum)]
    pub status: Option<CliStatus>,
    /// Resolution disposition (`fixed` by default).
    #[arg(long, value_enum)]
    pub disposition: Option<CliDisposition>,
    /// Optional resolution note applied to all resolved threads.
    #[arg(long)]
    pub note: Option<String>,
    /// Display name for the resolving human author.
    #[arg(long)]
    pub author_name: Option<String>,
}

#[derive(Debug, Args)]
pub struct ReopenArgs {
    /// Full UUID or >=6-character short ID prefix.
    pub id: String,
    /// Optional reason for reopening.
    #[arg(long)]
    pub reason: Option<String>,
    /// Actor kind (`human` by default).
    #[arg(long = "as", value_enum)]
    pub r#as: Option<CliActor>,
    /// Display name for the reopening author.
    #[arg(long)]
    pub author_name: Option<String>,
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
    #[value(alias = "needs-clarification")]
    NeedsClarification,
    Addressed,
    Resolved,
}

impl From<CliStatus> for FeedbackStatus {
    fn from(value: CliStatus) -> Self {
        match value {
            CliStatus::Open => Self::Open,
            CliStatus::NeedsClarification => Self::NeedsClarification,
            CliStatus::Addressed => Self::Addressed,
            CliStatus::Resolved => Self::Resolved,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliInitialStatus {
    Open,
    #[value(alias = "needs-clarification")]
    NeedsClarification,
}

impl From<CliInitialStatus> for FeedbackStatus {
    fn from(value: CliInitialStatus) -> Self {
        match value {
            CliInitialStatus::Open => Self::Open,
            CliInitialStatus::NeedsClarification => Self::NeedsClarification,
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
pub enum CliSeverity {
    Blocking,
    Major,
    Minor,
    Nit,
    Question,
}

impl From<CliSeverity> for Severity {
    fn from(value: CliSeverity) -> Self {
        match value {
            CliSeverity::Blocking => Self::Blocking,
            CliSeverity::Major => Self::Major,
            CliSeverity::Minor => Self::Minor,
            CliSeverity::Nit => Self::Nit,
            CliSeverity::Question => Self::Question,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliDisposition {
    Fixed,
    #[value(alias = "wont-fix")]
    WontFix,
    Obsolete,
    Duplicate,
}

impl From<CliDisposition> for ResolutionDisposition {
    fn from(value: CliDisposition) -> Self {
        match value {
            CliDisposition::Fixed => Self::Fixed,
            CliDisposition::WontFix => Self::WontFix,
            CliDisposition::Obsolete => Self::Obsolete,
            CliDisposition::Duplicate => Self::Duplicate,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[value(rename_all = "snake_case")]
pub enum CliActor {
    Human,
    Agent,
}
