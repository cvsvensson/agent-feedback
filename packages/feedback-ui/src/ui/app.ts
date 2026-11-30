import type {
  DraftAnchorInput,
  FeedbackTransport,
  Severity,
  ThreadId,
  ViewerInstance,
  ViewerProps,
  ViewerRegistry,
} from "@agent-feedback/protocol";
import {
  getTargetPath,
  type StatusFilter,
  type StudioServerInfo,
  type StudioState,
  StudioStore,
  type ThemePreference,
} from "../core/store.js";
import { createIcon } from "../icons.js";
import { createDefaultViewerRegistry } from "../viewers/registry.js";
import type { ExtendedViewerCallbacks } from "../viewers/inline-widgets.js";
import { clearChildren, el } from "./dom.js";
import { driftLabel, driftSlug } from "./format.js";
import { createInspectorView } from "./inspector.js";
import { createSidebarView } from "./sidebar.js";

export interface MountAppOptions {
  transport: FeedbackTransport;
  registry?: ViewerRegistry;
  serverInfo?: StudioServerInfo;
  initialTargetPath?: string | null;
  isDemo?: boolean;
  startupError?: string | null;
}

export interface MountedStudio {
  store: StudioStore;
  destroy(): void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function applyThemeAttribute(theme: ThemePreference): void {
  if (typeof document === "undefined") return;
  if (theme === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }
}

export function mountApp(
  container: HTMLElement,
  options?: MountAppOptions
): MountedStudio | void {
  if (!options?.transport) {
    container.appendChild(
      el(
        "div",
        { className: "af-studio-shell" },
        el("header", { className: "af-header" }, el("h1", {}, "AgentFeedback Studio")),
        el("main", { className: "af-main" }, el("p", {}, "Waiting for transport..."))
      )
    );
    return;
  }

  const transport = options.transport;
  const registry = options.registry ?? createDefaultViewerRegistry();
  const store = new StudioStore(transport, {
    workspaceName: options.serverInfo?.workspace_name,
  });

  if (options.isDemo) {
    store.setWsConnected(true);
  }

  applyThemeAttribute(store.getSnapshot().theme);

  const sidebar = createSidebarView(store);
  const inspector = createInspectorView(store);

  // Topbar elements
  const workspaceBadge = el("span", { className: "af-workspace-name" }, "Workspace");
  const liveBadge = el("span", { className: "af-live-pill" });
  const breadcrumbEl = el("span", { className: "af-breadcrumb af-mono" });
  const driftBadge = el("span", { className: "af-drift-pill hidden" });

  const filterBar = el("div", {
    className: "af-filter-tabs",
    role: "tablist",
    "aria-label": "Feedback status filters",
  });

  const bulkResolveBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-approve af-btn-sm af-bulk-resolve-btn",
      onClick: () => {
        void store.bulkResolveAddressed("fixed");
      },
    },
    createIcon("checkDouble", 14),
    "Resolve All Addressed"
  ) as HTMLButtonElement;

  let editingAuthor = false;
  const authorHost = el("div", { className: "af-author-control" });
  const themeBtn = el("button", {
    type: "button",
    className: "af-btn af-btn-ghost af-btn-sm af-theme-btn",
    title: "Switch color theme (System / Dark / Light)",
    onClick: () => {
      const next = store.cycleTheme();
      applyThemeAttribute(next);
    },
  }) as HTMLButtonElement;

  const topbar = el(
    "header",
    { className: "af-topbar" },
    el(
      "div",
      { className: "af-topbar-left" },
      el(
        "div",
        { className: "af-brand" },
        createIcon("messageSquare", 16, "af-brand-icon"),
        workspaceBadge,
        liveBadge
      ),
      el("span", { className: "af-topbar-sep" }, "/"),
      breadcrumbEl,
      driftBadge
    ),
    el("div", { className: "af-topbar-center" }, filterBar, bulkResolveBtn),
    el(
      "div",
      { className: "af-topbar-right" },
      el(
        "span",
        {
          className: "af-shortcut-hint",
          title: "j/k: navigate threads, a: approve addressed, r: reply",
        },
        el("kbd", {}, "j/k"),
        " nav · ",
        el("kbd", {}, "a"),
        " approve · ",
        el("kbd", {}, "r"),
        " reply"
      ),
      authorHost,
      themeBtn
    )
  );

  const errorBanner = el("div", { className: "af-error-banner hidden", role: "alert" });
  const viewerStage = el("div", { className: "af-viewer-stage" });

  const centerPane = el(
    "main",
    { className: "af-stage" },
    errorBanner,
    viewerStage
  );

  const shell = el(
    "div",
    { className: "af-studio-shell" },
    topbar,
    el("div", { className: "af-workspace" }, sidebar.element, centerPane, inspector.element)
  );

  clearChildren(container);
  container.appendChild(shell);

  // Polymorphic viewer mount state
  let mountedInstance: ViewerInstance | null = null;
  let mountedDescriptorId: string | null = null;
  let viewerMountSeq = 0;

  const viewerCallbacks: ExtendedViewerCallbacks = {
    onSelectThread(threadId: ThreadId | null) {
      void store.selectThread(threadId, { openFile: false, scroll: false });
    },
    onStartDraftAnchor(draft) {
      store.setDraftAnchor(draft);
    },
    async onReplyThread(threadId, body) {
      await store.replyThread(threadId, body);
    },
    async onResolveThread(threadId) {
      const detail = store.getSnapshot().detailsById.get(threadId);
      if (detail?.item.status === "addressed") {
        await store.approveAndAdvance(threadId);
      } else {
        await store.resolveThread(threadId, "fixed");
      }
    },
    async onReopenThread(threadId, reason) {
      await store.reopenThread(threadId, reason);
    },
    async onSubmitDraft(draft, body, severity) {
      await store.createThread(draft, body, severity);
    },
    onOpenFilePath(filePath) {
      void store.openPath(filePath);
    },
    onNavigateSourceHint(hint) {
      void store.openPath(hint.path, { line: hint.lines.start_line });
    },
    resolveBlobUrl(sha256) {
      return transport.blobUrl(sha256);
    },
  };

  function buildViewerProps(state: StudioState): ViewerProps | null {
    if (!state.selectedTarget || !state.activeContent) return null;
    const path = getTargetPath(state.selectedTarget);
    return {
      target: state.selectedTarget,
      content: state.activeContent,
      threads: store.getActiveTargetThreads(),
      selectedThreadId: state.selectedThreadId,
      readonly: state.capabilities.isReadOnly,
      viewMode: store.getViewerMode(path),
      callbacks: viewerCallbacks,
    };
  }

  async function syncViewerStage(state: StudioState): Promise<void> {
    if (!state.selectedTarget) {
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
          createIcon("fileCode", 28, "af-stage-empty-icon"),
          el("h2", {}, "Select a file or thread to begin reviewing"),
          el(
            "p",
            {},
            state.files.length > 0
              ? "Choose any file from the left tree or press j to step through feedback threads."
              : "No workspace files were found in this directory."
          )
        )
      );
      return;
    }

    if (!state.activeContent) {
      if (!mountedInstance) {
        clearChildren(viewerStage);
        viewerStage.appendChild(
          el("div", { className: "af-stage-loading" }, "Loading artifact...")
        );
      }
      return;
    }

    const descriptor = registry.resolve(state.selectedTarget);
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
          el("h2", {}, "No viewer registered for this artifact"),
          el(
            "p",
            { className: "af-mono" },
            `media_type=${state.selectedTarget.media_type} · kind=${state.selectedTarget.kind}`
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
  }

  function renderAuthorControl(state: StudioState): void {
    clearChildren(authorHost);
    if (editingAuthor) {
      const input = el("input", {
        type: "text",
        className: "af-input af-author-input",
        value: state.currentAuthor.name,
        "aria-label": "Reviewer name",
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key === "Enter") {
            editingAuthor = false;
            store.setAuthorName((e.target as HTMLInputElement).value);
          } else if (e.key === "Escape") {
            editingAuthor = false;
            renderAuthorControl(store.getSnapshot());
          }
        },
        onBlur: (e: FocusEvent) => {
          editingAuthor = false;
          store.setAuthorName((e.target as HTMLInputElement).value);
        },
      }) as HTMLInputElement;
      input.value = state.currentAuthor.name;
      authorHost.appendChild(input);
      queueMicrotask(() => {
        input.focus();
        input.select();
      });
    } else {
      authorHost.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-ghost af-btn-sm af-author-btn",
            title: "Click to change your reviewer name",
            onClick: () => {
              editingAuthor = true;
              renderAuthorControl(store.getSnapshot());
            },
          },
          createIcon("user", 13),
          el("span", {}, state.currentAuthor.name)
        )
      );
    }
  }

  function renderTopbar(state: StudioState): void {
    workspaceBadge.textContent = state.workspaceName;

    clearChildren(liveBadge);
    if (options?.isDemo) {
      liveBadge.className = "af-live-pill af-live-demo";
      liveBadge.appendChild(el("span", { className: "af-live-dot" }));
      liveBadge.appendChild(document.createTextNode("Demo"));
    } else if (state.wsConnected) {
      liveBadge.className = "af-live-pill af-live-on";
      liveBadge.appendChild(el("span", { className: "af-live-dot" }));
      liveBadge.appendChild(document.createTextNode("Live"));
    } else {
      liveBadge.className = "af-live-pill af-live-off";
      liveBadge.appendChild(el("span", { className: "af-live-dot" }));
      liveBadge.appendChild(document.createTextNode("Syncing"));
    }

    const activePath = getTargetPath(state.selectedTarget);
    breadcrumbEl.textContent = activePath ?? "No file open";

    const selectedDetail = store.getSelectedThreadDetail();
    const activeDrift =
      selectedDetail &&
      getTargetPath(selectedDetail.item.anchor.target) === activePath
        ? selectedDetail.resolution?.status
        : null;
    if (activeDrift) {
      driftBadge.textContent = driftLabel(activeDrift) ?? "";
      driftBadge.className = `af-drift-pill af-drift-${driftSlug(activeDrift)}`;
    } else {
      driftBadge.className = "af-drift-pill hidden";
      driftBadge.textContent = "";
    }

    const tabs: Array<{
      id: StatusFilter;
      label: string;
      count: number;
      highlight?: boolean;
    }> = [
      { id: "all", label: "All", count: state.counts.total },
      { id: "open", label: "Open", count: state.counts.open },
      {
        id: "needs_clarification",
        label: "Needs Clarification",
        count: state.counts.needs_clarification,
      },
      {
        id: "addressed",
        label: "Addressed",
        count: state.counts.addressed,
        highlight: state.counts.addressed > 0,
      },
      { id: "resolved", label: "Resolved", count: state.counts.resolved },
    ];

    clearChildren(filterBar);
    for (const tab of tabs) {
      const active = state.statusFilter === tab.id;
      filterBar.appendChild(
        el(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": active ? "true" : "false",
            className: `af-filter-tab ${active ? "is-active" : ""} ${tab.highlight ? "is-callout" : ""}`,
            onClick: () => {
              void store.setStatusFilter(tab.id);
            },
          },
          el("span", {}, tab.label),
          el("span", { className: "af-tab-count" }, tab.count)
        )
      );
    }

    bulkResolveBtn.disabled =
      state.counts.addressed === 0 || state.capabilities.isReadOnly;
    bulkResolveBtn.textContent =
      state.counts.addressed > 0
        ? `Resolve All Addressed (${state.counts.addressed})`
        : "Resolve All Addressed";

    if (!editingAuthor) {
      renderAuthorControl(state);
    }

    clearChildren(themeBtn);
    const themeIcon =
      state.theme === "dark"
        ? "moon"
        : state.theme === "light"
          ? "sun"
          : "monitor";
    themeBtn.appendChild(createIcon(themeIcon, 14));
    themeBtn.appendChild(
      document.createTextNode(
        state.theme === "system"
          ? "Auto"
          : state.theme === "dark"
            ? "Dark"
            : "Light"
      )
    );
  }

  function renderErrorBanner(state: StudioState): void {
    const errText = options?.startupError ?? state.error;
    clearChildren(errorBanner);
    if (!errText) {
      errorBanner.classList.add("hidden");
      return;
    }
    errorBanner.classList.remove("hidden");
    errorBanner.appendChild(createIcon("alertCircle", 15));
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

  function renderAll(state: StudioState): void {
    applyThemeAttribute(state.theme);
    renderTopbar(state);
    renderErrorBanner(state);
    sidebar.update(state);
    inspector.update(state);
    void syncViewerStage(state);
  }

  const unsubscribeState = store.subscribe((state) => {
    renderAll(state);
  });

  const unsubscribeEffects = store.subscribeEffects((effect) => {
    if (effect.kind === "focus_reply") {
      inspector.focusReply();
    } else if (effect.kind === "scroll_to_thread" && effect.threadId) {
      // Allow viewer mount/update to complete before scrolling
      queueMicrotask(() => {
        mountedInstance?.scrollToThread?.(effect.threadId!);
      });
    } else if (effect.kind === "scroll_to_line" && effect.line !== undefined) {
      queueMicrotask(() => {
        mountedInstance?.scrollToLine?.(effect.line!);
      });
    }
  });

  // Bubbled custom events from polymorphic viewers
  const onSubmitDraft = (e: Event) => {
    const ce = e as CustomEvent<{
      draft: DraftAnchorInput;
      body: string;
      severity: Severity | null;
    }>;
    if (ce.detail) {
      void store.createThread(ce.detail.draft, ce.detail.body, ce.detail.severity);
    }
  };
  const onCancelDraft = () => {
    store.setDraftAnchor(null);
  };
  const onOpenFile = (e: Event) => {
    const ce = e as CustomEvent<{ path: string }>;
    if (ce.detail?.path) {
      void store.openPath(ce.detail.path);
    }
  };
  const onViewModeChange = (e: Event) => {
    const ce = e as CustomEvent<{ path: string; mode: string }>;
    if (ce.detail?.path && ce.detail?.mode) {
      store.setViewerMode(ce.detail.path, ce.detail.mode);
    }
  };

  viewerStage.addEventListener("af-submit-draft", onSubmitDraft);
  viewerStage.addEventListener("af-cancel-draft", onCancelDraft);
  viewerStage.addEventListener("af-open-file", onOpenFile);
  viewerStage.addEventListener("af-view-mode-change", onViewModeChange);

  const onWindowKeyDown = (e: KeyboardEvent) => {
    const result = store.handleKeyShortcut(
      e.key,
      {
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      },
      isEditableElement(e.target)
    );
    if (result.handled) {
      e.preventDefault();
      if (result.action === "close_draft") {
        viewerStage
          .querySelector(".af-viewer-shell")
          ?.dispatchEvent(new CustomEvent("af-clear-inline-draft"));
      }
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", onWindowKeyDown);
  }

  // Initial render + boot
  renderAll(store.getSnapshot());
  void store.boot({
    initialTargetPath: options?.initialTargetPath,
    serverInfo: options?.serverInfo,
  });

  return {
    store,
    destroy(): void {
      unsubscribeState();
      unsubscribeEffects();
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      viewerStage.removeEventListener("af-submit-draft", onSubmitDraft);
      viewerStage.removeEventListener("af-cancel-draft", onCancelDraft);
      viewerStage.removeEventListener("af-open-file", onOpenFile);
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
