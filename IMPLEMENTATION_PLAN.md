# AgentFeedback — Plan

> **Spec:** [DESIGN.md](./DESIGN.md) · **Rules:** [AGENTS.md](./AGENTS.md)

## Current State
Everything in [DESIGN.md](./DESIGN.md) is built and committed on `main`, and v0.4.0 is packaged as a `.vsix` with all gates green. The VS Code UI follows the UX principles in [DESIGN.md §6.1](./DESIGN.md#61-ux-principles); what remains is proving it in real use and cleaning up the code base.

## Phase 1 — Playtest Loop
The owner uses the 0.4.0 `.vsix` in their real workflow. Each piece of feedback becomes one small fix: check it against the UX principles, implement, run the gates, commit, repackage, hand back.

## Phase 2 — Correctness Fixes
Each fix comes with a test that reproduces the defect.
1. Remove the `synctex edit` CLI fallback (a crafted `.synctex` file can inject a shell command through it).
2. Store robustness: reject a thread file whose `id` differs from its file name; one corrupt thread file must not fail operations on other threads; preserve fields written by a newer binary; write `config.json` atomically; refuse symlinked store directories and blobs; `gc` spares freshly uploaded blobs; `refresh` survives an etag conflict; accept `[::1]` in the `Host` check.
3. PDF annotation import: a deleted imported thread stays deleted; an edited or moved annotation updates its thread instead of adding one; reader replies (`/IRT`) attach to their parent; a failing PDF is skipped without failing the list; imported threads carry a visible origin label.

## Phase 3 — Tests That Check What the Agent Receives
- **Golden corpus:** fixture files of every kind (code, Markdown, diff, LaTeX and Typst PDFs, image) with comments at known spots; compare the copied prompt and MCP output with stored expectations (file, line, quote, source hint, crop), and check that comments follow scripted edits.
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
- Package with `cargo run --target-dir target/verify -p xtask -- dist` (builds UI, extension and release binary, writes `dist/agent-feedback-vscode-<version>.vsix`).
- A failing gate gets fixed, not reported and left.
- Commit to `main` in small logical chunks once gates pass. No AI attribution trailers in commit messages.
