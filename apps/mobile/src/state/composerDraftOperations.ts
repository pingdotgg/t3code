import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";

/**
 * The native editor is still `receiving` a paste, or its files are `loading`; both are already
 * chosen. An open picker may still return nothing.
 */
type ComposerDraftImport = "receiving" | "loading" | "picking";

interface ComposerDraftOperation {
  readonly controller: AbortController;
  attaches: ComposerDraftImport | undefined;
  draftKey: string;
  movedFrom?: string;
}

const operationsByDraftKey = new Map<string, Set<ComposerDraftOperation>>();

/** Drafts with an attachment on its way in, which a thread's move takes along. */
export const composerDraftImportKeysAtom = Atom.make<ReadonlyArray<string>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:composer-draft-import-keys"),
);

function publishImportKeys(): void {
  appAtomRegistry.set(
    composerDraftImportKeysAtom,
    [...operationsByDraftKey].flatMap(([key, operations]) =>
      [...operations].some((operation) => operation.attaches) ? [key] : [],
    ),
  );
}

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

/** Whether attachments already chosen for the draft are still on their way in. */
export function hasComposerDraftAttachmentsLoading(draftKey: string): boolean {
  for (const { attaches } of operationsByDraftKey.get(draftKey) ?? []) {
    if (attaches === "receiving" || attaches === "loading") return true;
  }
  return false;
}

/** Whether an attachment still on its way into `to` started in `from`. */
export function composerDraftImportsMoved(from: string, to: string): boolean {
  return [...(operationsByDraftKey.get(to) ?? [])].some(({ movedFrom }) => movedFrom === from);
}

/**
 * Async work that writes into one draft. Discarding that draft or moving the composer off it aborts
 * the work, except work that `attaches`: it follows content moved to another draft, so read
 * `draftKey()` after every await.
 */
export function startComposerDraftOperation(
  draftKey: string,
  attaches?: ComposerDraftImport,
): {
  readonly signal: AbortSignal;
  readonly draftKey: () => string;
  /** The picker returned a selection, which now loads. */
  readonly selected: () => void;
  readonly finish: () => void;
} {
  const operation: ComposerDraftOperation = {
    controller: new AbortController(),
    attaches,
    draftKey,
  };
  addOperation(operation);
  if (attaches) publishImportKeys();
  return {
    signal: operation.controller.signal,
    draftKey: () => operation.draftKey,
    selected: () => {
      operation.attaches = "loading";
    },
    finish: () => {
      removeOperation(operation);
      if (attaches) publishImportKeys();
    },
  };
}

/** Attachments still on their way into `from` arrive in `to` instead. */
export function moveComposerDraftImports(from: string, to: string): void {
  const moving = [...(operationsByDraftKey.get(from) ?? [])].filter(({ attaches }) => attaches);
  if (moving.length === 0) return;
  for (const operation of moving) {
    removeOperation(operation);
    operation.movedFrom = from;
    operation.draftKey = to;
    addOperation(operation);
  }
  publishImportKeys();
}

function abortOperations(
  draftKey: string,
  matches: (operation: ComposerDraftOperation) => boolean,
): void {
  const aborted = [...(operationsByDraftKey.get(draftKey) ?? [])].filter(matches);
  for (const operation of aborted) {
    removeOperation(operation);
    operation.controller.abort();
  }
  if (aborted.some(({ attaches }) => attaches)) publishImportKeys();
}

export function abortComposerDraftOperations(draftKey: string): void {
  abortOperations(draftKey, () => true);
}

/** The composer moves off a draft that stays: its attachments still arrive, other work is dropped. */
export function parkComposerDraftOperations(draftKey: string): void {
  abortOperations(draftKey, ({ attaches }) => attaches === undefined);
}

/** A paste the native editor has not handed over must not land in a draft cleared since. */
export function abortReceivingComposerDraftPastes(draftKey: string): void {
  abortOperations(draftKey, ({ attaches }) => attaches === "receiving");
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
