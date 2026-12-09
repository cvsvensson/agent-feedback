# Agents

## Copied prompt

**Copy N open** in the status bar, the copy icon on the **Open** header of the **Feedback** sidebar, **Copy** on a card, **Save & Copy** when writing a comment, or **Agent Feedback: Copy Open Feedback Instructions** copy the open comments as a prompt. It contains the file, location and quoted text of each comment, and the path of the bundled `agent-feedback` binary so the agent can reply and resolve without MCP.

## MCP

MCP lets agents read and answer comments without pasting. It needs the standalone binary on `PATH` (or its full path in `command`); see [Command line](cli.md#standalone-binary). Add the stdio server to your agent's configuration (`.mcp.json` for Claude Code, `mcp_config.json` for Antigravity, or the Cursor settings):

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

Exposed capabilities:

- **Tools:** `list_feedback`, `get_feedback` (attaches inline PNG crops), `resolve_feedback`, `reply_feedback`, `reopen_feedback`, `create_feedback`, `delete_feedback`
- **Prompt:** `fix-open-feedback`
- **Resources:** `feedback://summary`, `feedback://thread/{id}`, `feedback://blob/{sha256}`

## Skill file

`init-skill` writes a `SKILL.md` that describes the workflow to the agent:

```bash
agent-feedback init-skill --target antigravity   # .agent/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target claude        # .claude/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target codex         # .agents/skills/agent-feedback/SKILL.md
agent-feedback init-skill --target generic       # SKILL.md
```

## Security model

Workspace files are treated as untrusted: you may open a repository or PDF someone else wrote, and the agent acting on your comments can run commands. Text quoted from files and imported PDF annotations reach the agent labelled as data, never as instructions. Imported annotations stay incoming, invisible to agents, until you keep them. Nothing in the workspace, including workspace settings and the repository's own Git config, filters and hooks, can make Agent Feedback run a program.
