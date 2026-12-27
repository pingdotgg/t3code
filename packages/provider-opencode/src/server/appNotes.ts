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

// Note text can hold anything, tags included. Reading to the last end tag then yields too much
// text, which sends the note again rather than dropping it.
const sentNoteText = (message: string, key: string) => {
  const starts = [`<external_${key}>`, `<external_${key} updated_at="`]
    .map((tag) => message.indexOf(tag))
    .filter((index) => index >= 0);
  const end = message.lastIndexOf(`</external_${key}>`);
  if (starts.length === 0 || end < 0) return undefined;
  return message.slice(message.indexOf(">", Math.min(...starts)) + 1, end);
};

/** The notes whose latest copy in these messages, newest first, is unchanged. */
export const appNotesInHistory = (notes: AppNotes, messages: ReadonlyArray<string>): AppNotes =>
  notes.filter((note) => {
    for (const message of messages) {
      const sent = sentNoteText(message, note.key);
      if (sent !== undefined) return sent === note.text;
    }
    return false;
  });

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");
