# Agent Feedback

A VS Code extension for commenting on lines of code, Git diffs, Markdown, PDFs and images in your workspace, and handing the comments to an AI coding agent such as Claude Code, Copilot, Codex or Cursor.

You select something and write a comment. The extension copies all open comments as a prompt, with the file, location and quoted text of each. You paste it to your agent, which makes the changes and replies to or resolves each comment; the answers show up in the editor. It also works in other VS Code-based editors.

![Comments on code in VS Code, on a region of a PDF, and on part of an image, with an agent reply](docs/images/overview.png)

## Install

1. Download the `.vsix` for your platform from the [latest release](https://github.com/cvsvensson/agent-feedback/releases/latest): `agent-feedback-win32-x64.vsix`, `agent-feedback-linux-x64.vsix`, `agent-feedback-darwin-arm64.vsix` (Apple Silicon) or `agent-feedback-darwin-x64.vsix` (Intel Mac).
2. In VS Code, open the Extensions view, choose **`...` > Install from VSIX...** and select the file.

That is all; the `.vsix` contains everything it needs. Only Windows has been tested. The other builds exist but are untested.

In WSL, open the WSL window first and install the Linux `.vsix` from there. The projects you comment on must live in the WSL file system.

## Comment and hand off

- **Code and diffs:** click the `+` in the gutter, right-click **Add Feedback Comment**, or press `Ctrl+Alt+C` (`Cmd+Alt+C` on macOS).
- **PDFs, images and Markdown:** open the file with **Open in Agent Feedback** (editor title bar or Explorer context menu), then select text, a block or a region.
- **Hand off:** click **Copy N open** in the status bar (or **Save & Copy** when writing a comment) and paste the prompt into your agent. The prompt tells the agent how to reply to and resolve each comment.

Comments can be replied to, resolved, reopened and deleted from the editor. Comments are kept outside the repository, per user; see [Building and storage](docs/building.md#where-comments-are-stored).

## Optional: let the agent read comments directly

With MCP, an agent can list and resolve comments itself instead of receiving a pasted prompt. This needs the standalone `agent-feedback` binary from the release page on your `PATH`. Add to your agent's MCP configuration (for example `.mcp.json` for Claude Code):

```json
{
  "mcpServers": {
    "agent-feedback": { "command": "agent-feedback", "args": ["mcp"] }
  }
}
```

`agent-feedback init-skill` can also write a `SKILL.md` that describes the workflow to the agent. See [Agents](docs/agent-setup.md).

## Extension and command line

There is one program, the `agent-feedback` binary. The `.vsix` contains it, and the extension runs it in the background to store and manage comments. You do not install or run it yourself.

The copied prompt contains the full path of that bundled binary, so the agent can reply and resolve with it (`<path> resolve <id> --reply "..." --as agent`) without MCP and without changing `PATH`. Pasting the prompt is the whole basic workflow.

You need the standalone binary from the release page only for MCP, for commenting on PDFs, images and Markdown in a browser without VS Code (`agent-feedback open file.pdf`), for connecting other editors, and for scripting. See [Command line](docs/cli.md).

## More

- [Documents: PDF, Markdown and images](docs/viewing-documents.md)
- [Agents: MCP, skill file, prompt, security model](docs/agent-setup.md)
- [Command line](docs/cli.md)
- [Building from source, demo workspace, release checks](docs/building.md)
- [Design](DESIGN.md)
