# Command line

## Standalone binary

The extension bundles the `agent-feedback` binary and needs no separate install. Download the standalone binary (`agent-feedback-<platform>`, `.exe` on Windows) from the [latest release](https://github.com/cvsvensson/agent-feedback/releases/latest), rename it to `agent-feedback` and put it on `PATH` for:

- MCP ([Agents](agent-setup.md))
- the browser viewer without VS Code
- the editor bridge for other editors
- scripting

## Browser viewer

For PDFs, images and Markdown, without an IDE extension. Source files and Git diffs are commented on in an editor.

```bash
agent-feedback open path/to/file.pdf
```

## Editor bridge

A JSON-RPC 2.0 stdio bridge for Neovim, Zed, Helix, Emacs and similar editors:

```bash
agent-feedback --workspace /path/to/repo serve --stdio-rpc
```

## Commands

Commands accept `--workspace <PATH>`, `--json` and `--quiet`.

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
