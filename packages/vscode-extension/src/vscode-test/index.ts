// Runs inside the VS Code extension host started by `npm run test:vscode`, on the demo
// workspace seeded by `cargo run -p xtask -- demo`. Each check names the line of
// xtask/src/demo_checklist.md it automates. Checks run in order and share state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import type { ExtensionTestSurface, SidebarSnapshot } from "../extension";
import type { ThreadSection } from "../feedback-view-model";

const EXTENSION_ID = "cvsvensson.agent-feedback-vscode";
const CHECK_TIMEOUT_MS = 60_000;

interface Check {
  name: string;
  checklist: string;
  run: (api: ExtensionTestSurface) => Promise<void>;
  /** Set when the check exposes an open bug; its failure is reported but does not fail the run. */
  knownFailure?: string;
}

interface CheckResult {
  name: string;
  checklist: string;
  outcome: "pass" | "fail" | "known failure";
  error?: string;
  ms: number;
}

function workspaceRoot(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, "no workspace folder open");
  return folder.uri.fsPath;
}

function fileUri(name: string): vscode.Uri {
  return vscode.Uri.file(path.join(workspaceRoot(), name));
}

function gitStatus(): string {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: workspaceRoot(),
    encoding: "utf8",
  }).trim();
}

async function waitFor<T>(
  what: string,
  probe: () => T | undefined | null | false,
  timeoutMs = 20_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${what}; webview messages: ${webviewTraffic.join(", ") || "none"}; tabs: ${describeTabs()}`
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function threadsUnder(snap: SidebarSnapshot): SidebarSnapshot[] {
  return snap.node.kind === "thread" ? [snap] : snap.children.flatMap(threadsUnder);
}

function sections(api: ExtensionTestSurface) {
  const out = new Map<ThreadSection, { group: SidebarSnapshot; threads: SidebarSnapshot[] }>();
  for (const group of api.sidebar()) {
    if (group.node.kind === "group") {
      out.set(group.node.section, { group, threads: group.children.flatMap(threadsUnder) });
    }
  }
  return out;
}

function counts(api: ExtensionTestSurface): Record<ThreadSection, number> {
  const s = sections(api);
  const n = (k: ThreadSection) => s.get(k)?.threads.length ?? 0;
  return { incoming: n("incoming"), open: n("open"), review: n("review"), resolved: n("resolved") };
}

function threadId(snap: SidebarSnapshot): string {
  assert.equal(snap.node.kind, "thread");
  return snap.node.kind === "thread" ? snap.node.detail.item.id : "";
}

function idsIn(api: ExtensionTestSurface, section: ThreadSection): string[] {
  return (sections(api).get(section)?.threads ?? []).map(threadId);
}

/** Items in a copied prompt, each headed by its short id in brackets. */
function itemCount(prompt: string): number {
  return prompt.match(/^\[[0-9a-f]{8}\] /gm)?.length ?? 0;
}

function threadIn(api: ExtensionTestSurface, section: ThreadSection, labelPrefix: string): SidebarSnapshot {
  const found = (sections(api).get(section)?.threads ?? []).find((t) =>
    String(t.item.label).startsWith(labelPrefix)
  );
  assert.ok(found, `no ${section} thread labelled ${labelPrefix}…`);
  return found;
}

function sectionOf(api: ExtensionTestSurface, id: string): ThreadSection | undefined {
  for (const [section, { threads }] of sections(api)) {
    if (threads.some((t) => threadId(t) === id)) return section;
  }
  return undefined;
}

/** Runs `action`, confirming every modal warning with "Delete"; returns the warnings shown. */
async function answeringModals(action: () => Thenable<unknown>): Promise<string[]> {
  const prompts: string[] = [];
  const window = vscode.window as { showWarningMessage: (...args: unknown[]) => unknown };
  const original = window.showWarningMessage;
  window.showWarningMessage = async (message: unknown, ...rest: unknown[]) => {
    prompts.push(String(message));
    const options = rest[0] as vscode.MessageOptions | undefined;
    return options?.modal ? "Delete" : undefined;
  };
  try {
    await action();
  } finally {
    window.showWarningMessage = original;
  }
  return prompts;
}

function tooltipText(item: vscode.TreeItem): string {
  const t = item.tooltip;
  // MarkdownString.appendText encodes spaces as &nbsp;.
  return (typeof t === "string" ? t : (t?.value ?? "")).replaceAll("&nbsp;", " ");
}

async function closeAllEditors(): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
}

function activeTabInput(): unknown {
  return vscode.window.tabGroups.activeTabGroup.activeTab?.input;
}

function isActiveCustomEditor(viewType: string, file: string): boolean {
  const input = activeTabInput();
  return (
    input instanceof vscode.TabInputCustom &&
    input.viewType === viewType &&
    input.uri.fsPath === fileUri(file).fsPath
  );
}

const VIEWER_FOR: Record<string, string> = {
  ".pdf": "agentFeedback.pdfViewer",
  ".png": "agentFeedback.imageViewer",
};

/** The file a thread is on, or null for a comment on a diff. */
function targetFile(snap: SidebarSnapshot): string | null {
  const target = snap.node.kind === "thread" ? snap.node.detail.item.anchor.target : null;
  return target?.kind === "workspace_file" ? target.path : null;
}

/**
 * Messages the extension posts to any webview. Webviews are sandboxed from the extension host,
 * so what the extension sends them is what these checks can observe.
 */
const toWebviews: { type?: string; [key: string]: unknown }[] = [];

/** Both directions of webview messaging during the current check, for timeout messages. */
const webviewTraffic: string[] = [];

function describeTabs(): string {
  const tabs = vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.map((tab) => {
      const input = tab.input;
      const kind =
        input instanceof vscode.TabInputCustom
          ? `custom ${input.viewType} ${input.uri.fsPath}`
          : input instanceof vscode.TabInputWebview
            ? `webview ${input.viewType}`
            : input instanceof vscode.TabInputText
              ? `text ${input.uri.fsPath}`
              : "other";
      return `${tab.isActive ? "*" : ""}${tab.label} (${kind})`;
    })
  );
  return tabs.join(", ") || "none";
}

function describeMessage(m: { type?: string; [key: string]: unknown }): string {
  if (m.type === "rpc.request") return `rpc.request ${String(m.method)}`;
  if (m.type === "rpc.response" && m.error) return `rpc error ${JSON.stringify(m.error)}`;
  return String(m.type);
}

/**
 * How many webviews have reported ready. A check that opens a viewer waits for it to start:
 * after a webview is closed before its page has run, VS Code can leave the next one blank for
 * tens of seconds.
 */
function viewersStarted(): number {
  return webviewTraffic.filter((m) => m === "from webview: webview.ready").length;
}

function recordMessagesToWebviews(): void {
  const probe = vscode.window.createWebviewPanel("agentFeedbackTest.probe", "probe", {
    viewColumn: vscode.ViewColumn.Active,
    preserveFocus: true,
  });
  const webviewClass = Object.getPrototypeOf(probe.webview) as vscode.Webview;
  probe.dispose();
  const original = webviewClass.postMessage;
  webviewClass.postMessage = function (this: vscode.Webview, message: unknown) {
    toWebviews.push(message as (typeof toWebviews)[number]);
    webviewTraffic.push(`to webview: ${describeMessage(message as (typeof toWebviews)[number])}`);
    return original.call(this, message);
  };
  // VS Code assigns each webview's `onDidReceiveMessage` in its constructor; a setter on the
  // prototype sees that assignment and stores a recording wrapper on the instance instead.
  Object.defineProperty(webviewClass, "onDidReceiveMessage", {
    configurable: true,
    set(this: vscode.Webview, event: vscode.Event<unknown>) {
      const recording: vscode.Event<unknown> = (listener, thisArg, disposables) =>
        event(
          (m) => {
            webviewTraffic.push(`from webview: ${describeMessage(m as (typeof toWebviews)[number])}`);
            return listener.call(thisArg, m);
          },
          undefined,
          disposables
        );
      Object.defineProperty(this, "onDidReceiveMessage", { value: recording, configurable: true });
    },
  });
}

const checks: Check[] = [
  {
    name: "sidebar and status bar after opening",
    checklist:
      "Right after opening: sidebar Incoming (2) with reviewed.pdf (2), Open (9), To review (2), Resolved (2) collapsed; status bar; git status lists only sample.py",
    async run(api) {
      await waitFor("the seeded comments in the sidebar", () => {
        const c = counts(api);
        return c.open === 9 && c.incoming === 2 && c.review === 2 && c.resolved === 2;
      });
      const s = sections(api);
      assert.deepEqual(
        api.sidebar().map((g) => g.item.label),
        ["Incoming (2)", "Open (9)", "To review (2)", "Resolved (2)"]
      );
      assert.deepEqual(
        s.get("incoming")!.group.children.map((c) => c.item.label),
        ["reviewed.pdf (2)"]
      );
      assert.equal(
        s.get("resolved")!.group.item.collapsibleState,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      assert.equal(api.statusBarText(), "$(clippy) Copy 9 open · 2 to review · 2 incoming");
      assert.equal(gitStatus(), "M sample.py");
    },
  },
  {
    name: "Open in Agent Feedback title-bar button",
    checklist:
      "sample.md / sample.pdf / sample.png: the Open in Agent Feedback icon in the editor title bar opens our viewer",
    async run() {
      const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
      const contributes = ext.packageJSON.contributes;
      const command = contributes.commands.find(
        (c: { command: string }) => c.command === "agentFeedback.openInAgentFeedback"
      );
      assert.equal(command.title, "Open in Agent Feedback");
      assert.equal(command.icon, "$(comment-discussion)");
      const titleEntries: { command: string; when: string }[] = contributes.menus["editor/title"];
      const ours = titleEntries.filter((e) => e.command === "agentFeedback.openInAgentFeedback");
      assert.equal(ours.length, 3);
      for (const kind of ["md", "pdf", "png"]) {
        assert.ok(ours.some((e) => e.when.includes(kind)), `no editor/title entry for .${kind}`);
      }

      await closeAllEditors();
      for (const [file, viewType] of [
        ["sample.pdf", "agentFeedback.pdfViewer"],
        ["sample.png", "agentFeedback.imageViewer"],
      ] as const) {
        const started = viewersStarted();
        await vscode.commands.executeCommand("agentFeedback.openInAgentFeedback", fileUri(file));
        await waitFor(`the ${viewType} tab for ${file}`, () => isActiveCustomEditor(viewType, file));
        await waitFor(`the viewer for ${file} to start`, () => viewersStarted() > started);
      }
      await vscode.window.showTextDocument(fileUri("sample.md"));
      const started = viewersStarted();
      await vscode.commands.executeCommand("agentFeedback.openInAgentFeedback", fileUri("sample.md"));
      await waitFor("the Markdown preview tab", () => {
        const input = activeTabInput();
        return (
          input instanceof vscode.TabInputWebview &&
          input.viewType.endsWith("agentFeedback.markdownPreview")
        );
      });
      await waitFor("the Markdown preview to start", () => viewersStarted() > started);
      await closeAllEditors();
    },
  },
  {
    name: "a PDF viewer loads its comments and the file through the extension",
    checklist: "sample.pdf: Open in Agent Feedback shows the PDF with its 2 open comments",
    async run() {
      await closeAllEditors();
      toWebviews.length = 0;
      await vscode.commands.executeCommand("agentFeedback.openInAgentFeedback", fileUri("sample.pdf"));
      await waitFor("the comments on sample.pdf sent to its viewer", () =>
        toWebviews.some((m) => {
          const items = m.type === "rpc.response" && (m.result as { items?: { target_path: string }[] })?.items;
          return Array.isArray(items) && items.filter((i) => i.target_path === "sample.pdf").length === 2;
        })
      );
      await waitFor("the bytes of sample.pdf sent to its viewer", () =>
        toWebviews.some((m) => {
          const base64 = m.type === "rpc.response" && (m.result as { base64?: string })?.base64;
          return typeof base64 === "string" && Buffer.from(base64, "base64").subarray(0, 5).toString() === "%PDF-";
        })
      );
      await closeAllEditors();
    },
  },
  {
    name: "stepping next/previous",
    checklist:
      "Stepping: Alt+] opens the first open comment (sample.py 21–23) with 1/9; Alt+] and Alt+[ move through the 9 open comments in the order they were written, opening the PDF and image viewers on their comments",
    async run(api) {
      await closeAllEditors();
      const open = sections(api).get("open")!.threads;
      const order = open.map(threadId);
      assert.equal(order.length, 9);
      assert.ok(String(open[0]!.item.label).startsWith("sample.py:21"));
      const viewers = new Set<string>();
      const step = async (command: string, i: number) => {
        toWebviews.length = 0;
        await vscode.commands.executeCommand(command);
        await waitFor(`step ${i + 1}/9`, () => api.activeThreadId() === order[i]);
        const native = api.editorThreads().find((t) => t.id === order[i]);
        if (native) {
          assert.ok(
            native.thread.label?.startsWith(`${i + 1}/9 · Agent Feedback`),
            native.thread.label
          );
        }
        const file = targetFile(open[i]!);
        const viewType = file && VIEWER_FOR[path.extname(file)];
        if (file && viewType) {
          viewers.add(viewType);
          await waitFor(`the ${viewType} tab for ${file}`, () => isActiveCustomEditor(viewType, file));
          await waitFor(`the viewer told to show ${i + 1}/9`, () =>
            toWebviews.some(
              (m) =>
                m.type === "webview.selectThread" &&
                m.threadId === order[i] &&
                m.reviewIndex === i + 1 &&
                m.reviewTotal === 9
            )
          );
        }
      };
      for (let i = 0; i < 9; i++) {
        await step("agentFeedback.nextThread", i);
      }
      await step("agentFeedback.nextThread", 0);
      await step("agentFeedback.prevThread", 8);
      assert.deepEqual([...viewers].sort(), Object.values(VIEWER_FOR).sort(), "viewers stepped through");
      await closeAllEditors();
    },
  },
  {
    name: "copy open feedback for the agent",
    checklist:
      "Copying for the agent: the status-bar copy gives a prompt for the 9 open comments, the kept annotation labelled; Incoming annotations are not included",
    async run(api) {
      await closeAllEditors();
      const saved = await vscode.env.clipboard.readText();
      try {
        await vscode.env.clipboard.writeText("");
        await vscode.commands.executeCommand("agentFeedback.copyOpenForAgent");
        const prompt = await vscode.env.clipboard.readText();
        assert.ok(
          prompt.startsWith("Feedback from the user on workspace `demo-workspace`"),
          prompt.slice(0, 200)
        );
        assert.equal(itemCount(prompt), 9);
        for (const id of idsIn(api, "open")) {
          assert.ok(prompt.includes(`[${id.slice(0, 8)}]`), `open thread ${id} missing`);
        }
        for (const id of idsIn(api, "incoming")) {
          assert.ok(!prompt.includes(id.slice(0, 8)), `incoming thread ${id} included`);
        }
        assert.ok(prompt.includes("from a PDF annotation the user wants addressed"));
      } finally {
        await vscode.env.clipboard.writeText(saved);
      }
    },
  },
  {
    name: "Add Feedback Comment in sample.py",
    checklist:
      "sample.py: Add Feedback Comment opens an empty comment box; Save & Copy adds an open comment, copies it alone, and creates no file in the folder",
    async run(api) {
      const before = counts(api);
      const statusBefore = gitStatus();
      const editor = await vscode.window.showTextDocument(fileUri("sample.py"));
      editor.selection = new vscode.Selection(5, 0, 6, 0);
      await vscode.commands.executeCommand("agentFeedback.addComment");
      const draft = await waitFor("a draft comment thread", () =>
        api.editorThreads().find((t) => t.id === null)
      );
      assert.equal(draft.thread.uri.fsPath, fileUri("sample.py").fsPath);
      assert.equal(draft.thread.range?.start.line, 5);
      assert.equal(draft.thread.comments.length, 0);
      assert.equal(draft.thread.collapsibleState, vscode.CommentThreadCollapsibleState.Expanded);

      const reply: vscode.CommentReply = { thread: draft.thread, text: "Test comment from the VS Code tests" };
      const clipboard = await vscode.env.clipboard.readText();
      let copied: string;
      try {
        await vscode.commands.executeCommand("agentFeedback.submitAndCopyComment", reply);
        copied = await vscode.env.clipboard.readText();
      } finally {
        await vscode.env.clipboard.writeText(clipboard);
      }
      await waitFor("the new comment in Open", () => counts(api).open === before.open + 1);
      const saved = api.editorThreads().find((t) => t.thread === draft.thread);
      assert.ok(saved?.id, "the draft thread did not become a saved thread");
      assert.equal(sectionOf(api, saved.id), "open");
      assert.ok(
        copied.startsWith("Feedback from the user on workspace `demo-workspace`") &&
          copied.includes(`[${saved.id.slice(0, 8)}]`) &&
          itemCount(copied) === 1,
        copied.slice(0, 200)
      );
      assert.equal(gitStatus(), statusBefore);
      assert.ok(!fs.existsSync(path.join(workspaceRoot(), ".agent-feedback")));
      await closeAllEditors();
    },
  },
  {
    name: "Show Change on a to-review comment",
    checklist:
      "Review: Show Change on sample.py:25 opens a diff at line 25 in which only the docstring changed; the image comment has no Show Change",
    async run(api) {
      await closeAllEditors();
      const py = threadIn(api, "review", "sample.py:25");
      assert.equal(py.item.contextValue, "reviewChangeThread");
      assert.equal(threadIn(api, "review", "sample.png").item.contextValue, "reviewThread");
      await vscode.commands.executeCommand("agentFeedback.showChange", py.node);
      const diff = await waitFor("the Show Change diff editor", () => {
        const input = activeTabInput();
        return input instanceof vscode.TabInputTextDiff ? input : undefined;
      });
      assert.equal(diff.modified.fsPath, fileUri("sample.py").fsPath);
      const before = (await vscode.workspace.openTextDocument(diff.original)).getText();
      const now = (await vscode.workspace.openTextDocument(diff.modified)).getText();
      assert.equal(
        before.replace("measurements matching the chart fixtures.", "measurements, rounded to 3 digits."),
        now
      );
      assert.ok(now.includes("round(point.items_per_second / peak, 4)"));
      await waitFor("the commented line selected", () =>
        vscode.window.activeTextEditor?.selection.start.line === 24
      );
      assert.equal(api.activeThreadId(), threadId(py));
      await closeAllEditors();
    },
  },
  {
    name: "Reopen and Accept All to-review comments; reopen a resolved one with a note",
    checklist:
      "Review: Reopen on sample.py:25 moves it to Open; Accept All on the To review header moves the image one to Resolved",
    async run(api) {
      const py = threadId(threadIn(api, "review", "sample.py:25"));
      const png = threadId(threadIn(api, "review", "sample.png"));
      await vscode.commands.executeCommand(
        "agentFeedback.reopenThread",
        threadIn(api, "review", "sample.py:25").node
      );
      await waitFor("sample.py:25 in Open", () => sectionOf(api, py) === "open");
      await vscode.commands.executeCommand(
        "agentFeedback.acceptAllReview",
        sections(api).get("review")!.group.node
      );
      await waitFor("the image comment in Resolved", () => sectionOf(api, png) === "resolved");
      assert.equal(counts(api).review, 0);

      const resolved = await (async () => {
        await vscode.window.showTextDocument(fileUri("sample.py"));
        return waitFor("a resolved comment shown in sample.py", () =>
          api
            .editorThreads()
            .find(
              (t) =>
                t.id &&
                t.thread.uri.fsPath === fileUri("sample.py").fsPath &&
                sectionOf(api, t.id) === "resolved"
            )
        );
      })();
      const note = "Not fixed yet: the header is still wrong.";
      await vscode.commands.executeCommand("agentFeedback.submitComment", {
        thread: resolved.thread,
        text: note,
      } satisfies vscode.CommentReply);
      await waitFor("the reopened comment in Open", () => sectionOf(api, resolved.id!) === "open");
      const reopened = sections(api)
        .get("open")!
        .threads.find((t) => threadId(t) === resolved.id)!;
      assert.equal(
        reopened.node.kind === "thread" && reopened.node.detail.item.comments.at(-1)?.body,
        note
      );
      await closeAllEditors();
    },
  },
  {
    name: "Keep and Delete incoming annotations",
    checklist:
      "Incoming: Keep as My Comments moves one to Open, labelled from PDF; Delete on the Incoming header asks once and removes the other, which stays gone after Refresh",
    async run(api) {
      const [keep, drop] = sections(api).get("incoming")!.threads;
      assert.ok(keep && drop);
      const keepId = threadId(keep);
      const dropId = threadId(drop);
      await vscode.commands.executeCommand("agentFeedback.useIncoming", keep.node);
      await waitFor("the kept annotation in Open", () => sectionOf(api, keepId) === "open");
      const kept = sections(api).get("open")!.threads.find((t) => threadId(t) === keepId)!;
      assert.ok(tooltipText(kept.item).includes("from PDF"), tooltipText(kept.item));

      const prompts = await answeringModals(() =>
        vscode.commands.executeCommand(
          "agentFeedback.dismissIncoming",
          sections(api).get("incoming")!.group.node
        )
      );
      assert.deepEqual(prompts, ["Delete 1 incoming comment?"]);
      await waitFor("the deleted annotation to disappear", () => sectionOf(api, dropId) === undefined);
      await vscode.commands.executeCommand("agentFeedback.refresh");
      assert.equal(sectionOf(api, dropId), undefined);
      assert.equal(counts(api).incoming, 0);
    },
  },
  {
    name: "Delete All Resolved Comments",
    checklist:
      "Clear: Delete All Resolved Comments asks once, then the Resolved section is empty",
    async run(api) {
      const resolved = idsIn(api, "resolved");
      assert.ok(resolved.length > 0);
      const others = [...idsIn(api, "open"), ...idsIn(api, "review"), ...idsIn(api, "incoming")];
      const prompts = await answeringModals(() =>
        vscode.commands.executeCommand("agentFeedback.clearResolved")
      );
      assert.deepEqual(prompts, [`Delete ${resolved.length} resolved comments?`]);
      await waitFor("an empty Resolved section", () => counts(api).resolved === 0);
      for (const id of others) {
        assert.ok(sectionOf(api, id), `thread ${id} outside Resolved was deleted`);
      }
    },
  },
  {
    name: "Comment on a notebook cell",
    checklist:
      "sample.ipynb: Add Feedback Comment in the second cell saves a comment on that cell, listed as sample.ipynb cell 1:5 and shown in the cell again after reopening",
    async run(api) {
      await closeAllEditors();
      const notebook = await vscode.workspace.openNotebookDocument(fileUri("sample.ipynb"));
      await vscode.window.showNotebookDocument(notebook);
      const cellUri = () => notebook.cellAt(1).document.uri.toString();
      await vscode.window.showTextDocument(notebook.cellAt(1).document, {
        selection: new vscode.Selection(4, 0, 4, 4),
      });
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), cellUri());

      await vscode.commands.executeCommand("agentFeedback.addComment");
      const draft = await waitFor("a draft comment in the cell", () =>
        api.editorThreads().find((t) => t.id === null && t.thread.uri.toString() === cellUri())
      );
      await vscode.commands.executeCommand("agentFeedback.submitComment", {
        thread: draft.thread,
        text: "Compute the peak once, before the loop.",
      } satisfies vscode.CommentReply);
      const saved = await waitFor("the notebook comment in Open", () =>
        sections(api).get("open")!.threads.find((t) => String(t.item.label).startsWith("sample.ipynb cell 1:5"))
      );
      const id = threadId(saved);
      const sel = saved.node.kind === "thread" ? saved.node.detail.item.anchor.selector : null;
      assert.ok(sel?.kind === "notebook_cell", JSON.stringify(sel));
      assert.equal(sel.cell_index, 1);
      assert.equal(sel.cell_id, "load");
      assert.equal(sel.lines.start_line, 5);
      assert.equal(sel.quote.exact, "peak");

      await closeAllEditors();
      await vscode.window.showNotebookDocument(
        await vscode.workspace.openNotebookDocument(fileUri("sample.ipynb"))
      );
      const reopened = vscode.workspace.notebookDocuments.find(
        (nb) => nb.uri.toString() === fileUri("sample.ipynb").toString()
      )!;
      await waitFor("the comment shown in the reopened cell", () =>
        api
          .editorThreads()
          .some((t) => t.id === id && t.thread.uri.toString() === reopened.cellAt(1).document.uri.toString())
      );
      await closeAllEditors();
    },
  },
];

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`check timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<ExtensionTestSurface | undefined>(EXTENSION_ID);
  assert.ok(ext, `extension ${EXTENSION_ID} not loaded`);
  const api = await ext.activate();
  assert.ok(api, "the extension did not return its test surface in test mode");
  recordMessagesToWebviews();

  const results: CheckResult[] = [];
  for (const check of checks) {
    const start = Date.now();
    let outcome: CheckResult["outcome"] = "pass";
    let error: string | undefined;
    webviewTraffic.length = 0;
    try {
      await withTimeout(check.run(api), CHECK_TIMEOUT_MS);
    } catch (err) {
      outcome = check.knownFailure ? "known failure" : "fail";
      error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    }
    const result = { name: check.name, checklist: check.checklist, outcome, error, ms: Date.now() - start };
    results.push(result);
    console.log(`[${outcome}] ${check.name} (${result.ms} ms)${error ? `\n${error}` : ""}`);
  }

  const reportPath = process.env.AGENT_FEEDBACK_VSCODE_TEST_REPORT;
  if (reportPath) {
    fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
  }
  const failed = results.filter((r) => r.outcome === "fail");
  if (failed.length > 0) {
    throw new Error(`${failed.length} check(s) failed: ${failed.map((r) => r.name).join(", ")}`);
  }
}
