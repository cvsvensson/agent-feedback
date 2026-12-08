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
1. Open the Extensions view -> **`...` -> Install from VSIX...** -> select `dist/agent-feedback-vscode.vsix`.
2. The `.vsix` bundles the `agent-feedback` binary and viewer assets (set `agentFeedback.binaryPath` in your user settings to use another binary).

To try the extension, `cargo run -p xtask -- demo` creates `dist/demo-workspace/` with sample files, comments in every state and a `CHECKLIST.md` of what to look at; re-run it to reset.

### How to Comment
- **Code, Text & Git Diffs:** Click the inline gutter `+`, right-click -> **Add Feedback Comment**, or press `Ctrl+Alt+C` (`Cmd+Alt+C` on macOS). Reply, **Resolve**, **Reopen**, or **Delete** inline inside native comment threads.
- **PDFs & Images/Plots:** Open a `.pdf`, `.png`, `.jpg`, `.webp`, `.gif` or `.svg` with **Open in AgentFeedback** (editor title bar icon or Explorer context menu); **Open With...** works too. Highlight text or right-click / drag a 2D box to capture a normalized anchor, PNG crop, and deterministic SyncTeX / Typst `source_hints`.
- **External PDF Reader Sticky-Note / Highlight Sync (`/Annots`):** Comments and highlights saved directly inside external PDF readers (Edge, Acrobat, Preview, Okular) are imported as Incoming comments with SyncTeX / Typst `source_hints`; agents see them once you keep them.
- **Markdown:** Open a `.md` / `.qmd` / `.mdx` file with **Open in AgentFeedback** to comment on rendered paragraphs, headings, tables, math, or code blocks.
- **Hand comments to the agent:** Open comments are copied as a prompt that you paste to your agent: click **Copy N open** in the status bar or the copy icon on the **Open** header of the **Feedback** sidebar, use **Copy** on a card or **Save & Copy** when writing a comment, or run **AgentFeedback: Copy Open Feedback Instructions**. Agents set up with MCP (below) can also read the comments directly.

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

---

## 4. Security Model

Workspace files are treated as untrusted: you may open a repository or PDF someone else wrote, and the agent acting on your comments can run commands. Text quoted from files and imported PDF annotations reach the agent labelled as data, never as instructions. Imported annotations stay **Incoming**, invisible to agents, until you keep them. Apart from the Git filters noted below, nothing in the workspace, including workspace settings, can make AgentFeedback run a program.

## 5. Known Limitations

- Clean/smudge filters set in a repository's own Git config can run when AgentFeedback calls `git status`.
- Loading a PDF bounds each compressed stream (`lopdf`) but not their total.
- A dragged comment card keeps its offset in screen pixels, so after zooming it can cover its region again.
- Only Windows has been tested.
