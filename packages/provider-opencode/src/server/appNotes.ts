// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** The notes a session's history holds, by key. One restored from a saved digest has no text yet. */
export type DeliveredAppNotes = Map<string, { text?: string; digest?: string }>;

const digestOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("base64url");

// Notes can be 16 KiB each and are compared on every send, so a restored one is hashed only once.
export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: DeliveredAppNotes,
): AppNotes =>
  (notes ?? []).filter((note) => {
    const seen = delivered.get(note.key);
    if (seen === undefined) return true;
    if (seen.text === undefined && seen.digest === digestOf(note.text)) seen.text = note.text;
    return seen.text !== note.text;
  });

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, { text: note.text });
};

export const appNoteDigests = (delivered: DeliveredAppNotes): Record<string, string> =>
  Object.fromEntries(
    Array.from(delivered, ([key, note]) => [key, (note.digest ??= digestOf(note.text ?? ""))]),
  );

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");
