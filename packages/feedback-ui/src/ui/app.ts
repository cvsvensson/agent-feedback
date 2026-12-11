import type {
  ArtifactTarget,
  FeedbackDetail,
  FeedbackTransport,
  ThreadId,
  ViewerCallbacks,
  ViewerInstance,
  ViewerProps,
  ViewerRegistry,
} from "@agent-feedback/protocol";
import {
  formatMultiWorkspaceOpenPromptForAgent,
  formatThreadPromptForAgent,
} from "@agent-feedback/protocol";
import {
  type DocumentServerInfo,
  type DocumentViewerState,
  DocumentViewerStore,
  getTargetPath,
} from "../core/store.js";
import { createIcon } from "../icons.js";

import { createDefaultViewerRegistry } from "../viewers/registry.js";
import { clearChildren, el } from "./dom.js";
import { copyTextToClipboard } from "./popover.js";

export interface MountAppOptions {
  transport: FeedbackTransport;
  registry?: ViewerRegistry;
  serverInfo?: DocumentServerInfo;
  initialTarget?: ArtifactTarget | string | null;
  initialTargetPath?: string | null;
  startupError?: string | null;
}

export interface MountedDocumentViewer {
  store: DocumentViewerStore;
  destroy(): void;
}

export function mountApp(
  container: HTMLElement,
  options?: MountAppOptions
): MountedDocumentViewer | void {
  if (!options?.transport) {
    container.appendChild(
      el(
        "div",
        { className: "af-doc-shell" },
        el(
          "div",
          { className: "af-stage-empty" },
          el("h2", {}, "Agent Feedback"),
          el("p", {}, "Waiting for transport...")
        )
      )
    );
    return;
  }

  const transport = options.transport;
  const registry = options.registry ?? createDefaultViewerRegistry();
  const store = new DocumentViewerStore(transport, {
    workspaceName: options.serverInfo?.workspace_name,
    canShow: (target) => registry.resolve(target) !== undefined,
  });

  // Single merged 32px solid top strip (never stacked to 64px)
  const filePickerSelect = el("select", {
    className: "af-top-file-select af-mono hidden",
    "aria-label": "Select workspace file",
    onChange: (e: Event) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val) void store.openPath(val);
    },
  }) as HTMLSelectElement;

  const viewerLeftHost = el("div", { className: "af-top-strip-viewer" });

  const openCountBtn = el("button", {
    type: "button",
    className: "af-strip-open-btn hidden",
    title: "Jump to next open comment",
    onClick: () => {
      void store.cycleOpenThread();
    },
  }) as HTMLButtonElement;

  const copyFileBtn = el(
    "button",
    {
      type: "button",
      className: "af-strip-copy-btn hidden",
      title: "Copy open comments in this file for your agent",
      onClick: () => {
        void copyFileOpenPrompts();
      },
    },
    createIcon("copy", 12),
    el("span", {}, "Copy file")
  ) as HTMLButtonElement;

  const reviewCountBtn = el("button", {
    type: "button",
    className: "af-strip-open-btn af-strip-review-btn hidden",
    title: "Jump to next comment to review",
    onClick: () => {
      void store.cycleReviewThread();
    },
  }) as HTMLButtonElement;

  const incomingCountBtn = el("button", {
    type: "button",
    className: "af-strip-open-btn af-strip-incoming-btn hidden",
    title: "Show the next annotation found in this PDF",
    onClick: () => {
      void store.cycleIncomingThread();
    },
  }) as HTMLButtonElement;

  const resolvedToggleBtn = el("button", {
    type: "button",
    className: "af-strip-resolved-btn hidden",
    title: "Toggle resolved comments",
    "aria-pressed": "false",
    onClick: () => {
      store.toggleShowResolved();
    },
  }) as HTMLButtonElement;

  const topStrip = el(
    "header",
    {
      className: "af-top-strip",
      role: "region",
      "aria-label": "Document controls",
    },
    el("div", { className: "af-top-strip-left" }, filePickerSelect, viewerLeftHost),
    el(
      "div",
      { className: "af-top-strip-right" },
      copyFileBtn,
      openCountBtn,
      reviewCountBtn,
      incomingCountBtn,
      resolvedToggleBtn
    )
  );

  const errorBanner = el("div", {
    className: "af-error-banner hidden",
    role: "alert",
  });
  const viewerStage = el("div", { className: "af-viewer-stage" });
  const statusToast = el("div", {
    className: "af-status-toast hidden",
    role: "status",
    "aria-live": "polite",
  });

  const shell = el(
    "div",
    { className: "af-doc-shell" },
    topStrip,
    errorBanner,
    viewerStage,
    statusToast
  );

  clearChildren(container);
  container.appendChild(shell);

  let mountedInstance: ViewerInstance | null = null;
  let mountedDescriptorId: string | null = null;
  let viewerMountSeq = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  function showStatusToast(message: string): void {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    statusToast.textContent = message;
    statusToast.classList.remove("hidden");
    toastTimer = setTimeout(() => {
      toastTimer = null;
      statusToast.classList.add("hidden");
    }, 1500);
  }

  async function copyFileOpenPrompts(): Promise<void> {
    const snap = store.getSnapshot();
    if (!snap.target) return;
    if (transport.copyFilePrompt) {
      transport.copyFilePrompt(snap.target);
      showStatusToast("Copied file comments \u2713");
      return;
    }

    const details = store
      .getAllTargetThreads()
      .filter((d) => d.item.status === "open" && !d.item.incoming);
    if (details.length === 0) return;
    const promptText = formatMultiWorkspaceOpenPromptForAgent([
      {
        workspaceName: snap.workspaceName,
        workspaceRoot: snap.workspaceRoot,
        details,
      },
    ]);
    await copyTextToClipboard(promptText);
    showStatusToast("Copied file comments \u2713");
  }

  async function copyPromptForThread(
    threadId: ThreadId,
    explicitDetail?: FeedbackDetail
  ): Promise<void> {
    if (transport.copyThreadPrompt) {
      transport.copyThreadPrompt(threadId);
      return;
    }

    const snap = store.getSnapshot();
    const detail =
      explicitDetail ??
      snap.threadsById.get(threadId) ??
      (await transport.getFeedback(threadId).catch(() => null));
    if (!detail || detail.item.incoming || detail.item.status !== "open") return;
    const promptText = formatThreadPromptForAgent(detail, {
      workspaceName: snap.workspaceName,
      workspaceRoot: snap.workspaceRoot,
    });
    await copyTextToClipboard(promptText);
  }

  const viewerCallbacks: ViewerCallbacks = {
    headerControlsHost: viewerLeftHost,
    onSelectThread(threadId: ThreadId | null) {
      void store.selectThread(threadId, { scroll: false });
    },
    onStartDraftAnchor(draft) {
      store.setDraftAnchor(draft);
    },
    onCancelDraft() {
      store.setDraftAnchor(null);
    },
    async onSubmitDraft(draft, body, submitOpts) {
      const detail = await store.createThread(draft, body);
      if (!detail) return false;
      if (submitOpts?.copyPrompt) {
        await copyPromptForThread(detail.item.id, detail);
        showStatusToast(
          "Saved & copied — paste into your agent"
        );
      }
      return true;
    },
    async onReplyThread(threadId, body) {
      await store.replyThread(threadId, body);
    },
    async onResolveThread(threadId, reply) {
      const accepting = store
        .getAllTargetThreads()
        .some((d) => d.item.id === threadId && d.item.awaiting_review);
      await store.resolveThread(threadId, reply);
      if (accepting) await store.cycleReviewThread();
    },
    async onReopenThread(threadId, reply) {
      await store.reopenThread(threadId, reply);
    },
    async onDeleteThread(threadId) {
      await store.deleteThread(threadId);
    },
    async onAdoptThread(threadId) {
      await store.adoptThread(threadId);
    },
    async onDismissThread(threadId) {
      await store.dismissThread(threadId);
    },
    async onCopyThreadPrompt(threadId) {
      await copyPromptForThread(threadId);
      showStatusToast("Copied \u2713");
    },
    async onStepThread(direction, currentThreadId) {
      await store.stepThread(direction, currentThreadId);
    },
    onShowChange: transport.showChange
      ? (threadId) => transport.showChange!(threadId)
      : undefined,
    getThreadReviewPosition(threadId) {
      return store.getReviewPosition(threadId);
    },
    threadNumber(threadId) {
      return store.getThreadNumber(threadId);
    },
    onNavigateSourceHint: transport.openSourceHint
      ? (hint) => transport.openSourceHint!(hint)
      : undefined,
    resolveBlobUrl(sha256) {
      return transport.blobUrl(sha256);
    },
    readBlobBytes: transport.readBlobBytes
      ? (sha256) => transport.readBlobBytes!(sha256)
      : undefined,
    readArtifactBytes: (target) => transport.readArtifactBytes(target),
  };

  function buildViewerProps(state: DocumentViewerState): ViewerProps | null {
    if (!state.target || !state.content) return null;
    const path = getTargetPath(state.target);
    return {
      target: state.target,
      content: state.content,
      threads: store.getVisibleTargetThreads(),
      selectedThreadId: state.selectedThreadId,
      viewMode: store.getViewerMode(path),
      callbacks: viewerCallbacks,
    };
  }

  function renderTopStrip(state: DocumentViewerState): void {
    const showFilePicker =
      !state.hasExplicitInitialTarget && state.files.length > 0;

    if (showFilePicker) {
      filePickerSelect.classList.remove("hidden");
      clearChildren(filePickerSelect);
      const activeKey = getTargetPath(state.target) ?? "";

      for (const file of state.files) {
        const badge = file.open_count > 0 ? ` (${file.open_count})` : "";
        filePickerSelect.appendChild(
          el(
            "option",
            {
              value: file.path,
              selected: activeKey === file.path,
            },
            `${file.path}${badge}`
          )
        );
      }
      filePickerSelect.value = activeKey;
    } else {
      filePickerSelect.classList.add("hidden");
    }

    const counts = store.getDocumentCounts();
    const incoming = counts.incoming ?? 0;
    const accepted = counts.resolved - counts.awaiting_review;
    setCountButton(incomingCountBtn, incoming, `${incoming} incoming`);
    setCountButton(openCountBtn, counts.open, `${counts.open} open`);
    copyFileBtn.classList.toggle("hidden", counts.open === 0);
    setCountButton(
      reviewCountBtn,
      counts.awaiting_review,
      `${counts.awaiting_review} to review`
    );

    if (accepted > 0) {
      resolvedToggleBtn.textContent = `Resolved (${accepted})`;
      resolvedToggleBtn.setAttribute("aria-pressed", String(state.showResolved));
      resolvedToggleBtn.classList.toggle("is-active", state.showResolved);
      resolvedToggleBtn.classList.remove("hidden");
    } else {
      resolvedToggleBtn.textContent = "";
      resolvedToggleBtn.classList.add("hidden");
    }

    const hasViewerControls = viewerLeftHost.childNodes.length > 0;
    const anyStripItem =
      showFilePicker || hasViewerControls || counts.total + incoming > 0;
    topStrip.classList.toggle("hidden", !anyStripItem);
  }

  function setCountButton(btn: HTMLElement, count: number, label: string): void {
    btn.textContent = count > 0 ? label : "";
    btn.classList.toggle("hidden", count === 0);
  }

  async function syncViewerStage(state: DocumentViewerState): Promise<void> {
    if (!state.target) {
      if (mountedInstance) {
        mountedInstance.destroy();
        mountedInstance = null;
        mountedDescriptorId = null;
      }
      clearChildren(viewerLeftHost);
      clearChildren(viewerStage);
      viewerStage.appendChild(
        el(
          "div",
          { className: "af-stage-empty" },
          createIcon("messageSquare", 26),
          el("h2", {}, "No document open"),
          el(
            "p",
            {},
            state.files.length > 0
              ? "Pick a file from the top selector to inspect and comment."
              : "No reviewable files found in this workspace."
          )
        )
      );
      renderTopStrip(state);
      return;
    }

    const descriptor = registry.resolve(state.target);
    if (!descriptor) {
      if (mountedInstance) {
        mountedInstance.destroy();
        mountedInstance = null;
        mountedDescriptorId = null;
      }
      clearChildren(viewerLeftHost);
      clearChildren(viewerStage);
      viewerStage.appendChild(
        el(
          "div",
          { className: "af-stage-empty" },
          el(
            "p",
            {},
            "Agent Feedback shows PDFs, images and Markdown here; comment on this file in your editor."
          )
        )
      );
      renderTopStrip(state);
      return;
    }

    if (!state.content) {
      if (!mountedInstance) {
        clearChildren(viewerStage);
        viewerStage.appendChild(
          el("div", { className: "af-stage-loading" }, "Loading document...")
        );
      }
      return;
    }

    const props = buildViewerProps(state);
    if (!props) return;

    if (mountedInstance && mountedDescriptorId === descriptor.id) {
      mountedInstance.update(props);
      renderTopStrip(state);
      return;
    }

    const seq = ++viewerMountSeq;
    const factory = await descriptor.load();
    if (seq !== viewerMountSeq) return;

    const latestState = store.getSnapshot();
    const latestProps = buildViewerProps(latestState);
    if (!latestProps) return;

    if (mountedInstance) {
      mountedInstance.destroy();
      mountedInstance = null;
    }

    clearChildren(viewerLeftHost);
    clearChildren(viewerStage);
    mountedDescriptorId = descriptor.id;
    mountedInstance = factory.mount(viewerStage, latestProps);
    renderTopStrip(latestState);
    if (latestProps.selectedThreadId) {
      const targetThreadId = latestProps.selectedThreadId;
      queueMicrotask(() => {
        mountedInstance?.scrollToThread?.(targetThreadId);
      });
    }
  }

  function renderErrorBanner(state: DocumentViewerState): void {
    const errText = options?.startupError ?? state.error;
    clearChildren(errorBanner);
    if (!errText) {
      errorBanner.classList.add("hidden");
      return;
    }
    errorBanner.classList.remove("hidden");
    errorBanner.appendChild(createIcon("alertCircle", 14));
    errorBanner.appendChild(el("span", { className: "af-error-text" }, errText));
    errorBanner.appendChild(
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          onClick: () => store.clearError(),
        },
        createIcon("x", 13)
      )
    );
  }

  function renderAll(state: DocumentViewerState): void {
    renderTopStrip(state);
    renderErrorBanner(state);
    void syncViewerStage(state);
  }

  const unsubscribeState = store.subscribe((state) => {
    renderAll(state);
  });

  const unsubscribeEffects = store.subscribeEffects((effect) => {
    if (effect.kind === "scroll_to_thread" && effect.threadId) {
      queueMicrotask(() => {
        mountedInstance?.scrollToThread?.(effect.threadId!);
      });
    }
  });

  const onViewModeChange = (e: Event) => {
    const ce = e as CustomEvent<{ path: string; mode: string }>;
    if (ce.detail?.path && ce.detail?.mode) {
      store.setViewerMode(ce.detail.path, ce.detail.mode);
    }
  };

  viewerStage.addEventListener("af-view-mode-change", onViewModeChange);

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const direction =
        e.key === "[" || e.code === "BracketLeft"
          ? "prev"
          : e.key === "]" || e.code === "BracketRight"
            ? "next"
            : null;
      if (direction) {
        e.preventDefault();
        void store.stepThread(direction, store.getSnapshot().selectedThreadId);
        return;
      }
    }

    if (e.key === "Escape") {
      if (store.getSnapshot().draftAnchor) {
        const composer = viewerStage.querySelector(".af-inline-textarea") as HTMLTextAreaElement | null;
        if (composer?.value.trim()) return;
        store.setDraftAnchor(null);
        viewerStage
          .querySelector(".af-viewer-shell")
          ?.dispatchEvent(new CustomEvent("af-clear-inline-draft"));
      } else if (store.getSnapshot().selectedThreadId) {
        void store.selectThread(null);
      }
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", onWindowKeyDown);
  }


  renderAll(store.getSnapshot());
  void store.boot({
    initialTarget: options.initialTarget ?? options.initialTargetPath,
    serverInfo: options.serverInfo,
  });

  return {
    store,
    destroy(): void {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      unsubscribeState();
      unsubscribeEffects();

      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      viewerStage.removeEventListener("af-view-mode-change", onViewModeChange);
      if (mountedInstance) {
        mountedInstance.destroy();
        mountedInstance = null;
      }
      store.dispose();
      clearChildren(container);
    },
  };
}
