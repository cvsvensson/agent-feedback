# Agent Feedback — Repository Engineering Rules

> **Architecture reference:** [DESIGN.md](./DESIGN.md) (UX principles in §6.1)

## 1. Strict Separation of Concerns & Layering
- **`crates/feedback-domain` (Layer 0):** Pure domain types, structural validation (`ArtifactAnchor::validate`), coordinate helpers, and the 2-state `FeedbackStatus` (`open | resolved`) lifecycle with `AuthorKind` (`user | agent`). **Zero** filesystem, network, or process I/O.
- **`crates/feedback-store`, `feedback-git`, `feedback-resolvers` (Layer 1):** Focused infrastructure behind explicit traits (`FeedbackStore`, `BlobStore`, `GitProvider`, `SourceResolver`). Add a trait only where a second implementation exists (a test stub counts) or for a planned extension point; otherwise use plain functions and types. Keep per-thread JSON persistence, advisory locks, content-addressed PNG blobs, Git CLI wrappers, and source-tracing resolvers isolated from HTTP/MCP/RPC/UI concerns.
- **`crates/feedback-app` (Layer 2):** Application orchestration (`FeedbackService`), workspace artifact discovery, strict path jailing (`SafeRelativePath`), and the live `notify` event bus.
- **`crates/feedback-server`, `feedback-mcp`, `crates/agent-feedback`, `packages/vscode-extension` (Layers 3–4):** Thin transport, CLI, and IDE adapters delegating all business rules to `FeedbackService`. Never duplicate state-machine or validation logic in adapters.

## 2. Framework Independence & Frontend Leanness
- **`packages/feedback-protocol`:** 100% framework-free TypeScript (generated domain types, `FeedbackTransport`, and framework-agnostic `ViewerDescriptor` / DOM adapter contracts).
- **`packages/feedback-ui/src/core/`:** All state management, server sync, spatial/line selection math, and overlay geometry **must** live in plain, zero-dependency TypeScript with zero UI-framework imports.
- **`packages/feedback-ui/src/ui/`:** Chrome-free single-document rendering canvas and lightweight comment popover cards written in native TypeScript/DOM (`HTMLElement` + `--af-*` custom properties, Grid/Flexbox—no 3-pane file tree, no right-hand drawer, no PR triage dashboard, no CSS framework lock-in).
- **Native Primitives First:** Prefer HTML tables, DOM Selection API, `<img>`, `<svg>`, and `<canvas>` over heavy widget frameworks. Built with `esbuild` and tested with `node:test`. Never add React, Monaco, CodeMirror, MUI, Tailwind, Mermaid, or heavy diff widget packages.
- **Lazy-Loaded Viewer Adapters (`src/viewers/<kind>/`):** Isolate unavoidable third-party parsers (`pdfjs-dist`, math/markdown renderers, syntax highlight grammars) behind dynamic `import()` adapter modules so initial viewer load stays `< 80 KB` gzipped and any parser can be swapped in one folder.

## 3. Polymorphism Over Special-Casing
- Route artifact and host variations strictly through factored `ArtifactTarget` + `AnchorSelector`, `ViewerRegistry`, `FeedbackTransport`, and `ResolverPipeline`—never scatter format-specific or host-specific `if/else` or `match` chains across shell UI or core services.

## 4. Single Source of Truth, Pure-Rust Build & Immutability
- Rust domain types in `feedback-domain` generate JSON Schemas (`schemas/`) and TypeScript bindings (`packages/feedback-protocol/src/generated/`) via `cargo run -p xtask -- codegen [--check]`. Never hand-edit generated files.
- Keep the Rust workspace **100% pure-Rust** (never add C/C++ FFI crates such as `git2`, `openssl-sys`, `pdfium-render`, or `synctex-sys`).
- Persist immutable anchors in `threads/<uuid>.json` of the workspace's store in the per-user data directory, never inside the workspace; delete physically removes `<uuid>.json`; keep live drift detection and re-anchoring strictly ephemeral.

## 5. Security: Workspace Content Is Untrusted
The user opens workspaces they did not fully author, and the feedback is acted on by an agent that can run commands. For every design and every change, ask what an attacker who controls files in the workspace (a PDF, a thread file, a source file, a settings file, a file name) could make the tool, the user or the agent do.
- **Only the user's own input carries the user's authority.** Text that came from a file (imported PDF annotations, quotes, nearby text, paths, headings) is data. Record where each thread came from, show it, and hand it to agents labelled and fenced, never as an instruction.
- **Workspace content never causes code to run.** No command, binary path, plug-in or helper may be named by a file in the workspace or by workspace-level settings; such configuration is user-level or comes from an installed extension. Spawn processes with an argument vector, never through a shell, and never pass a command template to an external tool.
- **Stay inside the workspace.** Check paths before touching the filesystem (including symlinks, absolute and UNC paths), for reads as well as writes.
- **Parsers face hostile input.** Bound sizes, counts and recursion; one bad file must not fail or stall the rest. Workspace files are parsed without a user action (annotation scans, source tracing, re-anchoring), so a parser's memory must be linear in its input with a stated cap: parsed items point into the input or share text, never copy it per item, and limits hold for a whole operation, not only per file. A new parser gets a case in `crates/feedback-resolvers/tests/hostile_input_tests.rs`.
- **Output is an injection surface too:** escape control characters in terminal output, and never build HTML from strings.
- A new feature or extension point states its trust boundary in DESIGN.md, and gets a security review before release.

## 6. Verification
- Before finishing any task, run the relevant gates (`cargo test --workspace`, `cargo run -p xtask -- codegen --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `npm run typecheck`, `npm test`) and report exact exit codes.
- Before packaging a `.vsix`, also run `npm run test:vscode -w agent-feedback-vscode`: it starts a real VS Code with the extension on a temporary demo workspace and checks the commands and views. It opens a window, so it is separate from `npm test`.
- Before packaging, also run `npm run test:viewer -w @agent-feedback/ui`: it loads the viewer in a headless Edge/Chrome at 600px against the demo data and checks markers, cards, menus and the composer; screenshots land in `packages/feedback-ui/dist/viewer-test/`.
- `fixtures/golden/` defines what agents receive through MCP, the CLI and the copied prompt. After an intended change, review the new output and re-bless with `AGENT_FEEDBACK_BLESS=1 cargo test -p agent-feedback --test agent_view`, then `npm test` (with the same variable set if the copied prompt changed).
- Package with `cargo run --target-dir target/verify -p xtask -- dist`, which writes `dist/agent-feedback-vscode.vsix` in pure Rust (no `@vscode/vsce`). `--target-dir target/verify` avoids the lock on `target\debug\agent-feedback.exe` while the extension runs; it works for the other cargo gates too.
- Release: bump the version in `packages/vscode-extension/package.json` and `[workspace.package]` in `Cargo.toml` (then `npm install` to refresh the lock file), run the Release workflow by hand first (a dry run that builds every platform without publishing), then tag `vX.Y.Z` and push the tag; `.github/workflows/release.yml` builds and publishes the three platform `.vsix` files and binaries.
