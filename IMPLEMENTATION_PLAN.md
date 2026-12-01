# AgentFeedback — Plan

> **Spec:** [DESIGN.md](./DESIGN.md) · **Rules:** [AGENTS.md](./AGENTS.md)

## Current State
Everything in [DESIGN.md](./DESIGN.md) is built and committed on `main`, and v0.5.0 is packaged as a `.vsix` with all gates green. The VS Code UI follows the UX principles in [DESIGN.md §6.1](./DESIGN.md#61-ux-principles); what remains is proving it in real use and cleaning up the code base.

## Phase 1 — Playtest Loop
The owner uses the 0.5.0 `.vsix` in their real workflow. Each piece of feedback becomes one small fix: check it against the UX principles, implement, run the gates, commit, repackage, hand back.
`cargo run -p xtask -- demo` resets `dist/demo-workspace/`, a folder with comments in every state and a checklist for testing a build by hand.

## Phase 2 — Open Review Items
- Review the Incoming code (keep, delete, agent-facing filtering) for defects; a deep security review of the whole project waits until the tool is shared with others.
- Clean/smudge filters set in a repository's own Git config can still run during `git status`.
- Load the standalone viewer in a real browser to confirm it works under its Content-Security-Policy.

## Phase 3 — Tests That Check What the Agent Receives
- **Golden corpus (done):** `crates/agent-feedback/tests/agent_view.rs` and `packages/feedback-protocol/src/prompt.golden.test.ts` compare what MCP, the CLI and the copied prompt give for every demo thread (plus a Typst PDF comment) with `fixtures/golden/` (`AGENT_FEEDBACK_BLESS=1` rewrites them); `edit_scenarios.rs` checks where comments go after scripted edits. Not covered: PDF region crops (no pure-Rust renderer) and Quarto.
- **Agent round trip:** a fresh agent receives only the prompt and must identify the passage and the request; compare with ground truth.
- **Usability runs:** agents carry out realistic review tasks in the viewer at 600px width and report dead ends, surprises and inconsistencies against DESIGN.md §6.1.

## Phase 4 — Show Change
On a to-review thread, one action opens the difference in the commented file since the comment was written, at the commented spot.

## Phase 5 — Other Operating Systems
Run the gates and build the `.vsix` on Windows, macOS and Linux in CI. Needs a hosted repository (owner's decision).

## Phase 6 — Code-Health Cleanup
After two discarded UIs, remove what the audit found:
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
- Before packaging, `npm run test:vscode -w agent-feedback-vscode` must also pass: it opens a VS Code window briefly (the first run downloads VS Code into `.vscode-test/`) and checks the demo checklist in a temporary demo workspace and profile. Webview contents (cards and markers in the PDF, image and Markdown views) are not covered and still need a look by hand.
- Package with `cargo run --target-dir target/verify -p xtask -- dist` (builds UI, extension and release binary, writes `dist/agent-feedback-vscode-<version>.vsix`).
- A failing gate gets fixed, not reported and left.
- Commit to `main` in small logical chunks once gates pass. No AI attribution trailers in commit messages.
