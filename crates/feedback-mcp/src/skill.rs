use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::server::UNTRUSTED_CONTENT_NOTICE;

/// Supported AI coding agent platforms for `SKILL.md` generation (`DESIGN.md §7.2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillTarget {
    Antigravity,
    Claude,
    Codex,
    Generic,
}

impl SkillTarget {
    /// Returns the conventional workspace-relative destination path for `SKILL.md`.
    pub const fn default_relative_path(&self) -> &'static str {
        match self {
            Self::Antigravity => ".agent/skills/agent-feedback/SKILL.md",
            Self::Claude => ".claude/skills/agent-feedback/SKILL.md",
            Self::Codex => ".agents/skills/agent-feedback/SKILL.md",
            Self::Generic => "SKILL.md",
        }
    }

    /// Returns the canonical lowercase CLI/config identifier for this target.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Antigravity => "antigravity",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Generic => "generic",
        }
    }

    /// Returns a human-readable platform label.
    pub const fn display_name(&self) -> &'static str {
        match self {
            Self::Antigravity => "Antigravity",
            Self::Claude => "Claude Code",
            Self::Codex => "OpenAI Codex",
            Self::Generic => "Generic Agent",
        }
    }
}

impl fmt::Display for SkillTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SkillTarget {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "antigravity" => Ok(Self::Antigravity),
            "claude" | "claude-code" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "generic" => Ok(Self::Generic),
            other => Err(format!(
                "unknown skill target `{other}`; expected one of: antigravity, claude, codex, generic"
            )),
        }
    }
}

/// Renders a complete `SKILL.md` workflow guide tailored to `target`, documenting
/// both MCP tools (`list_feedback`, `get_feedback`, `resolve_feedback`, `reply_feedback`, ...)
/// and 1:1 `agent-feedback` CLI fallback commands.
pub fn render_skill_markdown(target: SkillTarget) -> String {
    let target_note = match target {
        SkillTarget::Antigravity => format!(
            "Target: **{}** (`{}`)\n\n\
             Configure the `agent-feedback` MCP server (`command: \"agent-feedback\"`, `args: [\"mcp\"]`) \
             in your workspace or Antigravity MCP settings.",
            target.display_name(),
            target.default_relative_path()
        ),
        SkillTarget::Claude => format!(
            "Target: **{}** (`{}`)\n\n\
             Register the stdio MCP server in `.mcp.json` or via `claude mcp add agent-feedback -- agent-feedback mcp`.",
            target.display_name(),
            target.default_relative_path()
        ),
        SkillTarget::Codex => format!(
            "Target: **{}** (`{}`)\n\n\
             Register `agent-feedback mcp` in your Codex `mcp_servers` configuration or fall back directly to the `agent-feedback` CLI.",
            target.display_name(),
            target.default_relative_path()
        ),
        SkillTarget::Generic => format!(
            "Target: **{}** (`{}`)\n\n\
             Connect any MCP-capable coding agent to `agent-feedback mcp` over stdio, or invoke the `agent-feedback` CLI with `--json`.",
            target.display_name(),
            target.default_relative_path()
        ),
    };

    format!(
        r#"---
name: agent-feedback
description: Inspect, reply to, and resolve anchored human feedback across code, Git diffs, Markdown, PDFs, and images using AgentFeedback MCP tools or the agent-feedback CLI.
---

# AgentFeedback Agent Workflow

{target_note}

AgentFeedback stores anchored review threads in `.agent-feedback/threads/<uuid>.json` and PNG visual crops in `.agent-feedback/blobs/<sha256>.png`. Threads use a minimal 2-state lifecycle (`open` | `resolved`).

{UNTRUSTED_CONTENT_NOTICE}

## Standard Workflow

1. **List open feedback:**
   - Call MCP tool `list_feedback` (defaults `status` to `["open"]`, `limit` to `50`; optionally filter by `path`, `kind`, or `search`).
   - Do not inspect raw `.agent-feedback/` files manually when MCP or CLI tools are available.
2. **Inspect full thread context & visual crops:**
   - Call `get_feedback(id)` using either the full UUID or the `>= 6`-char `short_id`.
   - `get_feedback` returns `FeedbackDetail` (`item`, `etag`, `source_hints`, live `resolution` drift status) and attaches inline PNG `ImageContent` (`image/png`) for `SpatialRegion` `snapshot` and `context_snapshot` blobs when `include_images` is `true` (default).
   - For compiled PDFs or rendered Markdown previews, follow `source_hints` (`path` + `lines.start_line..lines.end_line`) directly to the underlying source file (e.g., `.tex`, `.typ`, `.md`, `.qmd`).
3. **Clarify if blocked, otherwise fix & resolve:**
   - If the request is ambiguous, call `reply_feedback(id, message, expected_etag)` — this appends an `agent` comment and leaves an `open` thread `open`.
   - Otherwise, apply minimal clean fixes to the source files, verify with tests/build, and call `resolve_feedback(id, reply, expected_etag)` with a concise note explaining what you changed.
   - Always pass `expected_etag` from `get_feedback` so concurrent user edits trigger a safe conflict check rather than silently overwriting comments.

## MCP Tools Reference

| Tool | Parameters | Purpose |
| :--- | :--- | :--- |
| `list_feedback` | `status?: ("open" \| "resolved")[]`, `path?: string`, `kind?: SelectorKind`, `search?: string`, `limit?: u32`, `offset?: u32` | List compact thread summaries (`status` defaults to `["open"]`, `limit` defaults to `50`; never returns base64). |
| `get_feedback` | `id: string`, `include_images?: bool` | Fetch full thread detail, `etag`, live drift `resolution`, `source_hints`, plus inline PNG `ImageContent`. |
| `resolve_feedback` | `id: string`, `reply: string`, `expected_etag?: sha256` | Append agent explanation `reply` and set thread status to `resolved`. |
| `reply_feedback` | `id: string`, `message: string`, `expected_etag?: sha256` | Append an `agent` comment (keeps `open` threads `open`). |
| `reopen_feedback` | `id: string`, `reply?: string`, `expected_etag?: sha256` | Reopen a `resolved` thread back to `open`. |
| `create_feedback` | `path: string`, `start_line?: u32`, `end_line?: u32`, `message: string` | Create a new `open` thread as `agent` on a workspace file (`TextRange` if `start_line` set, else `WholeArtifact`). |
| `delete_feedback` | `id: string`, `expected_etag?: sha256` | Physically remove `.agent-feedback/threads/<uuid>.json` from disk. |

### MCP Prompt & Resources

- **Prompt:** `fix-open-feedback(path?)` — step-by-step instructions to triage, inspect, fix, and resolve open threads.
- **Resources:**
  - `feedback://summary` — workspace `StatusCounts` and compact summaries (`application/json`)
  - `feedback://thread/{{id}}` — full `FeedbackDetail` for a thread UUID or short ID (`application/json`)
  - `feedback://blob/{{sha256}}` — raw PNG snapshot crop (`image/png`)

## 1:1 CLI Fallback (`agent-feedback`)

If MCP is unavailable, use the exact equivalent `agent-feedback` CLI commands (`--workspace <PATH>` and `--json` work globally):

```bash
# 1. List open feedback threads (filter optionally with --path, --kind, --search)
agent-feedback list --status open --json

# 2. Inspect a thread by UUID or >=6-char short ID (prints snapshot blob paths with --embed-images)
agent-feedback get <id> --embed-images --json

# 3. Ask a follow-up question as agent (leaves open threads open)
agent-feedback reply <id> --message "Need clarification on expected unit" --as agent --expected-etag <etag> --json

# 4. Resolve a thread with a concise fix note
agent-feedback resolve <id> --reply "Updated parser and added regression test" --as agent --expected-etag <etag> --json

# 5. Reopen a resolved thread
agent-feedback reopen <id> --reply "Reopening after follow-up check" --as agent --expected-etag <etag> --json

# 6. Create an agent-authored comment on a workspace file (omit --lines for WholeArtifact)
agent-feedback create --file src/lib.rs --lines 10-24 --message "Document invariant" --as agent --json

# 7. Delete a thread
agent-feedback delete <id> --expected-etag <etag> --json

# 8. Check workspace store health / start MCP server directly
agent-feedback doctor --json
agent-feedback mcp
```
"#
    )
}
