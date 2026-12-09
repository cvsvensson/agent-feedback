# Agent Feedback

**Minimal, editor-independent anchored feedback comments on local files for AI coding agents.**

Highlight code, Git diffs, rendered Markdown blocks, compiled PDFs, or images/plots -> right-click **Add Feedback Comment** -> tell your AI agent *"fix my comments"* -> the agent inspects the exact context (including `source_hints` and PNG visual crops), applies fixes, and resolves each thread.

Threads use a 2-state lifecycle: **`open` | `resolved`**. They are meant to be short-lived and leave no traces in the project: threads and PNG crops live in your per-user data directory (`%LOCALAPPDATA%\agent-feedback`, `~/Library/Application Support/agent-feedback` or `~/.local/share/agent-feedback`, overridable with `AGENT_FEEDBACK_DATA_DIR`), one folder per workspace, and are not shared through git.

---

## 1. VS Code / Antigravity Setup

### Install

1. Download the `.vsix` for your platform from the [latest release](../../releases/latest): `agent-feedback-win32-x64.vsix`, `agent-feedback-linux-x64.vsix`, `agent-feedback-darwin-arm64.vsix` (Apple Silicon) or `agent-feedback-darwin-x64.vsix` (Intel Mac).
2. In VS Code / Antigravity, open the Extensions view -> **`...` -> Install from VSIX...** and select it. The `.vsix` bundles the `agent-feedback` binary and viewer assets (set `agentFeedback.binaryPath` in your user settings to use another binary).
3. For MCP (below), also download the standalone binary for your platform (`agent-feedback-<platform>`, `.exe` on Windows), rename it to `agent-feedback` and put it on `PATH`.

Each file has a `.sha256` checksum and a build provenance attestation (`gh attestation verify <file> --repo <owner>/<repo>`).

**WSL:** open the WSL window first and install `agent-feedback-linux-x64.vsix` from there, so it runs on the Linux side. The projects you comment on must live in the WSL file system.

To build it yourself, `cargo run -p xtask -- dist` writes `dist/agent-feedback-vscode.vsix` for the current machine.

To try the extension, `cargo run -p xtask -- demo` creates `dist/demo-workspace/` with sample files, comments in every state and a `CHECKLIST.md` of what to look at; re-run it to reset.

### How to Comment
- **Code, Text & Git Diffs:** Click the inline gutter `+`, right-click -> **Add Feedback Comment**, or press `Ctrl+Alt+C` (`Cmd+Alt+C` on macOS). Reply, **Resolve**, **Reopen**, or **Delete** inline inside native comment threads.
- **PDFs & Images/Plots:** Open a `.pdf`, `.png`, `.jpg`, `.webp`, `.gif` or `.svg` with **Open in Agent Feedback** (editor title bar icon or Explorer context menu); **Open With...** works too. Highlight text or right-click / drag a 2D box to capture a normalized anchor, PNG crop, and deterministic SyncTeX / Typst `source_hints`.
- **External PDF Reader Sticky-Note / Highlight Sync (`/Annots`):** Comments and highlights saved directly inside external PDF readers (Edge, Acrobat, Preview, Okular) are imported as Incoming comments with SyncTeX / Typst `source_hints`; agents see them once you keep them.
- **Markdown:** Open a `.md` / `.qmd` / `.mdx` file with **Open in Agent Feedback** to comment on rendered paragraphs, headings, tables, math, or code blocks.
- **Hand comments to the agent:** Open comments are copied as a prompt that you paste to your agent: click **Copy N open** in the status bar or the copy icon on the **Open** header of the **Feedback** sidebar, use **Copy** on a card or **Save & Copy** when writing a comment, or run **Agent Feedback: Copy Open Feedback Instructions**. Agents set up with MCP (below) can also read the comments directly.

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

*(Ensure `agent-feedback` is on `PATH` or specify its full path.)*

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

---

## 4. Security Model

Workspace files are treated as untrusted: you may open a repository or PDF someone else wrote, and the agent acting on your comments can run commands. Text quoted from files and imported PDF annotations reach the agent labelled as data, never as instructions. Imported annotations stay **Incoming**, invisible to agents, until you keep them. Nothing in the workspace, including workspace settings and the repository's own Git config, filters and hooks, can make Agent Feedback run a program.

## 5. Known Limitations

- Loading a PDF bounds each compressed stream (`lopdf`) but not their total.
- Only Windows has been tested.
