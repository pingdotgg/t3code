// oxlint-disable-next-line effecttsgo/node-builtin-import -- notes are compared synchronously; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";

import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** A digest of each note a session's history holds, by key. */
export type DeliveredAppNotes = Map<string, string>;

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("base64url");

export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: ReadonlyMap<string, string>,
): AppNotes => (notes ?? []).filter((note) => delivered.get(note.key) !== digest(note.text));

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, digest(note.text));
};

/** The record a thread was stored with, unless it describes a session the thread has left. */
export const storedAppNotes = (
  sessionId: string,
  providerThread: OrchestrationV2ProviderThread,
): DeliveredAppNotes => {
  const stored = providerThread.nativeMetadata?.deliveredInstructions;
  return new Map(stored?.nativeThreadId === sessionId ? Object.entries(stored.appNotes ?? {}) : []);
};

export const withDeliveredAppNotes = (
  sessionId: string,
  providerThread: OrchestrationV2ProviderThread,
  delivered: ReadonlyMap<string, string>,
): OrchestrationV2ProviderThread => {
  const { deliveredInstructions: stored, ...nativeMetadata } = providerThread.nativeMetadata ?? {};
  if (delivered.size === 0 && stored === undefined) return providerThread;
  return {
    ...providerThread,
    nativeMetadata: {
      ...nativeMetadata,
      ...(delivered.size === 0
        ? {}
        : {
            deliveredInstructions: {
              nativeThreadId: sessionId,
              appNotes: Object.fromEntries(delivered),
            },
          }),
    },
  };
};

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");
