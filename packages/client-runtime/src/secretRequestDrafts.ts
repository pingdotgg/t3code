import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";

import type { SecretRequestItem } from "./secretRequest.ts";

/** What a pending card holds before Save, so it survives the card leaving the screen. */
export interface SecretRequestDraft {
  readonly values: Readonly<Record<string, string>>;
  readonly reference: string;
  readonly sourceId: SecretProviderId | null;
}

type RequestRow = Pick<OrchestrationV2ThreadShell, "id" | "pendingRuntimeRequest">;

const EMPTY_SECRET_REQUEST_DRAFT: SecretRequestDraft = {
  values: {},
  reference: "",
  sourceId: null,
};

// Memory only: typed secrets must never reach storage, logs or the wire before Save.
const drafts = new Map<string, SecretRequestDraft>();

const threadPrefix = (environmentId: string, threadId: string) =>
  `${environmentId}\u0000${threadId}\u0000`;

export const secretRequestDraftKey = (
  environmentId: string,
  item: Pick<SecretRequestItem, "threadId" | "id">,
) => threadPrefix(environmentId, item.threadId) + item.id;

export const readSecretRequestDraft = (key: string): SecretRequestDraft =>
  drafts.get(key) ?? EMPTY_SECRET_REQUEST_DRAFT;

/** Merges `change` into the draft; `values` holds only the fields that changed. */
export function updateSecretRequestDraft(key: string, change: Partial<SecretRequestDraft>): void {
  const current = readSecretRequestDraft(key);
  const draft = { ...current, ...change, values: { ...current.values, ...change.values } };
  const empty =
    draft.reference === "" &&
    draft.sourceId === null &&
    Object.values(draft.values).every((value) => value === "");
  if (empty) drafts.delete(key);
  else drafts.set(key, draft);
}

export function clearSecretRequestDraft(key: string): void {
  drafts.delete(key);
}

function clearPrefix(prefix: string) {
  for (const key of drafts.keys()) {
    if (key.startsWith(prefix)) drafts.delete(key);
  }
}

export const clearSecretRequestDraftsEnvironment = (environmentId: string) =>
  clearPrefix(`${environmentId}\u0000`);

export const clearSecretRequestDraftsThread = (environmentId: string, threadId: string) =>
  clearPrefix(threadPrefix(environmentId, threadId));

/**
 * Drops the drafts of threads that waited on a request in `before` and wait on none in `after`.
 * A thread missing from either proves nothing, so its drafts stay.
 */
export function clearClosedSecretRequestDrafts(
  environmentId: string,
  before: ReadonlyArray<RequestRow>,
  after: ReadonlyArray<RequestRow>,
): void {
  for (const key of drafts.keys()) {
    const pendingIn = (rows: ReadonlyArray<RequestRow>) =>
      rows.find((row) => key.startsWith(threadPrefix(environmentId, row.id)))
        ?.pendingRuntimeRequest;
    if (pendingIn(after) === null && pendingIn(before)) drafts.delete(key);
  }
}
