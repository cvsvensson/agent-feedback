# Building and storage

## Build from source

`cargo run -p xtask -- dist` writes `dist/agent-feedback-vscode.vsix` for the current machine. Set `agentFeedback.binaryPath` in your user settings to make the extension use another binary.

## Demo workspace

`cargo run -p xtask -- demo` creates `dist/demo-workspace/` with sample files, comments in every state and a `CHECKLIST.md` of what to look at. Re-run it to reset.

`npm run figure:readme -w @agent-feedback/ui` renders the README figure, `docs/images/overview.png`, from the demo workspace in a headless Edge or Chrome.

## Release files

Each release file has a `.sha256` checksum and a build provenance attestation:

```bash
gh attestation verify <file> --repo cvsvensson/agent-feedback
```

## Where comments are stored

Comments and PNG crops live in your per-user data directory, one folder per workspace, and are not shared through git: `%LOCALAPPDATA%\agent-feedback`, `~/Library/Application Support/agent-feedback` or `~/.local/share/agent-feedback`. `AGENT_FEEDBACK_DATA_DIR` overrides it, and `agent-feedback doctor` prints the location. A comment is either `open` or `resolved`.
