# AgentFeedback

**Minimal, editor-independent anchored feedback comments on local files for AI coding agents.**

Highlight code, Git diffs, rendered Markdown blocks, compiled PDFs, or images/plots -> right-click **Add Feedback Comment** -> tell your AI agent *"fix my comments"* -> the agent inspects the exact context (including `source_hints` and PNG visual crops), applies fixes, and resolves each thread.

Threads use a 2-state lifecycle: **`open` | `resolved`**. They are meant to be short-lived and leave no traces in the project: threads and PNG crops live in your per-user data directory (`%LOCALAPPDATA%\agent-feedback`, `~/Library/Application Support/agent-feedback` or `~/.local/share/agent-feedback`, overridable with `AGENT_FEEDBACK_DATA_DIR`), one folder per workspace, and are not shared through git.

---

## 1. VS Code / Antigravity Setup

### Install from VSIX

Build or download `dist/agent-feedback-vscode.vsix`:

```bash
cargo run -p xtask -- dist
```

Then in VS Code / Antigravity:
1. Open the Extensions view -> **`...` -> Install from VSIX...** -> select `dist/agent-feedback-vscode.vsix` *(or press `F5` inside `packages/vscode-extension` for the Extension Development Host)*.
2. The `.vsix` bundles the `agent-feedback` binary and viewer assets automatically (or set `agentFeedback.binaryPath` to override).

To try the extension, `cargo run -p xtask -- demo` creates `dist/demo-workspace/` with sample files, comments in every state and a `CHECKLIST.md` of what to look at; re-run it to reset.

### How to Comment
- **Code, Text & Git Diffs:** Click the inline gutter `+`, right-click -> **Add Feedback Comment**, or press `Ctrl+Alt+C` (`Cmd+Alt+C` on macOS). Reply, **Resolve**, **Reopen**, or **Delete** inline inside native comment threads.
- **PDFs & Images/Plots:** Open any `.pdf` via **Open With... -> AgentFeedback PDF Viewer** (or click the **Annotate PDF in AgentFeedback** title bar icon) and open `.png`/`.jpg`/`.webp`/`.gif`/`.svg` via **Open With... -> AgentFeedback Image Annotator**. Highlight text or right-click / drag a 2D box to capture a normalized anchor, PNG crop, and deterministic SyncTeX / Typst `source_hints`.
- **External PDF Reader Sticky-Note / Highlight Sync (`/Annots`):** Comments and highlights saved directly inside external PDF readers (Preview, Acrobat, Skim, Okular, Zotero) are imported as Incoming comments with SyncTeX / Typst `source_hints`; agents see them once you keep them.
- **Markdown:** Click the **Open Annotated Preview** icon in the `.md` / `.qmd` / `.mdx` editor title bar to comment on rendered paragraphs, headings, tables, math, or code blocks.
- **Feedback Sidebar & 1-Click Send to Agent (`➤`):** Browse open/resolved threads in the **Feedback** Activity Bar sidebar and click **`➤` (Send Open Feedback to Agent)** to dispatch threads directly to your AI coding agent or copy the handoff prompt (`agentFeedback.copyOpenForAgent`).

---

## 2. AI Agent Setup (MCP & `SKILL.md`)

Add the stdio MCP server to your agent client configuration (Antigravity `mcp_config.json`, Claude Code `.mcp.json`, or Cursor):

```json
{
  "mcpServers": {
    "agent-feedback": {
      "command": "agent-feedback",
      "args": ["mcp"]
    }
  }
}
```

*(Ensure `dist/agent-feedback` is on `PATH` or specify its full path.)*

Generate a tailored `SKILL.md` workflow guide in your repository:

```bash
agent-feedback init-skill --target antigravity   # .agent/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target claude        # .claude/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target codex         # .agents/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target generic       # SKILL.md
```

**Exposed MCP capabilities:**
- **Tools:** `list_feedback`, `get_feedback` *(attaches inline PNG `ImageContent` crops)*, `resolve_feedback`, `reply_feedback`, `reopen_feedback`, `create_feedback`, `delete_feedback`
- **Prompt:** `fix-open-feedback`
- **Resources:** `feedback://summary`, `feedback://thread/{id}`, `feedback://blob/{sha256}`

---

## 3. Standalone Viewer, Other Editors & CLI

- **Browser single-file viewer** for PDFs, images and Markdown *(no IDE extension required; source files and Git diffs are commented on in an editor)*:
  ```bash
  agent-feedback open path/to/file.pdf
  ```
- **Neovim / Zed / Helix / Emacs JSON-RPC 2.0 stdio bridge**:
  ```bash
  agent-feedback --workspace /path/to/repo serve --stdio-rpc
  ```
- **CLI parity** *(supports `--workspace <PATH>`, `--json`, `--quiet`)*:
  ```bash
  agent-feedback list --status open --json
  agent-feedback get <id> --embed-images --json
  agent-feedback create --file src/lib.rs --lines 10-20 --message "Simplify helper"
  agent-feedback reply <id> --message "Need unit confirmation" --as agent
  agent-feedback resolve <id> --reply "Fixed and tested" --as agent
  agent-feedback reopen <id> --reply "Check edge case"
  agent-feedback delete <id>
  agent-feedback doctor           # shows where the workspace's comments are stored
  ```
