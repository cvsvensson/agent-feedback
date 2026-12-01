# AgentFeedback — Plan

> **Spec:** [DESIGN.md](./DESIGN.md) · **Rules:** [AGENTS.md](./AGENTS.md)

## Current State
Everything in [DESIGN.md](./DESIGN.md) is built and committed on `main`, and v0.4.0 is packaged as a `.vsix` with all gates green. The VS Code UI follows the UX principles in [DESIGN.md §6.1](./DESIGN.md#61-ux-principles); what remains is proving it in real use and cleaning up the code base.

## Phase 1 — Playtest Loop
The owner uses the 0.4.0 `.vsix` in their real workflow. Each piece of feedback becomes one small fix: check it against the UX principles, implement, run the gates, commit, repackage, hand back.

## Phase 2 — Code-Health Audit & Cleanup
After two discarded UIs, audit the code base and remove what is found:
- dead code, CSS and tests left from earlier UIs;
- layering violations (see [AGENTS.md](./AGENTS.md));
- format- or host-specific special-casing outside `ViewerRegistry`, `FeedbackTransport` and the resolver pipeline;
- logic duplicated across adapters (extension, webview, server, CLI);
- dependencies that are no longer needed.

Prefer deleting to adding.

## Standing Scope Decisions
- The standalone browser path (`agent-feedback open`, HTTP/WS, `CodeViewer`, `DiffViewer`) keeps building and passing tests but is frozen. New UX work targets the VS Code extension and the shared `feedback-ui` core.
- The agent-facing surface (MCP, CLI, clipboard prompt) is not extended without a concrete need.

## Working Rules
- The orchestrator delegates implementation and verification to subagents.
- Gates, all exiting `0`:
  ```powershell
  cargo run -p xtask -- codegen --check
  cargo test --workspace
  cargo clippy --workspace --all-targets -- -D warnings
  npm run typecheck
  npm test
  ```
  If `target\debug\agent-feedback.exe` is locked (extension running), add `--target-dir target/verify` to the cargo commands and delete `target/verify` and `target/dist` afterwards.
- Package with `cargo run --target-dir target/verify -p xtask -- dist` (builds UI, extension and release binary, writes `dist/agent-feedback-vscode-<version>.vsix`).
- A failing gate gets fixed, not reported and left.
- Commit to `main` in small logical chunks once gates pass. No AI attribution trailers in commit messages.
