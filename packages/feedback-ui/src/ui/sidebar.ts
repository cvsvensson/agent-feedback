import type {
  WorkspaceFileEntry,
} from "@agent-feedback/protocol";
import { getTargetPath, type StudioState, type StudioStore } from "../core/store.js";
import { createIcon } from "../icons.js";
import { clearChildren, el } from "./dom.js";
import {
  formatRelativeTime,
  renderSeverityBadge,
  renderStatusPill,
} from "./format.js";

interface TreeFolder {
  name: string;
  path: string;
  folders: Map<string, TreeFolder>;
  files: WorkspaceFileEntry[];
  openCount: number;
  addressedCount: number;
}

function buildFileTree(entries: readonly WorkspaceFileEntry[]): TreeFolder {
  const root: TreeFolder = {
    name: "",
    path: "",
    folders: new Map(),
    files: [],
    openCount: 0,
    addressedCount: 0,
  };

  for (const entry of entries) {
    const parts = entry.path.split("/");
    let cur = root;
    cur.openCount += entry.open_count;
    cur.addressedCount += entry.addressed_count;

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      let child = cur.folders.get(seg);
      if (!child) {
        child = {
          name: seg,
          path: cur.path ? `${cur.path}/${seg}` : seg,
          folders: new Map(),
          files: [],
          openCount: 0,
          addressedCount: 0,
        };
        cur.folders.set(seg, child);
      }
      child.openCount += entry.open_count;
      child.addressedCount += entry.addressed_count;
      cur = child;
    }
    cur.files.push(entry);
  }

  return root;
}

export interface SidebarView {
  element: HTMLElement;
  update(state: StudioState): void;
}

export function createSidebarView(store: StudioStore): SidebarView {
  const collapsedFolders = new Set<string>();

  const filesTabBtn = el(
    "button",
    {
      type: "button",
      className: "af-sidebar-tab",
      onClick: () => store.setSidebarTab("files"),
    },
    "Files"
  ) as HTMLButtonElement;

  const threadsTabBtn = el(
    "button",
    {
      type: "button",
      className: "af-sidebar-tab",
      onClick: () => store.setSidebarTab("threads"),
    },
    "Threads"
  ) as HTMLButtonElement;

  const searchInput = el("input", {
    type: "search",
    className: "af-input af-sidebar-search-input",
    placeholder: "Filter files or threads...",
    "aria-label": "Filter files or threads",
    onInput: (e: Event) => {
      store.setFileSearch((e.target as HTMLInputElement).value);
    },
  }) as HTMLInputElement;

  const listBody = el("div", { className: "af-sidebar-body" });

  const element = el(
    "aside",
    { className: "af-sidebar", "aria-label": "Workspace navigation" },
    el("div", { className: "af-sidebar-tabs" }, filesTabBtn, threadsTabBtn),
    el(
      "div",
      { className: "af-sidebar-search" },
      el("span", { className: "af-search-icon" }, createIcon("search", 14)),
      searchInput
    ),
    listBody
  );

  function renderFolder(folder: TreeFolder, depth: number, activePath: string | null): HTMLElement[] {
    const nodes: HTMLElement[] = [];

    const sortedFolders = [...folder.folders.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const sub of sortedFolders) {
      const isCollapsed = collapsedFolders.has(sub.path);
      const row = el(
        "button",
        {
          type: "button",
          className: "af-tree-folder",
          style: { paddingLeft: `${10 + depth * 14}px` },
          onClick: () => {
            if (collapsedFolders.has(sub.path)) {
              collapsedFolders.delete(sub.path);
            } else {
              collapsedFolders.add(sub.path);
            }
            update(store.getSnapshot());
          },
        },
        createIcon(isCollapsed ? "chevronRight" : "chevronDown", 13, "af-tree-chevron"),
        createIcon(isCollapsed ? "folder" : "folderOpen", 14, "af-tree-folder-icon"),
        el("span", { className: "af-tree-label" }, sub.name),
        isCollapsed && (sub.openCount > 0 || sub.addressedCount > 0)
          ? el(
              "span",
              { className: "af-count-cluster" },
              sub.openCount > 0
                ? el("span", { className: "af-pill-count af-pill-open" }, sub.openCount)
                : null,
              sub.addressedCount > 0
                ? el(
                    "span",
                    { className: "af-pill-count af-pill-addressed" },
                    sub.addressedCount
                  )
                : null
            )
          : null
      );
      nodes.push(row);
      if (!isCollapsed) {
        nodes.push(...renderFolder(sub, depth + 1, activePath));
      }
    }

    const sortedFiles = [...folder.files].sort((a, b) =>
      a.path.localeCompare(b.path)
    );
    for (const file of sortedFiles) {
      const fileName = file.path.split("/").pop() ?? file.path;
      const isActive = activePath === file.path;
      const iconName = file.media_type === "markdown" ? "fileText" : "fileCode";
      nodes.push(
        el(
          "button",
          {
            type: "button",
            className: `af-tree-file ${isActive ? "is-active" : ""}`,
            style: { paddingLeft: `${24 + depth * 14}px` },
            title: file.path,
            onClick: () => {
              void store.openEntry(file);
            },
          },
          createIcon(iconName, 14, "af-tree-file-icon"),
          el("span", { className: "af-tree-label" }, fileName),
          el(
            "span",
            { className: "af-count-cluster" },
            file.open_count > 0
              ? el(
                  "span",
                  {
                    className: "af-pill-count af-pill-open",
                    title: `${file.open_count} open`,
                  },
                  file.open_count
                )
              : null,
            file.addressed_count > 0
              ? el(
                  "span",
                  {
                    className: "af-pill-count af-pill-addressed",
                    title: `${file.addressed_count} addressed`,
                  },
                  file.addressed_count
                )
              : null
          )
        )
      );
    }

    return nodes;
  }

  function update(state: StudioState): void {
    filesTabBtn.classList.toggle("is-active", state.sidebarTab === "files");
    threadsTabBtn.classList.toggle("is-active", state.sidebarTab === "threads");
    filesTabBtn.textContent = `Files (${state.files.length})`;
    threadsTabBtn.textContent = `Threads (${state.summaries.length})`;

    if (searchInput.value !== state.fileSearch) {
      searchInput.value = state.fileSearch;
    }

    const prevScroll = listBody.scrollTop;
    clearChildren(listBody);

    if (state.sidebarTab === "files") {
      const filtered = store.getFilteredFiles();
      if (filtered.length === 0) {
        listBody.appendChild(
          el(
            "div",
            { className: "af-empty-muted" },
            state.files.length === 0
              ? "No workspace files discovered."
              : "No files match your filter."
          )
        );
      } else {
        const tree = buildFileTree(filtered);
        const activePath = getTargetPath(state.selectedTarget);
        const treeEl = el(
          "div",
          { className: "af-file-tree" },
          ...renderFolder(tree, 0, activePath)
        );
        listBody.appendChild(treeEl);
      }
    } else {
      const summaries = store.getFilteredSummaries();
      if (summaries.length === 0) {
        listBody.appendChild(
          el(
            "div",
            { className: "af-empty-muted" },
            "No threads match the current filter."
          )
        );
      } else {
        const listEl = el("div", { className: "af-thread-list" });
        for (const summary of summaries) {
          const isSelected = state.selectedThreadId === summary.id;
          listEl.appendChild(
            el(
              "button",
              {
                type: "button",
                className: `af-thread-item af-thread-item-${summary.status} ${isSelected ? "is-selected" : ""}`,
                onClick: () => {
                  void store.selectThread(summary.id, {
                    openFile: true,
                    scroll: true,
                  });
                },
              },
              el(
                "div",
                { className: "af-thread-item-top" },
                renderStatusPill(summary.status),
                renderSeverityBadge(summary.severity),
                el(
                  "span",
                  { className: "af-short-id af-mono" },
                  `#${summary.short_id}`
                )
              ),
              el(
                "div",
                { className: "af-thread-item-target af-mono" },
                summary.target_summary
              ),
              summary.quote_excerpt
                ? el(
                    "div",
                    { className: "af-thread-item-quote" },
                    summary.quote_excerpt
                  )
                : null,
              el(
                "div",
                { className: "af-thread-item-footer" },
                el("span", {}, summary.created_by.name),
                el("span", {}, formatRelativeTime(summary.updated_at))
              )
            )
          );
        }
        listBody.appendChild(listEl);
      }
    }

    listBody.scrollTop = prevScroll;
  }

  return { element, update };
}
