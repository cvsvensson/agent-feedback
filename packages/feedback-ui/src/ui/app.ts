import type {
  ArtifactTarget,
  DraftAnchorInput,
  FeedbackTransport,
  ThreadId,
  ViewerInstance,
  ViewerProps,
  ViewerRegistry,
} from "@agent-feedback/protocol";
import {
  type DocumentServerInfo,
  type DocumentViewerState,
  DocumentViewerStore,
  getTargetKey,
  getTargetPath,
} from "../core/store.js";
import { createIcon } from "../icons.js";
import type { VsCodeWebviewTransport } from "../transports/vscode-webview.js";
import { createDefaultViewerRegistry } from "../viewers/registry.js";
import type { ExtendedViewerCallbacks } from "../viewers/inline-widgets.js";
import { clearChildren, el } from "./dom.js";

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

  // Top-right minimal floating pill ONLY
  const filePickerSelect = el("select", {
    className: "af-pill-file-select af-mono hidden",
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

  const openCountBtn = el("button", {
    type: "button",
    className: "af-pill-open-btn",
    title: "Jump to next open comment",
    onClick: () => {
      void store.cycleOpenThread();
    },
  }) as HTMLButtonElement;

  const resolvedCheckbox = el("input", {
    type: "checkbox",
    className: "af-pill-checkbox",
    onChange: (e: Event) => {
      store.setShowResolved((e.target as HTMLInputElement).checked);
    },
  }) as HTMLInputElement;

  const resolvedTextEl = el("span", { className: "af-pill-resolved-text" });
  const resolvedLabel = el(
    "label",
    { className: "af-pill-resolved-toggle" },
    resolvedCheckbox,
    resolvedTextEl
  );

  const floatingPill = el(
    "div",
    {
      className: "af-floating-pill",
      role: "region",
      "aria-label": "Document feedback controls",
    },
    filePickerSelect,
    openCountBtn,
    resolvedLabel
  );

  const errorBanner = el("div", {
    className: "af-error-banner hidden",
    role: "alert",
  });
  const viewerStage = el("div", { className: "af-viewer-stage" });

  const shell = el(
    "div",
    { className: "af-doc-shell" },
    errorBanner,
    floatingPill,
    viewerStage
  );

  clearChildren(container);
  container.appendChild(shell);

  let mountedInstance: ViewerInstance | null = null;
  let mountedDescriptorId: string | null = null;
  let viewerMountSeq = 0;

  const viewerCallbacks: ExtendedViewerCallbacks = {
    onSelectThread(threadId: ThreadId | null) {
      void store.selectThread(threadId, { scroll: false });
    },
    onStartDraftAnchor(draft) {
      store.setDraftAnchor(draft);
    },
    onCancelDraft() {
      store.setDraftAnchor(null);
    },
    async onSubmitDraft(draft, body) {
      await store.createThread(draft, body);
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

  async function syncViewerStage(state: DocumentViewerState): Promise<void> {
    if (!state.target) {
      if (mountedInstance) {
        mountedInstance.destroy();
        mountedInstance = null;
        mountedDescriptorId = null;
      }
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
              ? "Pick a file from the top-right selector to inspect and comment."
              : "No reviewable files found in this workspace."
          )
        )
      );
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
      return;
    }

    const props = buildViewerProps(state);
    if (!props) return;

    if (mountedInstance && mountedDescriptorId === descriptor.id) {
      mountedInstance.update(props);
      return;
    }

    const seq = ++viewerMountSeq;
    const factory = await descriptor.load();
    if (seq !== viewerMountSeq) return;

    const latestProps = buildViewerProps(store.getSnapshot());
    if (!latestProps) return;

    if (mountedInstance) {
      mountedInstance.destroy();
      mountedInstance = null;
    }

    clearChildren(viewerStage);
    mountedDescriptorId = descriptor.id;
    mountedInstance = factory.mount(viewerStage, latestProps);
    if (latestProps.selectedThreadId) {
      const targetThreadId = latestProps.selectedThreadId;
      queueMicrotask(() => {
        mountedInstance?.scrollToThread?.(targetThreadId);
      });
    }
  }

  function renderFloatingPill(state: DocumentViewerState): void {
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
    openCountBtn.textContent = `${counts.open} open`;
    openCountBtn.disabled = counts.open === 0;
    openCountBtn.classList.toggle("is-nonzero", counts.open > 0);

    resolvedCheckbox.checked = state.showResolved;
    resolvedTextEl.textContent = `Show resolved (${counts.resolved})`;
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

  let lastTargetKey: string | null = null;
  function renderAll(state: DocumentViewerState): void {
    renderFloatingPill(state);
    renderErrorBanner(state);
    lastTargetKey = getTargetKey(state.target);
    void syncViewerStage(state);
  }

  const unsubscribeState = store.subscribe((state) => {
    void lastTargetKey;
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
    const ce = e as CustomEvent<{ draft: DraftAnchorInput; body: string }>;
    if (ce.detail) {
      void store.createThread(ce.detail.draft, ce.detail.body);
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
  if (
    transport.kind === "vscode" &&
    "onSelectThreadRequest" in transport &&
    typeof (transport as VsCodeWebviewTransport).onSelectThreadRequest ===
      "function"
  ) {
    unsubVsCodeSelect = (
      transport as VsCodeWebviewTransport
    ).onSelectThreadRequest((threadId) => {
      void store.selectThread(threadId, { scroll: true });
    });
  }

  renderAll(store.getSnapshot());
  void store.boot({
    initialTarget: options.initialTarget ?? options.initialTargetPath,
    serverInfo: options.serverInfo,
  });

  return {
    store,
    destroy(): void {
      unsubscribeState();
      unsubscribeEffects();
      unsubVsCodeSelect?.();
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
