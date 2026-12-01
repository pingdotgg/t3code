import {
  KinAgentId,
  KinChatId,
  KinOrgId,
  KinWakeupId,
  ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { SessionDefinitions } from "../sessionDefinitions.ts";
import { SavedRoster } from "../../host/sessionRoster.ts";

export type ForkBriefing = {
  readonly carriedText: string;
  readonly fullText: string;
  readonly onFresh: Effect.Effect<void>;
};

type DisposableLaunch = {
  source: string | undefined;
  readonly briefing: ForkBriefing | undefined;
};

type PreparedContext = {
  readonly standing?: string;
  readonly delta?: string;
};

const SessionSnapshot = Schema.Struct({
  sections: Schema.Record(Schema.String, Schema.String),
  standing: Schema.optionalKey(Schema.String),
  audience: Schema.optionalKey(Schema.String),
  seen: Schema.optionalKey(SessionDefinitions),
  roster: Schema.optionalKey(SavedRoster),
  index: Schema.String,
  chatSeq: Schema.Finite,
  chatChangeSeq: Schema.Finite,
  heldChatChanges: Schema.Array(Schema.Finite),
});
export type SessionSnapshot = typeof SessionSnapshot.Type;
const SnapshotJson = Schema.fromJsonString(SessionSnapshot);
const decodeSnapshot = Schema.decodeUnknownOption(SnapshotJson);
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);

export interface SessionKey {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly threadId: ThreadId;
}
export interface SeenSession extends SessionKey, SessionSnapshot {
  readonly chatId: KinChatId;
  readonly wakeupId: KinWakeupId;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeSessionId: string;
  readonly transcriptPath: string | null;
  readonly compactionStartedAt: number | null;
  readonly summary: string | null;
  readonly summaryAt: number | null;
}

const previousSession = Effect.fn("KinSessionContext.previous")(
  function* (key: SessionKey | (Omit<SessionKey, "threadId"> & { readonly chatId: KinChatId })) {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<
      Omit<SeenSession, "orgId" | "agentId" | keyof SessionSnapshot> & { snapshot: string }
    >`
    SELECT thread_id AS "threadId", chat_id AS "chatId", wakeup_id AS "wakeupId", provider_thread_id AS "providerThreadId",
      native_session_id AS "nativeSessionId", transcript_path AS "transcriptPath",
      compaction_started_at AS "compactionStartedAt", summary, summary_at AS "summaryAt",
      snapshot_json AS snapshot
    FROM kin_session_seen WHERE org_id = ${key.orgId} AND agent_id = ${key.agentId}
      AND ${"threadId" in key ? sql`thread_id = ${key.threadId}` : sql`chat_id = ${key.chatId}`}`;
    if (row === undefined) return undefined;
    const { snapshot, ...owned } = row;
    const content = decodeSnapshot(snapshot);
    return Option.isNone(content) ? undefined : { ...key, ...owned, ...content.value };
  },
  Effect.orElseSucceed(() => undefined),
);

type Saved = Omit<
  SeenSession,
  "summary" | "summaryAt" | "compactionStartedAt" | keyof SessionSnapshot
>;

export class KinSessionFileProbe extends Context.Service<
  KinSessionFileProbe,
  { readonly present: (session: SeenSession) => Effect.Effect<boolean> }
>()("t3/kin/lead/turn/sessionContext/KinSessionFileProbe") {}

const make = Effect.gen(function* () {
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const probe = yield* Effect.serviceOption(KinSessionFileProbe);
  const path = yield* Effect.serviceOption(Path.Path);
  const contexts = new Map<ThreadId, PreparedContext>();
  const disposables = new Map<ThreadId, DisposableLaunch>();
  const locks = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; users: number }>();
  const withMaintenance = <A, E, R>(thread: ThreadId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = locks.get(thread) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
        entry.users++;
        locks.set(thread, entry);
        return entry;
      }),
      ({ lock }) => lock.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) locks.delete(thread);
        }),
    );
  const projects = new Map<ThreadId, string>();
  const transcript = Effect.fn("KinSessionContext.transcript")(function* (
    thread: ThreadId,
    id: string,
  ) {
    const root = projects.get(thread);
    if (
      root === undefined ||
      Option.isNone(fs) ||
      Option.isNone(path) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
    )
      return null;
    const client = fs.value;
    // The SDK omits the path in some hook events. The native id fixes the filename, not the cwd slug.
    const dirs = yield* client.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const dir of dirs) {
      const file = path.value.join(root, dir, `${id}.jsonl`);
      const found = yield* client.stat(file).pipe(Effect.option);
      if (Option.isSome(found) && found.value.type === "File" && Number(found.value.size) > 0)
        return file;
    }
    return null;
  });
  return {
    withMaintenance,
    forThread: (thread: ThreadId) => contexts.get(thread),
    registerDisposable: (thread: ThreadId, fork?: ForkBriefing & { readonly source: string }) => {
      if (fork === undefined) disposables.set(thread, { source: undefined, briefing: undefined });
      else {
        const { source, ...briefing } = fork;
        disposables.set(thread, { source, briefing });
      }
    },
    disposable: (thread: ThreadId): Readonly<DisposableLaunch> | undefined =>
      disposables.get(thread),
    takeForkSource: (thread: ThreadId) => {
      const launch = disposables.get(thread);
      if (launch === undefined) return undefined;
      const source = launch.source;
      launch.source = undefined;
      return source;
    },
    trackConfig: (thread: ThreadId, root: string) => projects.set(thread, root),
    present: (session: SeenSession) => {
      if (Option.isSome(probe)) return probe.value.present(session);
      if (Option.isNone(fs) || session.transcriptPath === null) return Effect.succeed(false);
      return fs.value.stat(session.transcriptPath).pipe(
        Effect.map((info) => info.type === "File" && Number(info.size) > 0),
        Effect.orElseSucceed(() => false),
      );
    },
    previous: previousSession,
    take: (thread: ThreadId) => {
      const context = contexts.get(thread);
      if (context?.delta === undefined) return undefined;
      if (context.standing === undefined) contexts.delete(thread);
      else contexts.set(thread, { standing: context.standing });
      return context.delta;
    },
    remember: Effect.fn("KinSessionContext.remember")(function* (
      session: Omit<Saved, "transcriptPath">,
      snapshot: SessionSnapshot,
    ) {
      const sql = yield* SqlClient.SqlClient;
      const prior = yield* previousSession(session);
      const file =
        prior?.nativeSessionId === session.nativeSessionId && prior.transcriptPath !== null
          ? prior.transcriptPath
          : yield* transcript(session.threadId, session.nativeSessionId);
      const json = yield* encodeSnapshot(snapshot);
      yield* sql`INSERT INTO kin_session_seen (org_id, agent_id, thread_id, chat_id, wakeup_id,
          provider_thread_id, native_session_id, transcript_path, snapshot_json)
        VALUES (${session.orgId}, ${session.agentId}, ${session.threadId}, ${session.chatId},
          ${session.wakeupId}, ${session.providerThreadId}, ${session.nativeSessionId}, ${file}, ${json})
        ON CONFLICT (org_id, agent_id, chat_id) DO UPDATE SET
          thread_id = excluded.thread_id, wakeup_id = excluded.wakeup_id,
          provider_thread_id = excluded.provider_thread_id, native_session_id = excluded.native_session_id,
          transcript_path = COALESCE(excluded.transcript_path,
            CASE WHEN native_session_id = excluded.native_session_id THEN transcript_path END),
          snapshot_json = excluded.snapshot_json, compaction_started_at = NULL, summary = NULL,
          summary_at = NULL, compaction_usage = NULL`;
    }),
    forget: Effect.fn("KinSessionContext.forget")(
      function* (thread: ThreadId) {
        contexts.delete(thread);
        disposables.delete(thread);
        projects.delete(thread);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM kin_session_seen WHERE thread_id = ${thread}`;
      },
      Effect.catch(() => Effect.logWarning("Kin could not forget a session snapshot")),
    ),
    set: Effect.fn("KinSessionContext.set")(function (
      thread: ThreadId,
      context: PreparedContext | undefined,
    ) {
      return Effect.sync(() => {
        if (context === undefined) contexts.delete(thread);
        else contexts.set(thread, context);
      });
    }),
  };
});

export class KinSessionContext extends Context.Service<
  KinSessionContext,
  Effect.Success<typeof make>
>()("t3/kin/lead/turn/sessionContext/KinSessionContext") {
  static readonly layer = Layer.effect(KinSessionContext, make);
}
