import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";

import { publishSlowAttachmentLoads, watchAttachmentLoad } from "./slowAttachmentLoads";

interface ComposerDraftOperation {
  readonly controller: AbortController;
  draftKey: string;
  /** Files the user already chose, which can land in another draft when this one's content moves. */
  importsAttachments: boolean;
}

const operationsByDraftKey = new Map<string, Set<ComposerDraftOperation>>();

function addOperation(operation: ComposerDraftOperation): void {
  const operations = operationsByDraftKey.get(operation.draftKey) ?? new Set();
  operations.add(operation);
  operationsByDraftKey.set(operation.draftKey, operations);
}

function removeOperation(operation: ComposerDraftOperation): void {
  const operations = operationsByDraftKey.get(operation.draftKey);
  if (operations?.delete(operation) && operations.size === 0) {
    operationsByDraftKey.delete(operation.draftKey);
  }
}

export function hasComposerDraftOperations(draftKey: string): boolean {
  return operationsByDraftKey.has(draftKey);
}

/**
 * Async work that writes into one draft (a context import, a picker) starts
 * here. Whoever discards that draft or moves the composer off it aborts the
 * work, so a late result never lands in a draft the user has left.
 */
export function startComposerDraftOperation(draftKey: string): {
  readonly signal: AbortSignal;
  readonly finish: () => void;
  /** The draft the result belongs in now. */
  readonly draftKey: () => string;
  /** The user chose files: from here on they follow the draft's content. */
  readonly startAttachmentImport: () => void;
  /** Keeps what this work attaches ahead of anything that joins a draft while it runs. */
  readonly addition: AttachmentAddition;
} {
  const addition = beginAttachmentAddition();
  const operation: ComposerDraftOperation = {
    controller: new AbortController(),
    draftKey,
    importsAttachments: false,
  };
  addOperation(operation);
  const { signal } = operation.controller;
  let endSlowWatch: (() => void) | undefined;
  return {
    signal,
    finish: () => {
      endSlowWatch?.();
      endAttachmentAddition(addition);
      removeOperation(operation);
    },
    addition,
    draftKey: () => operation.draftKey,
    startAttachmentImport: () => {
      operation.importsAttachments = true;
      if (endSlowWatch || signal.aborted) return;
      endSlowWatch = watchAttachmentLoad(
        () => operation.draftKey,
        () => {
          operation.controller.abort();
          removeOperation(operation);
        },
      );
      signal.addEventListener("abort", endSlowWatch, { once: true });
    },
  };
}

export function hasComposerAttachmentImports(draftKey: string): boolean {
  return [...(operationsByDraftKey.get(draftKey) ?? [])].some(
    (operation) => operation.importsAttachments,
  );
}

/** Sends attachments still being imported into `from` to `to`; other work stays with `from`. */
export function moveComposerAttachmentImports(from: string, to: string): void {
  for (const operation of operationsByDraftKey.get(from) ?? []) {
    if (!operation.importsAttachments) continue;
    removeOperation(operation);
    operation.draftKey = to;
    addOperation(operation);
  }
  publishSlowAttachmentLoads();
}

export function abortComposerDraftOperations(draftKey: string): void {
  const operations = operationsByDraftKey.get(draftKey);
  if (!operations) return;
  operationsByDraftKey.delete(draftKey);
  for (const { controller } of operations) controller.abort();
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
