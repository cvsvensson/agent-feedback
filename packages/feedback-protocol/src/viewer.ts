import type {
  AnchorSelector,
  ArtifactContent,
  ArtifactTarget,
  FeedbackDetail,
  Sha256Hex,
  SourceHint,
  ThreadId,
} from "./generated/index.js";
import type { ArtifactBytes } from "./transport.js";
import type { StepDirection } from "./webview.js";

/** Pending anchor selection emitted by a viewer before the user submits the thread composer. */
export interface DraftAnchorInput {
  target: ArtifactTarget;
  selector: AnchorSelector;
  sourceHints?: SourceHint[];
  snapshotBytes?: Uint8Array;
  snapshotMeta?: { width: number; height: number };
  contextSnapshotBytes?: Uint8Array;
  contextSnapshotMeta?: { width: number; height: number };
}

/** Host-provided callbacks invoked by a mounted viewer instance; an absent action is not offered. */
export interface ViewerCallbacks {
  onSelectThread(threadId: ThreadId | null): void;
  onStartDraftAnchor(draft: DraftAnchorInput): void;
  /** Resolves false when the thread was not saved. */
  onSubmitDraft?(
    draft: DraftAnchorInput,
    body: string,
    options?: { copyPrompt?: boolean }
  ): Promise<boolean>;
  onCancelDraft?(): void;
  onReplyThread?(threadId: ThreadId, body: string): Promise<void>;
  onResolveThread?(threadId: ThreadId, reply?: string): Promise<void>;
  onReopenThread?(threadId: ThreadId, reply?: string): Promise<void>;
  onDeleteThread?(threadId: ThreadId): Promise<void>;
  onAdoptThread?(threadId: ThreadId): Promise<void>;
  onDismissThread?(threadId: ThreadId): Promise<void>;
  onCopyThreadPrompt?(threadId: ThreadId): Promise<void> | void;
  onShowChange?(threadId: ThreadId): void;
  onStepThread?(direction: StepDirection, currentThreadId: ThreadId): Promise<void> | void;
  getThreadReviewPosition?(threadId: ThreadId): { index: number; total: number } | null;
  onNavigateSourceHint?(hint: SourceHint): void;
  resolveBlobUrl(sha256: Sha256Hex): string;
  readBlobBytes?(sha256: Sha256Hex): Promise<Uint8Array>;
  readArtifactBytes?(target: ArtifactTarget): Promise<ArtifactBytes>;
  /** Top-strip element where a viewer may place its own controls. */
  headerControlsHost?: HTMLElement | null;
}

/** Framework-agnostic properties passed into every mounted viewer plugin. */
export interface ViewerProps {
  target: ArtifactTarget;
  content: ArtifactContent;
  threads: readonly FeedbackDetail[];
  selectedThreadId: ThreadId | null;
  readonly?: boolean;
  viewMode?: string;
  callbacks: ViewerCallbacks;
}

/** Imperative lifecycle handle returned by `ViewerFactory.mount`. */
export interface ViewerInstance {
  update(props: ViewerProps): void;
  scrollToThread?(id: ThreadId): void;
  scrollToLine?(line: number): void;
  destroy(): void;
}

/** Lazily loaded viewer factory mounting into a plain DOM container. */
export interface ViewerFactory {
  mount(container: HTMLElement, props: ViewerProps): ViewerInstance;
}

/**
 * Plugin metadata + lazy loader for an artifact viewer (`CodeViewer`, `DiffViewer`,
 * `MarkdownViewer`, `PdfViewer`, `ImageSvgViewer`, or future custom formats).
 */
export interface ViewerDescriptor {
  readonly id: string;
  readonly displayName: string;
  /** Lower numeric priority wins when multiple descriptors support a target. */
  readonly priority: number;
  supports(target: ArtifactTarget): boolean;
  load(): Promise<ViewerFactory>;
}

/** Canonical alias for `ViewerDescriptor` (`DESIGN.md §6.1`). */
export type ViewerPlugin = ViewerDescriptor;

/**
 * Generic, priority-ordered viewer registry (`AGENTS.md §3`).
 * Routes `ArtifactTarget`s polymorphically without format-specific `if/else` chains.
 */
export class ViewerRegistry {
  private readonly descriptors: ViewerDescriptor[] = [];

  register(descriptor: ViewerDescriptor): void {
    const existingIdx = this.descriptors.findIndex(
      (entry) => entry.id === descriptor.id
    );
    if (existingIdx >= 0) {
      this.descriptors.splice(existingIdx, 1, descriptor);
    } else {
      this.descriptors.push(descriptor);
    }
    this.descriptors.sort((a, b) => a.priority - b.priority);
  }

  unregister(id: string): boolean {
    const idx = this.descriptors.findIndex((entry) => entry.id === id);
    if (idx < 0) {
      return false;
    }
    this.descriptors.splice(idx, 1);
    return true;
  }

  get(id: string): ViewerDescriptor | undefined {
    return this.descriptors.find((entry) => entry.id === id);
  }

  list(): readonly ViewerDescriptor[] {
    return [...this.descriptors];
  }

  resolve(target: ArtifactTarget): ViewerDescriptor | undefined {
    return this.descriptors.find((entry) => entry.supports(target));
  }

  resolveAll(target: ArtifactTarget): ViewerDescriptor[] {
    return this.descriptors.filter((entry) => entry.supports(target));
  }

  clear(): void {
    this.descriptors.length = 0;
  }
}
