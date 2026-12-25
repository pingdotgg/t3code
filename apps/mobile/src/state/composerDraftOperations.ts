import * as Atom from "effect/reactivity/Atom";

import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";

import { appAtomRegistry } from "./atom-registry";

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

/** Drafts with work still writing into them; reactive mirror of the map above. */
export const busyComposerDraftKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:busy-composer-draft-keys"),
);

function publishBusyKeys(): void {
  const published = appAtomRegistry.get(busyComposerDraftKeysAtom);
  const keys = new Set(operationsByDraftKey.keys());
  if (keys.size === published.size && [...keys].every((key) => published.has(key))) return;
  appAtomRegistry.set(busyComposerDraftKeysAtom, keys);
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
  publishBusyKeys();
  return {
    signal: operation.controller.signal,
    finish: () => {
      endAttachmentAddition(addition);
      removeOperation(operation);
      publishBusyKeys();
    },
    addition,
    draftKey: () => operation.draftKey,
    startAttachmentImport: () => {
      operation.importsAttachments = true;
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
  // Once, after every import has moved: a key that looked idle halfway would let its draft move.
  publishBusyKeys();
}

export function abortComposerDraftOperations(draftKey: string): void {
  const operations = operationsByDraftKey.get(draftKey);
  if (!operations) return;
  operationsByDraftKey.delete(draftKey);
  publishBusyKeys();
  for (const { controller } of operations) controller.abort();
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
