import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** The text of each note a session's history holds, by key. */
export type DeliveredAppNotes = Map<string, string>;

/** What is known of the notes sent to one native session. */
export interface SentAppNotes {
  readonly delivered: DeliveredAppNotes;
  /** Turn prompts that carried notes and that the provider has not read from its queue yet. */
  readonly unread: Set<string>;
  /** The provider's clock at the newest change to the session that was watched. */
  seenAt: number;
  /** Counts the times the record was forgotten, so a prompt in flight then does not fill it again. */
  forgotten: number;
}

export const newSentAppNotes = (): SentAppNotes => ({
  delivered: new Map(),
  unread: new Set(),
  seenAt: 0,
  forgotten: 0,
});

/** Sessions whose notes are remembered while unloaded; one past it gets its notes again. */
const SENT_APP_NOTES_SESSIONS = 256;

/**
 * An adapter's records by native session. They outlive the thread state, which an idle unload and
 * the provider session's idle release drop while the session's history still holds the notes.
 */
export const sentAppNotesOf = (sessions: Map<string, SentAppNotes>, sessionId: string) => {
  const sent = sessions.get(sessionId) ?? newSentAppNotes();
  // Newest last, so the cap drops the session that went longest without a load.
  sessions.delete(sessionId);
  sessions.set(sessionId, sent);
  if (sessions.size > SENT_APP_NOTES_SESSIONS) {
    for (const oldest of sessions.keys()) {
      sessions.delete(oldest);
      break;
    }
  }
  return sent;
};

export const forgetAppNotes = (sent: SentAppNotes | undefined) => {
  if (sent === undefined) return;
  sent.delivered.clear();
  sent.unread.clear();
  sent.forgotten += 1;
};

/** A note the app no longer offers is not kept: its text would otherwise stay for the session's life. */
export const dropRemovedAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  if (delivered.size === 0) return;
  const offered = new Set(notes.map((note) => note.key));
  for (const key of delivered.keys()) {
    if (!offered.has(key)) delivered.delete(key);
  }
};

export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: ReadonlyMap<string, string>,
): AppNotes => (notes ?? []).filter((note) => delivered.get(note.key) !== note.text);

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, note.text);
};

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");
