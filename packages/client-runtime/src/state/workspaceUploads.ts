import type {
  EnvironmentId,
  ProjectCreateUploadUrlInput,
  ProjectCreateUploadUrlResult,
  ProjectUploadConflictMode,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { thrownErrorMessage } from "../errors/index.ts";
import {
  computeUploadBatchSnapshot,
  createEnvironmentPermitPool,
  type PermitPool,
  type PreparedWorkspaceUploads,
  type WorkspaceUploadBatchSnapshot,
  type WorkspaceUploadConflictChoice,
  type WorkspaceUploadConflictPrompt,
  type WorkspaceUploadConflictResolution,
  type WorkspaceUploadItemState,
  type WorkspaceUploadSettledSummary,
} from "./workspaceUploadCandidates.ts";

export {
  createEnvironmentPermitPool,
  formatWorkspaceUploadBytes,
  isGitUploadPathSegment,
  prepareWorkspaceUploadCandidates,
  skippedGitEntriesNotice,
  validateUploadTargetDirectory,
  workspaceUploadMaxBytes,
  type PreparedWorkspaceUploads,
  type UploadTargetDirectoryValidation,
  type WorkspaceUploadBatchSnapshot,
  type WorkspaceUploadBatchStatus,
  type WorkspaceUploadCandidate,
  type WorkspaceUploadConflictChoice,
  type WorkspaceUploadConflictPrompt,
  type WorkspaceUploadConflictResolution,
  type WorkspaceUploadItemState,
  type WorkspaceUploadItemStatus,
  type WorkspaceUploadSettledSummary,
} from "./workspaceUploadCandidates.ts";

const DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY = 3;

const sharedPermitPool = createEnvironmentPermitPool(DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY);

export interface WorkspaceUploadControllerOptions<Source> {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly permitPool?: PermitPool;
  readonly resolveMessage?: MFunctionType;
  readonly createUploadUrl: (
    input: ProjectCreateUploadUrlInput,
  ) => Promise<ProjectCreateUploadUrlResult>;
  readonly resolveUploadUrl: (relativeUrl: string) => string | null;
  readonly transport: (input: {
    readonly url: string;
    readonly source: Source;
    readonly sizeBytes: number;
    readonly mimeType: string;
    readonly relativePath: string;
    readonly signal: AbortSignal;
    readonly onProgress: (uploadedBytes: number) => void;
  }) => Promise<void>;
  readonly onBatchSettled?: (summary: WorkspaceUploadSettledSummary) => void;
  readonly onReleaseSources?: (sources: ReadonlyArray<Source>) => void;
}

export function createWorkspaceUploadController<Source>(
  options: WorkspaceUploadControllerOptions<Source>,
) {
  const permitPool = options.permitPool ?? sharedPermitPool;
  const resolveMessage = () => options.resolveMessage ?? mFallback;
  const listeners = new Set<() => void>();
  const releasedItemIds = new Set<string>();

  let disposed = false;
  let nextItemId = 1;
  let items: Array<WorkspaceUploadItemState<Source>> = [];
  let skippedGitCount = 0;
  let activeRuns = 0;
  let batchRunning = false;
  let abortController: AbortController | null = null;
  let pendingConflict: WorkspaceUploadConflictPrompt | null = null;
  let pendingConflictResolver: ((resolution: WorkspaceUploadConflictResolution) => void) | null =
    null;
  let applyToAllChoice: Exclude<WorkspaceUploadConflictChoice, "cancel"> | null = null;
  let conflictMutex: Promise<void> = Promise.resolve();
  let snapshot: WorkspaceUploadBatchSnapshot<Source> | null = null;

  const emit = () => {
    if (disposed) return;
    snapshot = computeUploadBatchSnapshot({
      items,
      skippedGitCount,
      batchRunning,
      pendingConflict,
    });
    for (const listener of listeners) listener();
  };

  const releaseItemSources = (predicate: (entry: WorkspaceUploadItemState<Source>) => boolean) => {
    const sources: Array<Source> = [];
    for (const entry of items) {
      if (!predicate(entry) || releasedItemIds.has(entry.id)) continue;
      releasedItemIds.add(entry.id);
      sources.push(entry.source);
    }
    if (sources.length > 0) options.onReleaseSources?.(sources);
  };

  const updateItem = (id: string, patch: Partial<WorkspaceUploadItemState<Source>>) => {
    const index = items.findIndex((entry) => entry.id === id);
    if (index === -1) return;
    items[index] = { ...items[index]!, ...patch };
    emit();
  };

  const askConflictSerial = (
    itemId: string,
    relativePath: string,
    canApplyToAll: boolean,
    signal: AbortSignal,
  ): Promise<WorkspaceUploadConflictChoice> => {
    const run = conflictMutex.then(async (): Promise<WorkspaceUploadConflictChoice> => {
      if (signal.aborted || disposed) return "cancel";
      if (applyToAllChoice !== null) return applyToAllChoice;
      updateItem(itemId, { status: "conflict" });
      const resolution = await new Promise<WorkspaceUploadConflictResolution>((resolve) => {
        pendingConflict = { itemId, relativePath, canApplyToAll };
        pendingConflictResolver = resolve;
        emit();
      });
      pendingConflict = null;
      pendingConflictResolver = null;
      emit();
      if (resolution.choice !== "cancel" && resolution.applyToAll) {
        applyToAllChoice = resolution.choice;
      }
      return resolution.choice;
    });
    conflictMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const transferMintedUpload = async (
    initial: WorkspaceUploadItemState<Source>,
    minted: Extract<ProjectCreateUploadUrlResult, { status: "ready" }>,
    signal: AbortSignal,
    newlyCompletedIds: Set<string>,
  ) => {
    const releaseTransfer = await permitPool.acquire(options.environmentId, signal);
    try {
      if (signal.aborted || disposed) {
        updateItem(initial.id, { status: "cancelled", uploadedBytes: 0 });
        return;
      }
      const url = options.resolveUploadUrl(minted.relativeUrl);
      if (!url) throw new Error(resolveMessage()(msg("The environment is not connected.")));
      updateItem(initial.id, {
        status: "uploading",
        finalRelativePath: minted.relativePath,
        replacedExisting: minted.replacedExisting,
        uploadedBytes: 0,
        error: null,
      });
      let lastReportedStep = -1;
      await options.transport({
        url,
        source: initial.source,
        sizeBytes: initial.sizeBytes,
        mimeType: initial.mimeType,
        relativePath: minted.relativePath,
        signal,
        onProgress: (loadedBytes) => {
          if (signal.aborted || disposed) return;
          const bounded = Math.min(initial.sizeBytes, Math.max(0, loadedBytes));
          const step = initial.sizeBytes > 0 ? Math.floor((bounded / initial.sizeBytes) * 40) : 40;
          if (step === lastReportedStep) return;
          lastReportedStep = step;
          updateItem(initial.id, { uploadedBytes: bounded });
        },
      });
      updateItem(initial.id, {
        status: "completed",
        finalRelativePath: minted.relativePath,
        replacedExisting: minted.replacedExisting,
        uploadedBytes: initial.sizeBytes,
        error: null,
      });
      newlyCompletedIds.add(initial.id);
    } finally {
      releaseTransfer();
    }
  };

  const uploadSingleItem = async (
    itemId: string,
    signal: AbortSignal,
    canApplyToAll: boolean,
    newlyCompletedIds: Set<string>,
  ): Promise<void> => {
    const initial = items.find((entry) => entry.id === itemId);
    if (!initial || initial.status !== "queued") return;
    if (signal.aborted || disposed) {
      updateItem(itemId, { status: "cancelled", uploadedBytes: 0 });
      return;
    }
    const runMint = async (mode: ProjectUploadConflictMode) => {
      const release = await permitPool.acquire(options.environmentId, signal);
      try {
        return await options.createUploadUrl({
          cwd: options.cwd,
          relativePath: initial.relativePath,
          sizeBytes: initial.sizeBytes,
          mimeType: initial.mimeType,
          conflictMode: mode,
        });
      } finally {
        release();
      }
    };
    try {
      const initialMode: ProjectUploadConflictMode =
        applyToAllChoice === "overwrite" || applyToAllChoice === "rename"
          ? applyToAllChoice
          : "fail";
      let minted = await runMint(initialMode);
      if (signal.aborted || disposed) {
        updateItem(itemId, { status: "cancelled", uploadedBytes: 0 });
        return;
      }
      if (minted.status === "conflict") {
        const choice =
          applyToAllChoice === "skip"
            ? "skip"
            : await askConflictSerial(itemId, minted.relativePath, canApplyToAll, signal);
        if (choice === "cancel" || signal.aborted || disposed) return cancelActiveRun();
        if (choice === "skip") return updateItem(itemId, { status: "skipped", uploadedBytes: 0 });
        minted = await runMint(choice);
        if (minted.status === "conflict") {
          throw new Error(resolveMessage()(msg("Target file still conflicts.")));
        }
      }
      await transferMintedUpload(initial, minted, signal, newlyCompletedIds);
    } catch (cause) {
      if (signal.aborted || disposed) {
        updateItem(itemId, { status: "cancelled", uploadedBytes: 0 });
        return;
      }
      const reason =
        thrownErrorMessage(cause, resolveMessage()) ??
        (cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : resolveMessage()(msg("Upload failed.")));
      updateItem(itemId, { status: "failed", uploadedBytes: 0, error: reason });
    }
  };

  const notifySettled = (newlyCompletedIds: ReadonlySet<string>, gitSkipped: number) => {
    if (disposed || (newlyCompletedIds.size === 0 && gitSkipped === 0)) return;
    const completedItems = items.filter((entry) => newlyCompletedIds.has(entry.id));
    const targetDirectories = new Set<string>();
    for (const entry of completedItems) {
      targetDirectories.add(entry.targetDirectory);
      const slash = entry.finalRelativePath.lastIndexOf("/");
      targetDirectories.add(slash === -1 ? "" : entry.finalRelativePath.slice(0, slash));
    }
    options.onBatchSettled?.({
      completedPaths: completedItems.map((entry) => entry.finalRelativePath),
      overwrittenPaths: completedItems
        .filter((entry) => entry.replacedExisting)
        .map((entry) => entry.finalRelativePath),
      targetDirectories: [...targetDirectories],
      skippedGitCount: gitSkipped,
    });
  };

  const runQueuedItems = async (itemIds: ReadonlyArray<string>, gitSkippedToReport: number) => {
    const itemIdSet = new Set(itemIds);
    activeRuns += 1;
    batchRunning = true;
    abortController ??= new AbortController();
    const controller = abortController;
    const newlyCompletedIds = new Set<string>();
    try {
      await Promise.all(
        itemIds.map((id) =>
          uploadSingleItem(id, controller.signal, items.length > 1, newlyCompletedIds),
        ),
      );
    } finally {
      activeRuns = Math.max(0, activeRuns - 1);
      if (activeRuns === 0) {
        if (abortController === controller) abortController = null;
        batchRunning = false;
      }
    }
    releaseItemSources(
      (entry) =>
        itemIdSet.has(entry.id) &&
        (entry.status === "completed" ||
          entry.status === "skipped" ||
          entry.status === "cancelled"),
    );
    notifySettled(newlyCompletedIds, gitSkippedToReport);
    emit();
  };

  const cancelActiveRun = () => {
    batchRunning = false;
    const resolver = pendingConflictResolver;
    pendingConflict = null;
    pendingConflictResolver = null;
    resolver?.({ choice: "cancel", applyToAll: false });
    abortController?.abort();
    abortController = null;
    let changed = false;
    items = items.map((entry) => {
      if (
        entry.status === "queued" ||
        entry.status === "uploading" ||
        entry.status === "conflict"
      ) {
        changed = true;
        return { ...entry, status: "cancelled", uploadedBytes: 0 };
      }
      return entry;
    });
    releaseItemSources((entry) => entry.status === "cancelled");
    if (changed) emit();
  };

  const clearInactiveItems = () => {
    releaseItemSources(() => true);
    items = [];
    releasedItemIds.clear();
    skippedGitCount = 0;
    applyToAllChoice = null;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    isDisposed: () => disposed,
    enqueue(prepared: PreparedWorkspaceUploads<Source>): void {
      if (disposed) {
        if (prepared.accepted.length > 0) {
          options.onReleaseSources?.(prepared.accepted.map((entry) => entry.source));
        }
        return;
      }
      if (prepared.accepted.length === 0 && prepared.skippedGitCount === 0) return;
      if (activeRuns === 0 && snapshot?.status !== "uploading" && snapshot?.status !== "conflict") {
        clearInactiveItems();
      }
      skippedGitCount += prepared.skippedGitCount;
      const newItems: Array<WorkspaceUploadItemState<Source>> = prepared.accepted.map((entry) => ({
        id: `upload-${nextItemId++}`,
        relativePath: entry.relativePath,
        finalRelativePath: entry.relativePath,
        targetDirectory: entry.targetDirectory,
        sizeBytes: entry.sizeBytes,
        uploadedBytes: 0,
        mimeType: entry.mimeType,
        source: entry.source,
        status: "queued",
        error: null,
        replacedExisting: false,
      }));
      items = [...items, ...newItems];
      emit();
      if (newItems.length === 0) return notifySettled(new Set(), prepared.skippedGitCount);
      void runQueuedItems(
        newItems.map((entry) => entry.id),
        prepared.skippedGitCount,
      );
    },
    resolveConflict(resolution: WorkspaceUploadConflictResolution): void {
      const resolver = pendingConflictResolver;
      if (!resolver) return;
      pendingConflict = null;
      pendingConflictResolver = null;
      resolver(resolution);
    },
    cancel: cancelActiveRun,
    retryFailed(): void {
      if (disposed || snapshot?.status === "uploading" || snapshot?.status === "conflict") return;
      const failedIds: Array<string> = [];
      items = items.map((entry) => {
        if (entry.status !== "failed") return entry;
        failedIds.push(entry.id);
        return { ...entry, status: "queued", uploadedBytes: 0, error: null };
      });
      if (failedIds.length === 0) return;
      emit();
      void runQueuedItems(failedIds, 0);
    },
    dismiss(): void {
      if (disposed || snapshot?.status === "uploading" || snapshot?.status === "conflict") return;
      clearInactiveItems();
      emit();
    },
    dispose(): void {
      if (disposed) return;
      cancelActiveRun();
      clearInactiveItems();
      disposed = true;
      listeners.clear();
      snapshot = null;
    },
  };
}
