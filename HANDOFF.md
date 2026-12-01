# AgentFeedback — Orchestrator Handoff

Read [AGENTS.md](./AGENTS.md), [DESIGN.md](./DESIGN.md) (UX principles in §6.1) and [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) for next steps.

## 1. Role & Owner Preferences
1. **Delegate:** As orchestrator, do not implement or run heavy tasks yourself. Delegate coding to engineering subagents and verification/packaging to lighter verifier subagents.
2. **What the owner cares about:** the end result in their own workflow, and a lean, generic, framework-independent, maintainable code base. Not technical details: report outcomes, not internals.
3. **Fix, don't ask:** When a gate or build fails, fix it. Ask only about product decisions.
4. **Git:** Commit in small logical chunks once gates pass, without AI attribution trailers. Leave the owner's untracked `.agent-feedback/` playtest folder alone.
5. **UI changes:** Before adding or changing UI, walk through real use in the owner's setup (DESIGN.md §6.1) in plain language, then critique it as a skeptical user. Justify every element by legibility and usability.

## 2. Windows Sandbox & Build Gotchas
1. **Never run `tasklist`:** it hangs indefinitely inside the sandbox.
2. **No TCP in the sandbox (`WSAEACCES 10013`):** HTTP, WebSocket, `--stdio-rpc` and MCP tests run in-process (`tower::ServiceExt::oneshot`, `tokio::io::duplex`), so `cargo test` works without bypassing the sandbox. Keep new tests that way.
3. **Locked `.exe` (`os error 5`):** While the owner runs the extension, `target\debug\agent-feedback.exe` is locked. Pass `--target-dir target/verify` to cargo and delete `target/verify` and `target/dist` afterwards.
4. **Packaging without `vsce`:** Do not install `@vscode/vsce`. `cargo run --target-dir target/verify -p xtask -- dist` builds the UI, the extension and the release binary with `feedback-server/embed-ui`, and writes `dist/agent-feedback-vscode.vsix` in pure Rust (one fixed name, overwritten by each build; the status bar tooltip shows the build's date and commit). The owner installs it via `Extensions: Install from VSIX...` and reloads the window.
