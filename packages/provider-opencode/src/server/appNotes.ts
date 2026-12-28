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

/** What one OpenCode 2 session has been told, and what its unread prompts will tell it. */
export interface AppNoteRecord<Time> {
  readonly delivered: DeliveredAppNotes;
  /** The notes each prompt carries, by inbox ID, until OpenCode reads or drops it. */
  readonly prompts: Map<string, { readonly notes: AppNotes; recorded: boolean }>;
  /** When OpenCode took the prompt that began `delivered`, by its clock; unknown for a steer. */
  since: Time | undefined;
}

export const makeAppNoteRecord = <Time>(): AppNoteRecord<Time> => ({
  delivered: new Map(),
  prompts: new Map(),
  since: undefined,
});

export const forgetAppNotes = <Time>(record: AppNoteRecord<Time>) => {
  record.delivered.clear();
  record.since = undefined;
};

const dropAppNotes = <Time>(record: AppNoteRecord<Time>, notes: AppNotes) => {
  for (const note of notes) {
    if (record.delivered.get(note.key) === note.text) record.delivered.delete(note.key);
  }
};

/** Before a prompt is submitted. A failed submit takes it back with `delete`. */
export const offerAppNotes = <Time>(
  record: AppNoteRecord<Time>,
  inboxID: string,
  notes: AppNotes,
) => {
  if (notes.length > 0) record.prompts.set(inboxID, { notes, recorded: false });
};

/** Once OpenCode has taken the prompt, unless an inbox event already settled it. */
export const acceptAppNotes = <Time>(record: AppNoteRecord<Time>, inboxID: string, at: Time) => {
  const prompt = record.prompts.get(inboxID);
  if (prompt === undefined || prompt.recorded) return;
  if (record.delivered.size === 0) record.since = at;
  recordAppNotes(record.delivered, prompt.notes);
  prompt.recorded = true;
};

/** A prompt dropped unread took its notes with it; one that was read has delivered them. */
export const settleAppNotes = <Time>(
  record: AppNoteRecord<Time>,
  inboxID: string,
  delivered: boolean,
) => {
  const prompt = record.prompts.get(inboxID);
  if (prompt === undefined) return;
  record.prompts.delete(inboxID);
  if (delivered === prompt.recorded) return;
  if (delivered) recordAppNotes(record.delivered, prompt.notes);
  else dropAppNotes(record, prompt.notes);
};

/**
 * After a gap in the event stream. A prompt still in the inbox will deliver its notes; one that
 * left it unseen may have been dropped.
 */
export const dropUnqueuedAppNotes = <Time>(
  record: AppNoteRecord<Time>,
  queued: ReadonlySet<string>,
) => {
  for (const [inboxID, prompt] of record.prompts) {
    if (queued.has(inboxID)) continue;
    record.prompts.delete(inboxID);
    if (prompt.recorded) dropAppNotes(record, prompt.notes);
  }
};

const MAX_PARKED_APP_NOTE_RECORDS = 128;

/**
 * The records of sessions no thread has loaded: an idle release drops thread state, and the notes
 * are still in OpenCode's history. `stream` is the event stream that watched a record until it was
 * parked; one taken under another stream may have missed a compaction.
 */
export const makeParkedAppNotes = <Record extends { readonly delivered: DeliveredAppNotes }>() => {
  const parked = new Map<string, { readonly record: Record; readonly stream: object }>();
  return {
    park: (sessionId: string, record: Record, stream: object) => {
      if (record.delivered.size === 0) return;
      parked.delete(sessionId);
      parked.set(sessionId, { record, stream });
      if (parked.size > MAX_PARKED_APP_NOTE_RECORDS) parked.delete(parked.keys().next().value!);
    },
    take: (sessionId: string, stream: object) => {
      const entry = parked.get(sessionId);
      if (entry === undefined) return undefined;
      parked.delete(sessionId);
      return { record: entry.record, watched: entry.stream === stream };
    },
    /** A parked record this stream still watches. */
    watched: (sessionId: string, stream: object) => {
      const entry = parked.get(sessionId);
      return entry?.stream === stream ? entry.record : undefined;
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
