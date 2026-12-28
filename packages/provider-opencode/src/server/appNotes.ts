import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** The text of each note a session's history holds, by key. */
export type DeliveredAppNotes = Map<string, string>;

export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: ReadonlyMap<string, string>,
): AppNotes => (notes ?? []).filter((note) => delivered.get(note.key) !== note.text);

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, note.text);
};

const MAX_APP_NOTE_RECORDS = 128;

/**
 * An adapter's records by native session, kept while the server runs: a provider session released
 * as idle takes its thread state with it. A dropped record only repeats that session's notes once.
 */
export const makeAppNoteRecords = () => {
  const records = new Map<string, DeliveredAppNotes>();
  return {
    of: (sessionId: string): DeliveredAppNotes => records.get(sessionId) ?? new Map(),
    record: (sessionId: string, delivered: DeliveredAppNotes, notes: AppNotes) => {
      if (notes.length === 0) return;
      recordAppNotes(delivered, notes);
      records.delete(sessionId);
      records.set(sessionId, delivered);
      if (records.size <= MAX_APP_NOTE_RECORDS) return;
      const [oldest, dropped] = records.entries().next().value!;
      records.delete(oldest);
      // A loaded thread may still hold it, and only listed records are cleared after a compaction.
      dropped.clear();
    },
    forget: (sessionId: string) => records.get(sessionId)?.clear(),
    forgetAll: () => {
      for (const delivered of records.values()) delivered.clear();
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
