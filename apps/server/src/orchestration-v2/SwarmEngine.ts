import {
  OrchestratorMcpFailure,
  Swarm,
  SwarmPeer,
  SwarmMessage,
  type SwarmManage,
  type SwarmRead,
  type SwarmPost,
  type SwarmDetails,
  type SwarmStranded,
  type SwarmSummary,
  type ThreadId,
  type ProjectId,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { alerts, mentions, resolveDelivery, totals, wakeText } from "./SwarmBoard.ts";
import type { SwarmRequest } from "../peer/SwarmLink.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";

export type Actor = McpThreadInvocationScope | "user" | { linked: SwarmPeer };
export type Snapshot = Pick<SwarmPeer, "worktreePath" | "branch" | "tokens" | "quota"> & {
  busy: boolean;
  failure: string | null;
  runId: string | null;
  updatedAt: number;
};
type Operation<A> = Effect.Effect<A, OrchestratorMcpFailure>;
export interface Host {
  here: EnvironmentId;
  base: (
    scope: McpThreadInvocationScope,
    branch: string | undefined,
  ) => Operation<Pick<Swarm, "projectId" | "baseBranch" | "baseCommit">>;
  launch: (
    scope: McpThreadInvocationScope,
    swarm: Swarm,
    input: SwarmManage & { name: string; brief: string },
    from: SwarmPeer | undefined,
  ) => Operation<
    Pick<
      SwarmPeer,
      | "threadId"
      | "environmentId"
      | "model"
      | "providerInstanceId"
      | "options"
      | "branch"
      | "worktreePath"
    >
  >;
  snapshot: (s: Swarm, p: SwarmPeer) => Operation<Snapshot>;
  isBusy: (s: Swarm, p: SwarmPeer | undefined) => Operation<boolean>;
  send: (
    s: Swarm,
    p: SwarmPeer | undefined,
    text: string,
    key: string,
    mode: "queue" | "steer",
  ) => Operation<void>;
  stop: (s: Swarm, p: SwarmPeer) => Operation<void>;
  inspect: (s: Swarm, p: SwarmPeer) => Operation<SwarmStranded>;
  remove: (s: Swarm, p: SwarmPeer, force: boolean) => Operation<void>;
}
export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const dbFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Swarm storage operation failed.",
  });
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeSwarm = Schema.decodeUnknownEffect(Schema.fromJsonString(Swarm));
const decodePeer = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmPeer));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmMessage));
export const SwarmReply = Schema.Struct({
  id: Schema.String,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});
export type SwarmReply = typeof SwarmReply.Type;
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmReply));
const decodeWake = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      key: Schema.String,
      text: Schema.String,
      through: Schema.Number,
      offset: Schema.Number,
    }),
  ),
);
type Row = { payload: string };
type PeerRow = Row & {
  activity: number;
  warned: number;
  last_failure: string | null;
  worktree_removed: number;
  read_seq: number;
};
type Group = Row & { activity: number; warned: number };
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const unavailable = { status: "unavailable", input: 0, output: 0, total: 0 } as const;

export const makeEngine = Effect.fn("SwarmEngine.make")(function* (host: Host) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<{ swarmId: string | null }>();
  const locks = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  const lock = (id: string) => {
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const entry = locks.get(id) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
        entry.users++;
        locks.set(id, entry);
        return entry.gate
          .withPermits(1)(effect)
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (--entry.users === 0) locks.delete(id);
              }),
            ),
          );
      });
  };
  const notify = (id: string) => PubSub.publish(changes, { swarmId: id });
  const list = Effect.fn("Swarm.list")(function* (projectId: ProjectId | undefined) {
    // Without its coordinator's thread a swarm has nowhere to show, and its agents stand alone.
    const rows = yield* sql<Row & { id: string }>`SELECT s.id, s.payload FROM message_swarms s
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=s.coordinator
      WHERE t.deleted_at IS NULL ${projectId ? sql`AND s.project_id=${projectId}` : sql``}
      ORDER BY s.rowid DESC`;
    const peers = Map.groupBy(
      yield* sql<{ swarmId: string } & SwarmSummary["peers"][number]>`SELECT
        swarm_id AS "swarmId", name, thread_id AS "threadId",
        json_extract(payload,'$.environmentId') AS "environmentId",
        json_extract(payload,'$.state') AS state FROM swarm_peers ORDER BY rowid`,
      (peer) => peer.swarmId,
    );
    return yield* Effect.forEach(rows, (row) =>
      decodeSwarm(row.payload).pipe(
        Effect.map((swarm): SwarmSummary => ({
          ...swarm,
          peers: (peers.get(row.id) ?? []).map(({ swarmId: _, ...peer }) => peer),
        })),
      ),
    );
  }, Effect.mapError(dbFailure));
  const load = Effect.fn("Swarm.load")(function* (id: string) {
    const [row] =
      yield* sql<Group>`SELECT payload,activity,warned FROM message_swarms WHERE id=${id}`.pipe(
        Effect.mapError(dbFailure),
      );
    if (!row) return yield* invalid("Unknown swarm.");
    return { swarm: yield* decodeSwarm(row.payload).pipe(Effect.mapError(dbFailure)), row };
  });
  const members = Effect.fn("Swarm.members")(function* (id: string) {
    const rows =
      yield* sql<PeerRow>`SELECT p.*,i.read_seq FROM swarm_peers p JOIN swarm_inbox i USING(swarm_id,name) WHERE swarm_id=${id} ORDER BY p.rowid`;
    return yield* Effect.forEach(rows, (row) =>
      decodePeer(row.payload).pipe(
        Effect.map((peer) => ({ peer: { ...peer, lastReadSeq: row.read_seq }, row })),
      ),
    );
  }, Effect.mapError(dbFailure));
  const save = Effect.fn("Swarm.save")(function* (peer: SwarmPeer) {
    yield* sql`UPDATE swarm_peers SET payload=${encode(peer)} WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
  }, Effect.mapError(dbFailure));
  const caller = Effect.fn("Swarm.caller")(function* (s: Swarm, actor: Actor) {
    if (actor === "user") return "user";
    if ("linked" in actor) {
      const p = actor.linked;
      if (
        s.swarmId !== p.swarmId ||
        !(yield* members(s.swarmId)).some(
          (m) => m.peer.threadId === p.threadId && m.peer.state !== "killed",
        )
      )
        return yield* invalid("Unknown linked member.");
      return p.name;
    }
    if (s.coordinatorThreadId === actor.thread.threadId) return "coordinator";
    const member = (yield* members(s.swarmId)).find(
      ({ peer }) =>
        peer.threadId === actor.thread.threadId &&
        peer.environmentId === actor.environmentId &&
        peer.state !== "killed",
    );
    if (!member) return yield* invalid("This thread is not a live member of this swarm.");
    return member.peer.name;
  });
  const latest = Effect.fn("Swarm.latest")(function* (id: string) {
    const [row] = yield* sql<{
      seq: number;
    }>`SELECT COALESCE(MAX(seq),0) AS seq FROM swarm_messages WHERE swarm_id=${id}`;
    return row!.seq;
  }, Effect.mapError(dbFailure));
  const details = Effect.fn("Swarm.details")(function* (
    id: string,
  ): Effect.fn.Return<SwarmDetails, OrchestratorMcpFailure> {
    const { swarm } = yield* load(id);
    const peers = (yield* members(id)).map((m) => m.peer);
    return { swarm, peers, tokens: totals(peers), latestSeq: yield* latest(id) };
  });
  const append = Effect.fn("Swarm.append")(
    function* (
      s: Swarm,
      input: Pick<SwarmMessage, "author" | "kind" | "text" | "attachments"> &
        Pick<SwarmPost, "wake" | "steer">,
      alert = false,
    ) {
      const id = s.swarmId;
      const live =
        input.wake?.length || input.steer?.length
          ? yield* sql<{ name: string }>`SELECT name FROM swarm_peers WHERE swarm_id=${id}
            AND json_extract(payload,'$.state')!='killed' ORDER BY rowid`
          : [];
      // The watchdog speaks under the coordinator's name but originates on the server.
      const sender = alert && input.kind === "system" ? undefined : input.author;
      const message = {
        ...input,
        mentions: mentions(input.text),
        ...resolveDelivery(
          live.map((p) => p.name),
          sender,
          input.wake,
          input.steer,
        ),
        swarmId: id,
        id: yield* random.uuidV4(),
        createdAt: yield* now,
        seq: (yield* latest(id)) + 1,
      } satisfies SwarmMessage;
      yield* sql`INSERT INTO swarm_messages VALUES (${id},${message.seq},${message.id},${encode(message)})`;
      if (!alert)
        yield* sql`UPDATE message_swarms SET activity=${yield* Clock.currentTimeMillis},warned=0 WHERE id=${id}`;
      if (message.wake.length || message.steer.length) {
        yield* sql`UPDATE swarm_inbox SET pending=${message.seq},
          steer_seq=CASE WHEN name IN (SELECT value FROM json_each(${encode(message.steer)}))
            THEN ${message.seq} ELSE steer_seq END
          WHERE swarm_id=${id} AND name IN (SELECT value FROM json_each(${encode([...message.wake, ...message.steer])}))`;
      }
      return message;
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
  );
  const page = Effect.fn("Swarm.page")(function* ({
    swarmId,
    afterSeq = 0,
    limit = 50,
  }: SwarmRead) {
    const rows =
      yield* sql<Row>`SELECT payload FROM swarm_messages WHERE swarm_id=${swarmId} AND seq>${afterSeq} ORDER BY seq LIMIT ${limit}`;
    const messages = yield* Effect.forEach(rows, (row) => decodeMessage(row.payload));
    const nextSeq = messages.at(-1)?.seq ?? afterSeq;
    return { messages, nextSeq, hasMore: (yield* latest(swarmId)) > nextSeq };
  }, Effect.mapError(dbFailure));
  const readBoard = Effect.fn("Swarm.readBoard")(function* (
    s: Swarm,
    actor: Actor,
    input: SwarmRead,
  ) {
    const name = yield* caller(s, actor);
    const [row] = yield* sql<{
      read_seq: number;
    }>`SELECT read_seq FROM swarm_inbox WHERE swarm_id=${input.swarmId} AND name=${name}`.pipe(
      Effect.mapError(dbFailure),
    );
    const result = yield* page({ ...input, afterSeq: input.afterSeq ?? row?.read_seq ?? 0 });
    if (row && result.messages.length && result.nextSeq > row.read_seq) {
      yield* sql`UPDATE swarm_inbox SET read_seq=${result.nextSeq},wake_offset=0,outgoing=NULL,retry_at=0,
          steer_seq=CASE WHEN steer_seq<=${result.nextSeq} THEN 0 ELSE steer_seq END,
          pending=CASE WHEN pending<=${result.nextSeq} THEN 0 ELSE pending END
          WHERE swarm_id=${input.swarmId} AND name=${name}`.pipe(Effect.mapError(dbFailure));
    }
    return result;
  });
  const read = Effect.fn("Swarm.read")(
    function* (actor: Actor, input: SwarmRead) {
      const { swarm } = yield* load(input.swarmId);
      const result = yield* readBoard(swarm, actor, input);
      if (result.messages.length) yield* notify(input.swarmId);
      return result;
    },
    (effect, _, input) => lock(input.swarmId)(effect),
  );
  const report = Effect.fn("Swarm.report")(
    function* (s: Swarm, p: SwarmPeer, error: string, runId: string | null) {
      const targets = alerts(p);
      yield* save({ ...p, state: "error", lastError: error });
      yield* sql`UPDATE swarm_peers SET last_failure=${runId} WHERE thread_id=${p.threadId}`;
      yield* append(s, {
        author: p.name,
        wake: targets,
        kind: "error",
        text: `${targets.map((t) => "@" + t).join(" ")} ${p.name} failed on ${p.providerInstanceId} (${p.model}, ${p.environmentId}): ${error}`,
      });
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
  );
  const drain = Effect.fn("Swarm.drain")(function* (s: Swarm) {
    const id = s.swarmId;
    const peers = (yield* members(id)).map((m) => m.peer);
    const attempted = new Set<string>();
    // A dispatch failure can itself enqueue a wake for another recipient.
    while (true) {
      const pending = yield* sql<{
        name: string;
        read_seq: number;
        pending: number;
        steer_seq: number;
        wake_offset: number;
        retry_at: number;
        outgoing: string | null;
      }>`SELECT name, read_seq, pending, steer_seq, wake_offset, retry_at, outgoing FROM swarm_inbox
         WHERE swarm_id=${id} AND pending>read_seq AND retry_at<=${yield* Clock.currentTimeMillis}`.pipe(
        Effect.mapError(dbFailure),
      );
      let again = false;
      for (const row of pending) {
        const p = peers.find((peer) => peer.name === row.name);
        const steering = row.steer_seq > row.read_seq;
        if (attempted.has(row.name) || p?.state === "killed") continue;
        attempted.add(row.name);
        const busy = yield* host.isBusy(s, p).pipe(Effect.result);
        if (busy._tag === "Success" && busy.success && !steering) continue;
        // Keep the command id and exact excerpt together across uncertain transport outcomes.
        let wake;
        if (row.outgoing !== null)
          wake = yield* decodeWake(row.outgoing).pipe(Effect.mapError(dbFailure));
        else {
          const delta = yield* page({ swarmId: id, afterSeq: row.read_seq });
          // A retried or paged steer must leave later wakes for the end of the turn.
          const midTurn = steering && (busy._tag === "Failure" || busy.success);
          const rows = midTurn
            ? delta.messages.filter((m) => m.seq <= row.steer_seq)
            : delta.messages;
          const more = midTurn ? delta.nextSeq < row.steer_seq : delta.hasMore;
          wake = {
            ...wakeText(id, row.name, rows, more, row.wake_offset),
            key: `swarm:${id}:${row.name}:${row.pending}:${row.read_seq}:${row.wake_offset}`,
          };
          yield* sql`UPDATE swarm_inbox SET outgoing=${encode(wake)} WHERE swarm_id=${id} AND name=${row.name}`.pipe(
            Effect.mapError(dbFailure),
          );
        }
        const outcome =
          busy._tag === "Failure"
            ? busy
            : yield* host
                .send(s, p, wake.text, wake.key, steering && busy.success ? "steer" : "queue")
                .pipe(Effect.result);
        if (outcome._tag === "Failure") {
          yield* sql`UPDATE swarm_inbox SET retry_at=${(yield* Clock.currentTimeMillis) + 10_000} WHERE swarm_id=${id} AND name=${row.name}`.pipe(
            Effect.mapError(dbFailure),
          );
          // Only the first failure belongs on the board. A delivery error is not new activity.
          if (row.retry_at !== 0) continue;
          if (p) {
            yield* report(s, p, outcome.failure.message, null);
            again = true;
          } else
            yield* append(
              s,
              {
                kind: "error",
                author: "coordinator",
                text: outcome.failure.message,
              },
              true,
            );
          continue;
        }
        const { through, offset } = wake;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (p) {
                yield* save({ ...p, state: "working", lastError: null });
                yield* sql`UPDATE swarm_peers SET activity=${yield* Clock.currentTimeMillis},warned=0 WHERE thread_id=${p.threadId}`;
              }
              yield* sql`UPDATE swarm_inbox SET pending=CASE WHEN pending<=${through} THEN 0 ELSE pending END,
            steer_seq=CASE WHEN steer_seq<=${through} THEN 0 ELSE steer_seq END,
            read_seq=${through},wake_offset=${offset},outgoing=NULL,retry_at=0
            WHERE swarm_id=${id} AND name=${row.name}`;
            }),
          )
          .pipe(Effect.mapError(dbFailure));
      }
      if (!again) break;
    }
    yield* notify(id);
  });
  const recordPost = Effect.fn("Swarm.recordPost")(function* (
    swarm: Swarm,
    actor: Actor,
    input: SwarmPost,
  ) {
    if (swarm.status === "settled") return yield* invalid("This swarm is settled.");
    const author = yield* caller(swarm, actor);
    return yield* append(swarm, {
      author,
      kind: "message",
      text: input.text,
      wake: input.wake,
      steer: input.steer,
      attachments: input.attachments,
    });
  });
  const post = Effect.fn("Swarm.post")(
    function* (actor: Actor, input: SwarmPost) {
      const { swarm } = yield* load(input.swarmId);
      const message = yield* recordPost(swarm, actor, input);
      // Waking its recipients can take seconds, and whoever watches should see the message meanwhile.
      yield* notify(input.swarmId);
      yield* drain(swarm);
      return message;
    },
    (effect, _, input) => lock(input.swarmId)(effect),
  );

  // A link offers only its oldest request until the matching reply reaches it.
  const lastReply = Effect.fn("Swarm.lastReply")(function* (peer: SwarmPeer) {
    const [row] = yield* sql<{
      linked_reply: string | null;
    }>`SELECT linked_reply FROM swarm_inbox WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
    return row?.linked_reply ? yield* decodeReply(row.linked_reply) : undefined;
  }, Effect.mapError(dbFailure));
  const acknowledge = Effect.fn("Swarm.acknowledge")(function* (peer: SwarmPeer, id: string) {
    yield* sql`UPDATE swarm_inbox SET linked_reply=NULL WHERE swarm_id=${peer.swarmId} AND name=${peer.name} AND json_extract(linked_reply,'$.id')=${id}`;
  }, Effect.mapError(dbFailure));
  const linkedRequest = Effect.fn("Swarm.linkedRequest")(
    function* (
      peer: SwarmPeer,
      { id, command }: SwarmRequest,
    ): Effect.fn.Return<SwarmReply, OrchestratorMcpFailure> {
      const previous = yield* lastReply(peer);
      if (previous?.id === id) return previous;
      const { swarm } = yield* load(peer.swarmId);
      const actor = { linked: peer };
      const process = Effect.gen(function* () {
        if (command.input.swarmId !== swarm.swarmId)
          return yield* invalid("Unknown linked member.");
        if (command.type === "post") return yield* recordPost(swarm, actor, command.input);
        if (command.type === "read") return yield* readBoard(swarm, actor, command.input);
        yield* caller(swarm, actor);
        return yield* details(swarm.swarmId);
      });
      // The cursor or board write and its response must survive an owner restart together.
      const reply = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const result = yield* Effect.result(sql.withTransaction(process));
            const response =
              result._tag === "Failure"
                ? { id, error: result.failure.message }
                : { id, result: result.success };
            yield* sql`UPDATE swarm_inbox SET linked_reply=${encode(response)} WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
            return response;
          }),
        )
        .pipe(Effect.mapError(dbFailure));
      if (command.type === "post") yield* drain(swarm);
      else if (command.type === "read") yield* notify(swarm.swarmId);
      return reply;
    },
    (effect, peer, _request) => lock(peer.swarmId)(effect),
  );

  const refresh = Effect.fn("Swarm.refresh")(function* (s: Swarm, peer: SwarmPeer, row: PeerRow) {
    const info = yield* host.snapshot(s, peer);
    const { worktreePath, branch, tokens, quota, busy, failure, runId, updatedAt } = info;
    const changed = {
      ...peer,
      tokens,
      quota,
      worktreePath: row.worktree_removed ? null : (peer.worktreePath ?? worktreePath),
      branch: peer.branch ?? branch,
    };
    if (updatedAt > row.activity)
      yield* sql`UPDATE swarm_peers SET activity=${updatedAt},warned=0 WHERE thread_id=${peer.threadId}`.pipe(
        Effect.mapError(dbFailure),
      );
    if (peer.state !== "killed" && failure && runId !== row.last_failure) {
      yield* report(s, changed, failure, runId);
    } else {
      const state =
        peer.state === "killed"
          ? "killed"
          : busy
            ? "working"
            : failure || peer.state === "error"
              ? "error"
              : "waiting";
      yield* save({ ...changed, state, lastError: state === "error" ? peer.lastError : null });
    }
  });
  const reconcile = Effect.fn("Swarm.reconcile")(
    function* (id: string, threadId: ThreadId | undefined) {
      const { swarm } = yield* load(id);
      if (swarm.status === "settled") return;
      for (const { peer, row } of yield* members(id)) {
        if (threadId && peer.threadId !== threadId) continue;
        yield* refresh(swarm, peer, row);
      }
      yield* drain(swarm);
    },
    (effect, id, _threadId) => lock(id)(effect),
  );
  const checkStall = Effect.fn("Swarm.checkStall")(
    function* (id: string) {
      const { swarm: s, row: group } = yield* load(id);
      const timeout = s.stallTimeoutSeconds;
      if (s.status === "settled" || !timeout) return;
      const time = yield* Clock.currentTimeMillis;
      const working = (yield* members(id)).filter((m) => m.peer.state === "working");
      const stalled = (row: { activity: number; warned: number }) =>
        !row.warned && time - row.activity >= timeout * 1000;
      const warn = Effect.fn("Swarm.warn")(
        function* (activity: number, p?: SwarmPeer) {
          const targets = p ? alerts(p) : ["coordinator"];
          const detail = p
            ? `${p.name} is working without new run activity`
            : "No peers are working and the board has been quiet";
          yield* append(
            s,
            {
              kind: "system",
              author: "coordinator",
              wake: targets,
              text: `${targets.map((t) => "@" + t).join(" ")} ${detail} for ${Math.floor((time - activity) / 1000)} seconds. stallTimeoutSeconds=${timeout}. 0 disables stall alerts.`,
            },
            true,
          );
          if (p) yield* sql`UPDATE swarm_peers SET warned=1 WHERE thread_id=${p.threadId}`;
          else yield* sql`UPDATE message_swarms SET warned=1 WHERE id=${id}`;
        },
        (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
      );
      const hung = working.filter((m) => stalled(m.row));
      if (!working.length && stalled(group)) yield* warn(group.activity);
      else if (!hung.length) return;
      for (const { peer, row } of hung) yield* warn(row.activity, peer);
      yield* drain(s);
    },
    (effect, id) => lock(id)(effect),
  );
  const active = Effect.fn("Swarm.active")(function* () {
    return yield* sql<{ id: string }>`SELECT id FROM message_swarms WHERE status='active'`;
  }, Effect.mapError(dbFailure));
  const activity = Effect.fn("Swarm.activity")(function* (threadId: ThreadId, at: number) {
    yield* sql`UPDATE swarm_peers SET activity=${at},warned=0 WHERE thread_id=${threadId} AND activity<${at}`;
  }, Effect.mapError(dbFailure));
  const retry = Effect.fn("Swarm.retry")(
    function* (id: string) {
      const { swarm } = yield* load(id);
      if (swarm.status === "active") yield* drain(swarm);
    },
    (effect, id) => lock(id)(effect),
  );
  const tick = Effect.fn("Swarm.tick")(function* () {
    const time = yield* Clock.currentTimeMillis;
    const ready = yield* sql<{ id: string }>`
      SELECT DISTINCT i.swarm_id AS id FROM swarm_inbox i
      JOIN message_swarms s ON s.id=i.swarm_id
      LEFT JOIN swarm_peers p ON p.swarm_id=i.swarm_id AND p.name=i.name
      WHERE s.status='active' AND i.pending>i.read_seq AND i.retry_at<=${time}
        AND (p.name IS NULL OR json_extract(p.payload,'$.state') IN ('waiting','error')
          OR (i.steer_seq>i.read_seq AND json_extract(p.payload,'$.state')='working'))`.pipe(
      Effect.mapError(dbFailure),
    );
    for (const { id } of ready) yield* retry(id);
    const due = yield* sql<{ id: string }>`
      SELECT id FROM message_swarms AS s
      WHERE status='active' AND json_extract(payload,'$.stallTimeoutSeconds')>0
        AND (
          (warned=0 AND activity+1000*json_extract(payload,'$.stallTimeoutSeconds')<=${time}
            AND NOT EXISTS (SELECT 1 FROM swarm_peers p WHERE p.swarm_id=s.id AND json_extract(p.payload,'$.state')='working'))
          OR EXISTS (SELECT 1 FROM swarm_peers p WHERE p.swarm_id=s.id AND p.warned=0
            AND json_extract(p.payload,'$.state')='working'
            AND p.activity+1000*json_extract(s.payload,'$.stallTimeoutSeconds')<=${time})
        )`.pipe(Effect.mapError(dbFailure));
    for (const { id } of due) yield* checkStall(id);
  });
  const create = Effect.fn("Swarm.create")(function* (
    scope: McpThreadInvocationScope,
    input: SwarmManage,
  ) {
    if (!input.title) return yield* invalid("Create requires title.");
    const base = yield* host.base(scope, input.baseBranch);
    const id = yield* random.uuidV4();
    const s: Swarm = {
      ...base,
      swarmId: id,
      coordinatorThreadId: scope.thread.threadId,
      title: input.title,
      goal: input.goal,
      status: "active",
      createdAt: yield* now,
      settledAt: null,
      stallTimeoutSeconds: input.stallTimeoutSeconds ?? 600,
    };
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO message_swarms(id,project_id,coordinator,status,payload,activity) VALUES (${id},${s.projectId},${s.coordinatorThreadId},'active',${encode(s)},${yield* Clock.currentTimeMillis})`;
          yield* sql`INSERT INTO swarm_inbox(swarm_id,name) VALUES (${id},'coordinator')`;
        }),
      )
      .pipe(Effect.mapError(dbFailure));
    return id;
  });
  const manage = Effect.fn("Swarm.manage")(
    function* (
      actor: Actor,
      input: SwarmManage,
    ): Effect.fn.Return<SwarmDetails, OrchestratorMcpFailure> {
      if (input.action === "create") {
        if (actor === "user" || "linked" in actor)
          return yield* invalid("Create requires a coordinator thread.");
        const id = yield* create(actor, input);
        yield* notify(id);
        return yield* details(id);
      }
      const id = input.swarmId;
      if (!id) return yield* invalid("Missing swarmId.");
      const { swarm: s } = yield* load(id);
      const who = yield* caller(s, actor);
      if (input.action === "status") return yield* details(id);
      if (s.status === "settled") return yield* invalid("This swarm is settled.");
      if (input.action !== "add" && who !== "user" && who !== "coordinator")
        return yield* invalid("Only the coordinator or user controls this swarm.");
      const roster = yield* members(id);
      const peer = roster.find((m) => m.peer.name === input.name)?.peer;
      switch (input.action) {
        case "configure": {
          if (input.stallTimeoutSeconds === undefined)
            return yield* invalid("Missing stallTimeoutSeconds.");
          yield* sql`UPDATE message_swarms SET payload=${encode({ ...s, stallTimeoutSeconds: input.stallTimeoutSeconds })},warned=0,activity=${yield* Clock.currentTimeMillis} WHERE id=${id}`.pipe(
            Effect.mapError(dbFailure),
          );
          yield* sql`UPDATE swarm_peers SET warned=0,activity=${yield* Clock.currentTimeMillis} WHERE swarm_id=${id}`.pipe(
            Effect.mapError(dbFailure),
          );
          break;
        }
        case "add": {
          const { name, brief, workspace = "worktree", inheritFrom } = input;
          if (actor === "user" || "linked" in actor || !name || !brief || peer)
            return yield* invalid("Add requires a thread, unique name and brief.");
          const from = roster.find((m) => m.peer.name === inheritFrom)?.peer;
          if (inheritFrom && (!from || workspace !== "inherit"))
            return yield* invalid("inheritFrom requires an existing peer and workspace inherit.");
          const launched = yield* host.launch(actor, s, { ...input, name, brief }, from);
          const joined: SwarmPeer = {
            ...launched,
            swarmId: id,
            name,
            brief,
            workspaceMode: workspace,
            spawnedBy: who,
            state: "working",
            lastError: null,
            lastReadSeq: 0,
            joinedAt: yield* now,
            killedAt: null,
            tokens: unavailable,
            quota: null,
          };
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO swarm_peers(swarm_id,name,thread_id,payload,activity) VALUES (${id},${name},${joined.threadId},${encode(joined)},${yield* Clock.currentTimeMillis})`;
                yield* sql`INSERT INTO swarm_inbox(swarm_id,name) VALUES (${id},${name})`;
                yield* append(s, {
                  author: who,
                  kind: "system",
                  text: `${name} joined using ${joined.providerInstanceId} (${joined.model}).`,
                });
              }),
            )
            .pipe(Effect.mapError(dbFailure));
          break;
        }
        case "kill": {
          if (!peer) return yield* invalid("Unknown peer.");
          if (peer.state === "killed") break;
          yield* host.stop(s, peer);
          yield* save({ ...peer, state: "killed", killedAt: yield* now });
          yield* append(s, {
            author: who,
            kind: "system",
            text: `${peer.name} was stopped.`,
          });
          break;
        }
        case "settle": {
          const stranded: SwarmStranded[] = [];
          const missing = new Set<string>();
          for (const { peer: p, row } of roster) {
            if (row.worktree_removed) continue;
            yield* refresh(s, p, row);
            const check = yield* host.inspect(s, p);
            if (check.worktreePath === null) missing.add(p.name);
            if (check.dirty || check.unmerged || check.working) stranded.push(check);
          }
          if (stranded.length && !input.force)
            return {
              ...(yield* details(id)),
              stranded,
              notice:
                "All worktrees retained. force: true stops working peers and deletes dirty worktrees. Local branches remain.",
            };
          const summary = yield* details(id);
          for (const p of summary.peers) {
            if (stranded.some((v) => v.name === p.name && v.working)) {
              yield* host.stop(s, p);
              yield* save({ ...p, state: "killed", killedAt: yield* now });
            }
          }
          for (const p of (yield* details(id)).peers) {
            if (p.workspaceMode === "worktree" && p.worktreePath) {
              if (!missing.has(p.name)) yield* host.remove(s, p, input.force === true);
              yield* sql`UPDATE swarm_peers SET worktree_removed=1,payload=${encode({ ...p, worktreePath: null })}
                WHERE swarm_id=${id} AND name=${p.name}`.pipe(Effect.mapError(dbFailure));
            }
          }
          const settled: Swarm = { ...s, status: "settled", settledAt: yield* now };
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE message_swarms SET status='settled',payload=${encode(settled)} WHERE id=${id}`;
                yield* append(s, {
                  author: who,
                  kind: "system",
                  text: `Settled. Tokens ${encode(summary.tokens)}\n${summary.peers.map((p) => p.name + " " + p.providerInstanceId + " " + encode({ tokens: p.tokens, accountQuota: p.quota })).join("\n")}`,
                });
              }),
            )
            .pipe(Effect.mapError(dbFailure));
          break;
        }
      }
      yield* notify(id);
      return yield* details(id);
    },
    (effect, _, input) => (input.swarmId ? lock(input.swarmId)(effect) : effect),
  );

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(changes);
        return Stream.concat(Stream.succeed({ swarmId: null }), Stream.fromSubscription(sub));
      }),
    );
  return {
    activity,
    lastReply,
    linkedRequest,
    acknowledge,
    list,
    details,
    page,
    read,
    post,
    manage,
    subscribe,
    reconcile,
    active,
    tick,
    members,
  };
});
