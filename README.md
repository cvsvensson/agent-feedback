# AgentFeedback

**Minimal, editor-independent anchored feedback comments on local files for AI coding agents.**

Highlight code, Git diffs, rendered Markdown blocks, compiled PDFs, or images/plots -> right-click **Add Feedback Comment** -> tell your AI agent *"fix my comments"* -> the agent inspects the exact context (including `source_hints` and PNG visual crops), applies fixes, and resolves each thread.

Threads live in `.agent-feedback/threads/<uuid>.json` (with PNG crops in `.agent-feedback/blobs/<sha256>.png`) using a 2-state lifecycle: **`open` | `resolved`**.

---

## 1. VS Code / Antigravity Setup

### Install from VSIX

Build or download `dist/agent-feedback-vscode-0.3.0.vsix`:

```bash
cargo run -p xtask -- dist
```

Then in VS Code / Antigravity:
1. Open the Extensions view -> **`...` -> Install from VSIX...** -> select `dist/agent-feedback-vscode-0.3.0.vsix` *(or press `F5` inside `packages/vscode-extension` for the Extension Development Host)*.
2. The `.vsix` bundles the `agent-feedback` binary and viewer assets automatically (or set `agentFeedback.binaryPath` to override).

### How to Comment
- **Code, Text & Git Diffs:** Click the inline gutter `+`, right-click -> **Add Feedback Comment**, or press `Ctrl+Alt+C` (`Cmd+Alt+C` on macOS). Reply, **Resolve**, **Reopen**, or **Delete** inline inside native comment threads.
- **PDFs & Images/Plots:** Open any `.pdf` via **Open With... -> AgentFeedback PDF Viewer** (or click the **Annotate PDF in AgentFeedback** title bar icon) and open `.png`/`.jpg`/`.webp`/`.gif`/`.svg` via **Open With... -> AgentFeedback Image Annotator**. Highlight text or right-click / drag a 2D box to capture a normalized anchor, PNG crop, and deterministic SyncTeX / Typst `source_hints`.
- **External PDF Reader Sticky-Note / Highlight Sync (`/Annots`):** Comments and highlights saved directly inside external PDF readers (Preview, Acrobat, Skim, Okular, Zotero) are automatically ingested into `.agent-feedback/threads/` with SyncTeX / Typst `source_hints`.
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

- **Browser single-file viewer** *(no IDE extension required)*:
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
  agent-feedback init --private   # hides .agent-feedback/ in .git/info/exclude
  agent-feedback doctor
  ```
