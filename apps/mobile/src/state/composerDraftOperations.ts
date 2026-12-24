import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";

/** `loading` attachments are already chosen; an open picker may still return nothing. */
type ComposerDraftImport = "loading" | "picking";

interface ComposerDraftOperation {
  readonly controller: AbortController;
  readonly attaches: ComposerDraftImport | undefined;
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

export function hasComposerDraftImports(draftKey: string, kind?: ComposerDraftImport): boolean {
  return [...(operationsByDraftKey.get(draftKey) ?? [])].some(
    ({ attaches }) => attaches !== undefined && (kind === undefined || attaches === kind),
  );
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

export function abortComposerDraftOperations(draftKey: string): void {
  const operations = operationsByDraftKey.get(draftKey);
  if (!operations) return;
  operationsByDraftKey.delete(draftKey);
  for (const { controller } of operations) controller.abort();
  if ([...operations].some(({ attaches }) => attaches)) publishImportKeys();
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
