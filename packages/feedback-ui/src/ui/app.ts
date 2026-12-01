import type {
  ArtifactTarget,
  DraftAnchorInput,
  FeedbackDetail,
  FeedbackTransport,
  ThreadId,
  ViewerInstance,
  ViewerProps,
  ViewerRegistry,
} from "@agent-feedback/protocol";
import { formatThreadPromptForAgent } from "@agent-feedback/protocol";
import {
  type DocumentServerInfo,
  type DocumentViewerState,
  DocumentViewerStore,
  getTargetPath,
} from "../core/store.js";
import { createIcon } from "../icons.js";
import type { VsCodeWebviewTransport } from "../transports/vscode-webview.js";
import { createDefaultViewerRegistry } from "../viewers/registry.js";
import type { ExtendedViewerCallbacks } from "../viewers/inline-widgets.js";
import { clearChildren, el } from "./dom.js";
import { copyTextToClipboard } from "./popover.js";

export interface MountAppOptions {
  transport: FeedbackTransport;
  registry?: ViewerRegistry;
  serverInfo?: DocumentServerInfo;
  initialTarget?: ArtifactTarget | string | null;
  initialTargetPath?: string | null;
  isDemo?: boolean;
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
          el("h2", {}, "AgentFeedback"),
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
  });

  if (options.isDemo) {
    store.setWsConnected(true);
  }

  // Single merged 32px solid top strip (never stacked to 64px)
  const filePickerSelect = el("select", {
    className: "af-top-file-select af-mono hidden",
    "aria-label": "Select workspace file",
    onChange: (e: Event) => {
      const val = (e.target as HTMLSelectElement).value;
      if (!val) return;
      if (val.startsWith("diff:")) {
        const diffPath = val.slice("diff:".length);
        const diffEntry = store
          .getSnapshot()
          .diffs.find((d) => d.new_path === diffPath);
        if (diffEntry) {
          void store.openDiffEntry(diffEntry);
        }
      } else {
        void store.openPath(val);
      }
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

  async function copyPromptForThread(
    threadId: ThreadId,
    explicitDetail?: FeedbackDetail
  ): Promise<void> {
    if (
      transport.kind === "vscode" &&
      "copyThreadPrompt" in transport &&
      typeof (transport as VsCodeWebviewTransport).copyThreadPrompt === "function"
    ) {
      (transport as VsCodeWebviewTransport).copyThreadPrompt(threadId);
      return;
    }

    const snap = store.getSnapshot();
    const detail =
      explicitDetail ??
      snap.threadsById.get(threadId) ??
      (await transport.getFeedback(threadId).catch(() => null));
    if (!detail || detail.item.incoming) return;
    const promptText = formatThreadPromptForAgent(detail, {
      workspaceName: snap.workspaceName,
      workspaceRoot: snap.workspaceRoot,
    });
    await copyTextToClipboard(promptText);
  }

  const viewerCallbacks: ExtendedViewerCallbacks = {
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
          "Saved & copied — paste into Antigravity or Claude Code"
        );
      }
      return true;
    },
    async onReplyThread(threadId, body) {
      await store.replyThread(threadId, body);
    },
    async onResolveThread(threadId, reply) {
      await store.resolveThread(threadId, reply);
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
      const snap = store.getSnapshot();
      if (
        transport.kind === "vscode" &&
        snap.reviewState !== null &&
        snap.reviewState.total > 0 &&
        "stepThread" in transport &&
        typeof (transport as VsCodeWebviewTransport).stepThread === "function"
      ) {
        (transport as VsCodeWebviewTransport).stepThread(
          direction,
          currentThreadId
        );
        return;
      }
      await store.stepThreadLocal(direction, currentThreadId);
    },
    onShowChange: transport.showChange
      ? (threadId) => transport.showChange!(threadId)
      : undefined,
    getThreadReviewPosition(threadId) {
      return store.getReviewPosition(threadId);
    },
    onNavigateSourceHint(hint) {
      if (
        transport.kind === "vscode" &&
        "openSourceHint" in transport &&
        typeof (transport as VsCodeWebviewTransport).openSourceHint === "function"
      ) {
        (transport as VsCodeWebviewTransport).openSourceHint(hint);
      } else {
        void store.openPath(hint.path, { line: hint.lines.start_line });
      }
    },
    onOpenFilePath(filePath) {
      void store.openPath(filePath);
    },
    resolveBlobUrl(sha256) {
      return transport.blobUrl(sha256);
    },
    readBlobBytes: transport.readBlobBytes
      ? (sha256) => transport.readBlobBytes!(sha256)
      : undefined,
    readArtifactBytes: transport.readArtifactBytes
      ? (target) => transport.readArtifactBytes!(target)
      : undefined,
  };

  function buildViewerProps(state: DocumentViewerState): ViewerProps | null {
    if (!state.target || !state.content) return null;
    const path = getTargetPath(state.target);
    return {
      target: state.target,
      content: state.content,
      threads: store.getVisibleTargetThreads(),
      selectedThreadId: state.selectedThreadId,
      readonly: state.capabilities.isReadOnly,
      viewMode: store.getViewerMode(path),
      callbacks: viewerCallbacks,
    };
  }

  function renderTopStrip(state: DocumentViewerState): void {
    const showFilePicker =
      transport.kind !== "vscode" &&
      !state.hasExplicitInitialTarget &&
      (state.files.length > 0 || state.diffs.length > 0);

    if (showFilePicker) {
      filePickerSelect.classList.remove("hidden");
      clearChildren(filePickerSelect);
      const activeKey =
        state.target?.kind === "git_diff_entry"
          ? `diff:${state.target.new_path}`
          : getTargetPath(state.target) ?? "";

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
      if (state.diffs.length > 0) {
        const group = el("optgroup", { label: "Git Diffs" });
        for (const diff of state.diffs) {
          const val = `diff:${diff.new_path}`;
          group.appendChild(
            el(
              "option",
              {
                value: val,
                selected: activeKey === val,
              },
              `${diff.new_path} (+${diff.additions}/-${diff.deletions})`
            )
          );
        }
        filePickerSelect.appendChild(group);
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

    if (!state.content) {
      if (!mountedInstance) {
        clearChildren(viewerStage);
        viewerStage.appendChild(
          el("div", { className: "af-stage-loading" }, "Loading document...")
        );
      }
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
          createIcon("alertCircle", 26),
          el("h2", {}, "Unsupported artifact"),
          el(
            "p",
            { className: "af-mono" },
            `media_type=${state.target.media_type} · kind=${state.target.kind}`
          )
        )
      );
      renderTopStrip(state);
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
    } else if (effect.kind === "scroll_to_line" && effect.line !== undefined) {
      queueMicrotask(() => {
        mountedInstance?.scrollToLine?.(effect.line!);
      });
    }
  });

  // Fallback custom-event bridges for standalone mounted viewers
  const onSubmitDraft = (e: Event) => {
    const ce = e as CustomEvent<{
      draft: DraftAnchorInput;
      body: string;
      copyPrompt?: boolean;
    }>;
    if (ce.detail) {
      void viewerCallbacks.onSubmitDraft?.(ce.detail.draft, ce.detail.body, {
        copyPrompt: ce.detail.copyPrompt,
      });
    }
  };
  const onCancelDraft = () => {
    store.setDraftAnchor(null);
  };
  const onViewModeChange = (e: Event) => {
    const ce = e as CustomEvent<{ path: string; mode: string }>;
    if (ce.detail?.path && ce.detail?.mode) {
      store.setViewerMode(ce.detail.path, ce.detail.mode);
    }
  };

  viewerStage.addEventListener("af-submit-draft", onSubmitDraft);
  viewerStage.addEventListener("af-cancel-draft", onCancelDraft);
  viewerStage.addEventListener("af-view-mode-change", onViewModeChange);

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === "[" || e.code === "BracketLeft") {
        e.preventDefault();
        const curId = store.getSnapshot().selectedThreadId;
        if (curId) {
          void viewerCallbacks.onStepThread?.("prev", curId);
        } else {
          void store.stepThreadLocal("prev", null);
        }
        return;
      }
      if (e.key === "]" || e.code === "BracketRight") {
        e.preventDefault();
        const curId = store.getSnapshot().selectedThreadId;
        if (curId) {
          void viewerCallbacks.onStepThread?.("next", curId);
        } else {
          void store.stepThreadLocal("next", null);
        }
        return;
      }
    }

    if (e.key === "Escape") {
      if (store.getSnapshot().draftAnchor) {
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

  let unsubVsCodeSelect: (() => void) | null = null;
  let unsubVsCodeReview: (() => void) | null = null;
  if (transport.kind === "vscode") {
    const vsTransport = transport as VsCodeWebviewTransport;
    if (typeof vsTransport.onSelectThreadRequest === "function") {
      unsubVsCodeSelect = vsTransport.onSelectThreadRequest((threadId) => {
        void store.selectThread(threadId, { scroll: true });
      });
    }
    if (typeof vsTransport.onReviewState === "function") {
      unsubVsCodeReview = vsTransport.onReviewState((reviewState) => {
        store.setReviewState(reviewState);
      });
    }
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
      unsubVsCodeSelect?.();
      unsubVsCodeReview?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      viewerStage.removeEventListener("af-submit-draft", onSubmitDraft);
      viewerStage.removeEventListener("af-cancel-draft", onCancelDraft);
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
