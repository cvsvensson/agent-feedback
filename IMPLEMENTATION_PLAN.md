# AgentFeedback — Plan

> **Spec:** [DESIGN.md](./DESIGN.md) · **Rules:** [AGENTS.md](./AGENTS.md)

## Current State
Everything in [DESIGN.md](./DESIGN.md) is built and committed on `main`, and packaged as a `.vsix` with all gates green. The VS Code UI follows the UX principles in [DESIGN.md §6.1](./DESIGN.md#61-ux-principles); what remains is proving it in real use and cleaning up the code base.

## Phase 1 — Playtest Loop
The owner uses the latest `.vsix` in their real workflow; its status bar tooltip names the build (date and commit). Each piece of feedback becomes one small fix: check it against the UX principles, implement, run the gates, commit, repackage, hand back.
`cargo run -p xtask -- demo` resets `dist/demo-workspace/`, a folder with comments in every state and a checklist for testing a build by hand.

## Phase 2 — Open Review Items
- A deep security review of the whole project waits until the tool is shared with others.
- The CLI cannot tell the user from an agent: an agent with a shell can run `list --incoming` and `adopt`, or start `serve`, and so keep an imported annotation (owner's decision: Keep only from the IDE or browser, or a confirmation an agent cannot answer).
- An agent's `delete` without an etag, racing with a scan that turns the thread Incoming, still deletes it.
- Loading a PDF bounds each compressed stream but not their total; a total needs support in `lopdf`.
- Clean/smudge filters set in a repository's own Git config can still run during `git status`.

## Phase 3 — Tests That Check What the Agent Receives
- **Golden corpus (done):** `crates/agent-feedback/tests/agent_view.rs` and `packages/feedback-protocol/src/prompt.golden.test.ts` compare what MCP, the CLI and the copied prompt give for every demo thread (plus a Typst PDF comment) with `fixtures/golden/` (`AGENT_FEEDBACK_BLESS=1` rewrites them); `edit_scenarios.rs` checks where comments go after scripted edits. Not covered: PDF region crops (no pure-Rust renderer) and Quarto.
- **Agent round trip (run by hand):** a fresh agent receives only `fixtures/golden/prompts.txt` and the demo workspace and must identify the passage and the request; a second agent compares with ground truth. Not automated.
- **Viewer (done):** `npm run test:viewer -w @agent-feedback/ui` (`packages/feedback-ui/scripts/test-viewer.mjs`) loads the real viewer bundle from `agent-feedback serve --http` in a headless Edge/Chrome/Chromium at 600×900 against a fresh demo workspace and checks, through the DevTools protocol with real mouse and keyboard input, what is drawn and clickable: CSP, strip counts, marker positions, cards, the right-click menu, the composer and its shortcuts, region drags and crops, zoom, dragged cards following their marker, Reply, Resolve, Incoming, stepping and Copy, on both PDFs and images where both have the behaviour, plus the notice shown for a source file and source-hint chips as plain labels. It saves a screenshot per document in `packages/feedback-ui/dist/viewer-test/`. It drives the standalone transport only. `npm run test:vscode` sees the VS Code webviews only from the extension side (webview content is out of its reach): it checks that a viewer's comments and file and the selection when stepping reach the webview. Not covered: anything clicked or drawn inside a VS Code webview (its card stepper, Show Change and Copy on cards, theme colours).
- **Usability runs (run by hand):** agents carry out realistic review tasks in the viewer at 600px width and report dead ends, surprises and inconsistencies against DESIGN.md §6.1. Open from the last run, for the owner to decide: region `#N` tags renumber when other comments are resolved and differ from the card stepper's count; a Markdown comment on a selection anchors the whole block; Markdown cards insert rows, stay open when stepping and ignore Escape, unlike PDF and image cards; delete has no confirmation or undo; a dragged card keeps its offset in screen pixels, so it covers its region again after zooming; the PDF region composer appears late and drops keystrokes typed meanwhile.

## Phase 4 — Other Operating Systems
Run the gates and build the `.vsix` on Windows, macOS and Linux in CI. Needs a hosted repository (owner's decision).

## Phase 5 — Code-Health Cleanup
After two discarded UIs, remove what the audit found. The TypeScript packages are done.
- layering violations (see [AGENTS.md](./AGENTS.md));
- format- or host-specific special-casing in the Rust crates outside the resolver pipeline;
- logic duplicated across adapters (extension, server, CLI);
- the Markdown viewer numbers blocks from the top of the file, while the Rust block walk skips YAML front matter, so `block_ordinal`s differ in files that start with front matter (only matters for anchors without `source_lines`);

Prefer deleting to adding.

## Standing Scope Decisions
- The standalone browser path (`agent-feedback open`, `serve --http`, HTTP/WS) stays, so the tool is not tied to VS Code, but its viewer shows PDFs, images and Markdown only. Source code and Git diffs are commented on in an editor: VS Code's native comment threads, or any other editor through the stdio RPC.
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
- Before packaging, `npm run test:vscode -w agent-feedback-vscode` must also pass: it opens a VS Code window briefly (the first run downloads VS Code into `.vscode-test/`) and checks the demo checklist in a temporary demo workspace and profile.
- Before packaging, `npm run test:viewer -w @agent-feedback/ui` must also pass (about 20 s plus builds; needs Edge, Chrome or Chromium installed, `AGENT_FEEDBACK_BROWSER` picks one): it checks the PDF, image and Markdown views in a headless browser at 600px.
- Package with `cargo run --target-dir target/verify -p xtask -- dist` (builds UI, extension and release binary, writes `dist/agent-feedback-vscode.vsix`, overwriting the previous build, and stamps the build's date and commit into it).
- A failing gate gets fixed, not reported and left.
- Commit to `main` in small logical chunks once gates pass. No AI attribution trailers in commit messages.
