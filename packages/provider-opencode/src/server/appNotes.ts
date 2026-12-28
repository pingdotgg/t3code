// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** A digest of each note a session's history holds, by key. Notes can be 16 KiB each. */
export type DeliveredAppNotes = Map<string, string>;

const digestOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("base64url");

export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: ReadonlyMap<string, string>,
): AppNotes => (notes ?? []).filter((note) => delivered.get(note.key) !== digestOf(note.text));

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, digestOf(note.text));
};

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");
