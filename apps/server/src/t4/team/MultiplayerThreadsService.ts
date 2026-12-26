import { companyMemberIdFromSubject } from "@t3tools/contracts/auth";
import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TeamMeshError,
  ThreadInboxId,
  ThreadNoteId,
  type TeamPresenceSnapshot,
  type ThreadInboxItem,
  type ThreadPresenceUpdateInput,
  type ThreadPresenceViewer,
  type ThreadSendToTeammateInput,
  type ThreadShareMode,
  type ThreadSharingSetInput,
  type ThreadSharingState,
  type ThreadTeamNote,
  type ThreadTeamNoteAddInput,
} from "@t3tools/contracts/teamMesh";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { base64UrlEncode } from "../../auth/utils.ts";

interface SharingRow {
  readonly thread_id: string;
  readonly mode: string;
  readonly collaborators_json: string;
  readonly updated_at: string;
}

interface NoteRow {
  readonly id: string;
  readonly thread_id: string;
  readonly author_member_id: string | null;
  readonly author_name: string;
  readonly body: string;
  readonly mentions_json: string;
  readonly created_at: string;
}

interface InboxRow {
  readonly id: string;
  readonly thread_id: string;
  readonly thread_title: string;
  readonly from_member_id: string | null;
  readonly from_name: string;
  readonly to_member_id: string | null;
  readonly note: string | null;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

interface PresenceEntry {
  readonly sessionId: string;
  readonly memberId: string | null;
  readonly name: string;
  readonly activeThreadId: ThreadId | null;
  readonly typing: boolean;
  readonly updatedAt: IsoDateTime;
}

const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeStringArray = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const failMesh = (reason: TeamMeshError["reason"], message: string) =>
  new TeamMeshError({ reason, message });

const mapStorageError =
  (message: string) =>
  (cause: unknown): Effect.Effect<never, TeamMeshError> =>
    Effect.logWarning(message, { cause }).pipe(
      Effect.andThen(Effect.fail(failMesh("storage", message))),
    );

const parseShareMode = (raw: string): ThreadShareMode =>
  raw === "team" || raw === "shared" ? raw : "private";

const rowToSharing = (row: SharingRow): ThreadSharingState => ({
  threadId: row.thread_id as ThreadId,
  mode: parseShareMode(row.mode),
  collaboratorMemberIds: Option.getOrElse(decodeStringArray(row.collaborators_json), () => []),
  updatedAt: row.updated_at as IsoDateTime,
});

const rowToNote = (row: NoteRow): ThreadTeamNote => ({
  id: ThreadNoteId.make(row.id),
  threadId: row.thread_id as ThreadId,
  authorMemberId: row.author_member_id,
  authorName: row.author_name,
  body: row.body,
  mentions: Option.getOrElse(decodeStringArray(row.mentions_json), () => []),
  createdAt: row.created_at as IsoDateTime,
});

const rowToInbox = (row: InboxRow): ThreadInboxItem => ({
  id: ThreadInboxId.make(row.id),
  threadId: row.thread_id as ThreadId,
  threadTitle: row.thread_title,
  fromMemberId: row.from_member_id,
  fromName: row.from_name,
  toMemberId: row.to_member_id,
  note: row.note,
  createdAt: row.created_at as IsoDateTime,
  resolvedAt: row.resolved_at as IsoDateTime | null,
});

const buildPresenceSnapshot = (
  entries: ReadonlyMap<string, PresenceEntry>,
): TeamPresenceSnapshot => {
  const byThread: Record<string, Array<ThreadPresenceViewer>> = {};
  const online: Array<TeamPresenceSnapshot["online"][number]> = [];
  for (const entry of entries.values()) {
    online.push({
      sessionId: entry.sessionId,
      memberId: entry.memberId,
      name: entry.name,
      activeThreadId: entry.activeThreadId,
      updatedAt: entry.updatedAt,
    });
    if (entry.activeThreadId !== null) {
      const list = byThread[entry.activeThreadId] ?? [];
      list.push({
        sessionId: entry.sessionId,
        memberId: entry.memberId,
        name: entry.name,
        typing: entry.typing,
        updatedAt: entry.updatedAt,
      });
      byThread[entry.activeThreadId] = list;
    }
  }
  return { byThread, online };
};

export class MultiplayerThreadsService extends Context.Service<
  MultiplayerThreadsService,
  {
    readonly getSharing: (threadId: ThreadId) => Effect.Effect<ThreadSharingState, TeamMeshError>;
    readonly setSharing: (
      input: ThreadSharingSetInput,
    ) => Effect.Effect<ThreadSharingState, TeamMeshError>;
    /** Whether a non-starter teammate is permitted to co-prompt/collaborate on `threadId`. */
    readonly canMemberCollaborate: (threadId: ThreadId, memberId: string) => Effect.Effect<boolean>;

    readonly updatePresence: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: ThreadPresenceUpdateInput,
    ) => Effect.Effect<void>;
    readonly removePresence: (sessionId: string) => Effect.Effect<void>;
    readonly snapshotPresence: Effect.Effect<TeamPresenceSnapshot>;
    readonly subscribePresence: Stream.Stream<TeamPresenceSnapshot>;

    readonly listNotes: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadTeamNote>, TeamMeshError>;
    readonly addNote: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: ThreadTeamNoteAddInput,
    ) => Effect.Effect<ThreadTeamNote, TeamMeshError>;

    readonly sendToTeammate: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: ThreadSendToTeammateInput,
      threadTitle: string,
    ) => Effect.Effect<ThreadInboxItem, TeamMeshError>;
    readonly listInbox: (
      session: EnvironmentAuth.AuthenticatedSession,
    ) => Effect.Effect<ReadonlyArray<ThreadInboxItem>, TeamMeshError>;
    readonly resolveInboxItem: (
      session: EnvironmentAuth.AuthenticatedSession,
      inboxId: ThreadInboxId,
    ) => Effect.Effect<boolean, TeamMeshError>;
  }
>()("t3/t4/team/MultiplayerThreadsService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const presenceRef = yield* Ref.make(new Map<string, PresenceEntry>());
  const presencePubSub = yield* PubSub.unbounded<TeamPresenceSnapshot>();

  const randomId = (prefix: string) =>
    random.randomBytes(10).pipe(
      Effect.orDie,
      Effect.map((bytes) => `${prefix}_${base64UrlEncode(bytes)}`),
    );

  const displayNameOf = (session: EnvironmentAuth.AuthenticatedSession) => {
    const memberId = companyMemberIdFromSubject(session.subject);
    if (memberId === null) return session.clientLabel ?? "Owner";
    return session.clientLabel ?? memberId;
  };

  const getSharing: MultiplayerThreadsService["Service"]["getSharing"] = Effect.fn(
    "MultiplayerThreadsService.getSharing",
  )(function* (threadId) {
    const rows = yield* sql<SharingRow>`
      SELECT * FROM t4_thread_sharing WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not read thread sharing settings.")));
    if (rows[0] !== undefined) return rowToSharing(rows[0]);
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    return {
      threadId,
      mode: "private",
      collaboratorMemberIds: [],
      updatedAt: nowIso,
    };
  });

  const setSharing: MultiplayerThreadsService["Service"]["setSharing"] = Effect.fn(
    "MultiplayerThreadsService.setSharing",
  )(function* (input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const collaborators = [...new Set(input.collaboratorMemberIds ?? [])];
    yield* sql`
      INSERT INTO t4_thread_sharing (thread_id, mode, collaborators_json, updated_at)
      VALUES (${input.threadId}, ${input.mode}, ${encodeStringArray(collaborators)}, ${nowIso})
      ON CONFLICT (thread_id)
      DO UPDATE SET
        mode = excluded.mode,
        collaborators_json = excluded.collaborators_json,
        updated_at = excluded.updated_at
    `.pipe(Effect.catch(mapStorageError("Could not update thread sharing settings.")));
    return {
      threadId: input.threadId,
      mode: input.mode,
      collaboratorMemberIds: collaborators,
      updatedAt: nowIso,
    };
  });

  const canMemberCollaborate: MultiplayerThreadsService["Service"]["canMemberCollaborate"] =
    Effect.fn("MultiplayerThreadsService.canMemberCollaborate")(function* (threadId, memberId) {
      const rows = yield* sql<SharingRow>`
        SELECT * FROM t4_thread_sharing WHERE thread_id = ${threadId} LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      const row = rows[0];
      if (row === undefined) return false;
      const sharing = rowToSharing(row);
      if (sharing.mode === "team") return true;
      if (sharing.mode === "shared") {
        return sharing.collaboratorMemberIds.includes(memberId);
      }
      return false;
    });

  const updatePresence: MultiplayerThreadsService["Service"]["updatePresence"] = Effect.fn(
    "MultiplayerThreadsService.updatePresence",
  )(function* (session, input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const entry: PresenceEntry = {
      sessionId: session.sessionId,
      memberId: companyMemberIdFromSubject(session.subject),
      name: displayNameOf(session),
      activeThreadId: input.threadId,
      typing: input.typing ?? false,
      updatedAt: nowIso,
    };
    const snapshot = yield* Ref.modify(presenceRef, (current) => {
      const next = new Map(current);
      next.set(session.sessionId, entry);
      return [buildPresenceSnapshot(next), next] as const;
    });
    yield* PubSub.publish(presencePubSub, snapshot).pipe(Effect.asVoid);
  });

  const removePresence: MultiplayerThreadsService["Service"]["removePresence"] = Effect.fn(
    "MultiplayerThreadsService.removePresence",
  )(function* (sessionId) {
    const snapshot = yield* Ref.modify(presenceRef, (current) => {
      if (!current.has(sessionId)) return [null, current] as const;
      const next = new Map(current);
      next.delete(sessionId);
      return [buildPresenceSnapshot(next), next] as const;
    });
    if (snapshot !== null) {
      yield* PubSub.publish(presencePubSub, snapshot).pipe(Effect.asVoid);
    }
  });

  const snapshotPresence = Ref.get(presenceRef).pipe(Effect.map(buildPresenceSnapshot));

  const subscribePresence: Stream.Stream<TeamPresenceSnapshot> = Stream.concat(
    Stream.fromEffect(snapshotPresence),
    Stream.fromPubSub(presencePubSub),
  );

  const listNotes: MultiplayerThreadsService["Service"]["listNotes"] = Effect.fn(
    "MultiplayerThreadsService.listNotes",
  )(function* (threadId) {
    const rows = yield* sql<NoteRow>`
      SELECT * FROM t4_thread_notes WHERE thread_id = ${threadId} ORDER BY created_at ASC
    `.pipe(Effect.catch(mapStorageError("Could not load team notes.")));
    return rows.map(rowToNote);
  });

  const addNote: MultiplayerThreadsService["Service"]["addNote"] = Effect.fn(
    "MultiplayerThreadsService.addNote",
  )(function* (session, input) {
    const id = ThreadNoteId.make(yield* randomId("note"));
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const authorMemberId = companyMemberIdFromSubject(session.subject);
    const authorName = displayNameOf(session);
    const mentions = [...new Set(input.mentions ?? [])];
    yield* sql`
      INSERT INTO t4_thread_notes (
        id, thread_id, author_member_id, author_name, body, mentions_json, created_at
      ) VALUES (
        ${id}, ${input.threadId}, ${authorMemberId}, ${authorName},
        ${input.body}, ${encodeStringArray(mentions)}, ${nowIso}
      )
    `.pipe(Effect.catch(mapStorageError("Could not save team note.")));
    return {
      id,
      threadId: input.threadId,
      authorMemberId,
      authorName,
      body: input.body,
      mentions,
      createdAt: nowIso,
    };
  });

  const sendToTeammate: MultiplayerThreadsService["Service"]["sendToTeammate"] = Effect.fn(
    "MultiplayerThreadsService.sendToTeammate",
  )(function* (session, input, threadTitle) {
    // Automatically grant collaborator access so the recipient can co-prompt immediately.
    if (input.grantCollaborator !== false && input.toMemberId !== null) {
      const current = yield* getSharing(input.threadId);
      if (current.mode === "private") {
        yield* setSharing({
          threadId: input.threadId,
          mode: "shared",
          collaboratorMemberIds: [...current.collaboratorMemberIds, input.toMemberId],
        });
      } else if (
        current.mode === "shared" &&
        !current.collaboratorMemberIds.includes(input.toMemberId)
      ) {
        yield* setSharing({
          threadId: input.threadId,
          mode: "shared",
          collaboratorMemberIds: [...current.collaboratorMemberIds, input.toMemberId],
        });
      }
    }

    const id = ThreadInboxId.make(yield* randomId("inbox"));
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const fromMemberId = companyMemberIdFromSubject(session.subject);
    const fromName = displayNameOf(session);
    const note = input.note?.trim() || null;

    yield* sql`
      INSERT INTO t4_thread_inbox (
        id, thread_id, thread_title, from_member_id, from_name,
        to_member_id, note, created_at, resolved_at
      ) VALUES (
        ${id}, ${input.threadId}, ${threadTitle}, ${fromMemberId}, ${fromName},
        ${input.toMemberId}, ${note}, ${nowIso}, NULL
      )
    `.pipe(Effect.catch(mapStorageError("Could not send thread to teammate.")));

    return {
      id,
      threadId: input.threadId,
      threadTitle,
      fromMemberId,
      fromName,
      toMemberId: input.toMemberId,
      note,
      createdAt: nowIso,
      resolvedAt: null,
    };
  });

  const listInbox: MultiplayerThreadsService["Service"]["listInbox"] = Effect.fn(
    "MultiplayerThreadsService.listInbox",
  )(function* (session) {
    const memberId = companyMemberIdFromSubject(session.subject);
    const rows =
      memberId === null
        ? yield* sql<InboxRow>`
            SELECT * FROM t4_thread_inbox
            WHERE to_member_id IS NULL AND resolved_at IS NULL
            ORDER BY created_at DESC LIMIT 100
          `.pipe(Effect.catch(mapStorageError("Could not load thread inbox.")))
        : yield* sql<InboxRow>`
            SELECT * FROM t4_thread_inbox
            WHERE to_member_id = ${memberId} AND resolved_at IS NULL
            ORDER BY created_at DESC LIMIT 100
          `.pipe(Effect.catch(mapStorageError("Could not load thread inbox.")));
    return rows.map(rowToInbox);
  });

  const resolveInboxItem: MultiplayerThreadsService["Service"]["resolveInboxItem"] = Effect.fn(
    "MultiplayerThreadsService.resolveInboxItem",
  )(function* (session, inboxId) {
    const memberId = companyMemberIdFromSubject(session.subject);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows =
      memberId === null
        ? yield* sql<{ readonly id: string }>`
            UPDATE t4_thread_inbox SET resolved_at = ${nowIso}
            WHERE id = ${inboxId} AND resolved_at IS NULL
            RETURNING id
          `.pipe(Effect.catch(mapStorageError("Could not resolve inbox item.")))
        : yield* sql<{ readonly id: string }>`
            UPDATE t4_thread_inbox SET resolved_at = ${nowIso}
            WHERE id = ${inboxId} AND to_member_id = ${memberId} AND resolved_at IS NULL
            RETURNING id
          `.pipe(Effect.catch(mapStorageError("Could not resolve inbox item.")));
    return rows.length > 0;
  });

  return MultiplayerThreadsService.of({
    getSharing,
    setSharing,
    canMemberCollaborate,
    updatePresence,
    removePresence,
    snapshotPresence,
    subscribePresence,
    listNotes,
    addNote,
    sendToTeammate,
    listInbox,
    resolveInboxItem,
  });
});

export const layer = Layer.effect(MultiplayerThreadsService, make);
