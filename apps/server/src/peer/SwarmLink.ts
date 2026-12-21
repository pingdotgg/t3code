import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadInterruptResult,
  Swarm,
  SwarmPeer,
  SwarmStranded,
  SwarmPost,
  SwarmRead,
  SwarmMessage,
  SwarmDetails,
  SwarmPage,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { PeerLinks } from "./PeerLinks.ts";
import { PeerMcpClient } from "./PeerMcpClient.ts";
import { invalid, SwarmReply, type Host } from "../orchestration-v2/SwarmEngine.ts";
import { branchName, type makeLocalHost } from "../orchestration-v2/SwarmHost.ts";
import { assertTargetWithinLimits } from "../mcp/threadAccess.ts";

const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literal("post"), input: SwarmPost }),
  Schema.Struct({ type: Schema.Literal("read"), input: SwarmRead }),
  Schema.Struct({
    type: Schema.Literal("status"),
    input: Schema.Struct({ swarmId: Schema.String }),
  }),
]);
const Pending = Schema.Struct({ id: Schema.String, command: Command });
export type SwarmRequest = typeof Pending.Type;
const Request = Schema.Struct({
  swarm: Swarm,
  peer: SwarmPeer,
  operation: Schema.Literals(["watch", "inspect", "remove", "snapshot"]),
  force: Schema.optional(Schema.Boolean),
  reply: Schema.optional(SwarmReply),
});
const decode = Schema.decodeUnknownEffect(Request);
const Snapshot = Schema.Struct({
  worktreePath: SwarmPeer.fields.worktreePath,
  branch: SwarmPeer.fields.branch,
  tokens: SwarmPeer.fields.tokens,
  quota: SwarmPeer.fields.quota,
  busy: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  updatedAt: Schema.Number,
});
const response = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    snapshot: Schema.optional(Snapshot),
    check: Schema.optional(SwarmStranded),
    pending: Schema.optional(Pending),
    error: Schema.optional(Schema.String),
  }),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Request));
export const route = "/api/peer/swarm";
const readPost = Schema.decodeUnknownEffect(SwarmMessage);
const readPage = Schema.decodeUnknownEffect(SwarmPage);
const readStatus = Schema.decodeUnknownEffect(SwarmDetails);
type Local = Effect.Success<typeof makeLocalHost>;
type Entry = {
  request: typeof Pending.Type;
  answer: Deferred.Deferred<unknown, OrchestratorMcpFailure>;
};

// The linking machine opens the connection. A worker replies through it without a reverse link.
export const makeBridge = Effect.fn("SwarmLink.make")(function* (local: Local) {
  const links = yield* PeerLinks;
  const mcp = yield* PeerMcpClient;
  const client = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<ThreadId, Map<string, Entry>>();
  const changes = yield* PubSub.sliding<ThreadId>({ capacity: 128 });
  const submit = Effect.fn("SwarmLink.submit")(function* (
    threadId: ThreadId,
    command: typeof Command.Type,
  ) {
    const answer = yield* Deferred.make<unknown, OrchestratorMcpFailure>();
    const id = yield* random.uuidV4();
    const requests = pending.get(threadId) ?? new Map<string, Entry>();
    pending.set(threadId, requests);
    requests.set(id, { request: { id, command }, answer });
    yield* PubSub.publish(changes, threadId);
    return yield* Deferred.await(answer).pipe(
      Effect.timeout("60 seconds"),
      Effect.catchTags({
        TimeoutError: () =>
          Effect.fail(invalid("No reply from the swarm owner in 60 seconds. Delivery is unknown.")),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          requests.delete(id);
          if (!requests.size) pending.delete(threadId);
        }),
      ),
    );
  });
  const handle = Effect.fn("SwarmLink.handle")(function* (
    sessionId: string,
    access: Parameters<typeof assertTargetWithinLimits>[0]["runtimeMode"],
    body: unknown,
  ) {
    const { swarm, peer, reply, operation, force } = yield* decode(body).pipe(
      Effect.mapError(() => invalid("Invalid link request.")),
    );
    const t = yield* local.shell(peer.threadId);
    if (
      t.linkOrigin?.sessionId !== sessionId ||
      peer.environmentId !== local.here ||
      peer.swarmId !== swarm.swarmId
    )
      return yield* invalid("This thread does not belong to this link.");
    yield* assertTargetWithinLimits({ runtimeMode: access, interactionMode: "default" }, t);
    const s = { ...swarm, projectId: t.projectId };
    const p = { ...peer, worktreePath: t.worktreePath, branch: t.branch };
    if (operation === "inspect") return { check: yield* local.inspect(s, p) };
    if (operation === "remove") {
      if (
        p.branch !== branchName(s.swarmId, p.name) ||
        peer.worktreePath !== p.worktreePath ||
        peer.branch !== p.branch
      )
        return yield* invalid("Linked checkout changed. Worktree retained.");
      const check = yield* local.inspect(s, p);
      if (check.working)
        return yield* invalid(
          "Linked peer is still stopping. Worktree retained. Retry after it stops.",
        );
      if (!force && (check.dirty || check.unmerged))
        return yield* invalid("Linked worktree has new work. Worktree retained.");
      yield* local.remove(s, p, force === true);
      return {};
    }
    if (operation === "snapshot") return { snapshot: yield* local.snapshot(t.id) };
    const entry = reply && pending.get(t.id)?.get(reply.id);
    if (reply && entry) {
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (reply.error !== undefined) yield* Deferred.fail(entry.answer, invalid(reply.error));
          else yield* Deferred.succeed(entry.answer, reply.result);
          pending.get(t.id)?.delete(reply.id);
        }),
      );
    }
    const next = () => pending.get(t.id)?.values().next().value?.request;
    if (reply) return { pending: next() };
    const subscription = yield* PubSub.subscribe(changes);
    if (!next())
      yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((id) => id === t.id),
        Stream.runHead,
        Effect.timeoutOption("20 seconds"),
      );
    return { pending: next() };
  }, Effect.scoped);
  const exchange = Effect.fn("SwarmLink.exchange")(
    function* (request: typeof Request.Type) {
      if (links.disabled !== undefined) return yield* invalid(links.disabled);
      const resolved = yield* links.resolve(request.peer.environmentId);
      const reply = yield* client
        .execute(
          HttpClientRequest.post(resolved.url + route).pipe(
            HttpClientRequest.setHeaders({ authorization: "Bearer " + resolved.token }),
            HttpClientRequest.setBody(HttpBody.text(encode(request), "application/json")),
          ),
        )
        .pipe(Effect.flatMap(response));
      if (reply.error) return yield* invalid(reply.error);
      return reply;
    },
    (effect) =>
      effect.pipe(
        Effect.timeout("45 seconds"),
        Effect.mapError((e) =>
          isFailure(e)
            ? e
            : invalid("Linked swarm transport unavailable. Both machines need swarm support."),
        ),
      ),
  );
  const call = Effect.fn("SwarmLink.call")(function* <S extends Schema.Decoder<unknown>>(
    s: Swarm,
    p: SwarmPeer,
    tool: string,
    args: Record<string, unknown>,
    success: S,
  ) {
    const { runtimeMode, interactionMode } = yield* local.shell(s.coordinatorThreadId);
    yield* mcp.call({
      environmentId: p.environmentId,
      limits: { runtimeMode, interactionMode },
      tool,
      arguments: { threadId: p.threadId, ...args },
      success,
    });
  });
  const host: Host = {
    ...local,
    snapshot: Effect.fn("SwarmLink.snapshot")(function* (swarm, peer) {
      if (peer.environmentId === local.here) return yield* local.snapshot(peer.threadId);
      const { snapshot } = yield* exchange({ operation: "snapshot", swarm, peer });
      return snapshot ?? (yield* invalid("No linked snapshot."));
    }),
    isBusy: (s, p) =>
      !p || p.environmentId === local.here
        ? local.isBusy(s, p)
        : host.snapshot(s, p).pipe(Effect.map((snapshot) => snapshot.busy)),
    send: (s, p, text, key, mode) =>
      !p || p.environmentId === local.here
        ? local.send(s, p, text, key, mode)
        : call(
            s,
            p,
            "t3_thread_send",
            { message: text, mode, clientRequestId: key },
            OrchestratorMcpThreadSendResult,
          ),
    stop: (s, p) =>
      p.environmentId === local.here
        ? local.stop(s, p)
        : call(s, p, "t3_thread_interrupt", { stop: true }, OrchestratorMcpThreadInterruptResult),
    inspect: Effect.fn("SwarmLink.inspect")(function* (swarm, peer) {
      if (peer.environmentId === local.here) return yield* local.inspect(swarm, peer);
      const { check } = yield* exchange({ operation: "inspect", swarm, peer });
      return check ?? (yield* invalid("No linked worktree report."));
    }),
    remove: (swarm, peer, force) =>
      peer.environmentId === local.here
        ? local.remove(swarm, peer, force)
        : exchange({ operation: "remove", swarm, peer, force }).pipe(Effect.asVoid),
  };
  const invalidReply = () => invalid("Invalid swarm owner reply.");
  return {
    host,
    handle,
    exchange,
    signal: (id: ThreadId) => PubSub.publish(changes, id),
    post: (id: ThreadId, input: SwarmPost) =>
      submit(id, { type: "post", input }).pipe(
        Effect.flatMap(readPost),
        Effect.mapError((e) => (isFailure(e) ? e : invalidReply())),
      ),
    read: (id: ThreadId, input: SwarmRead) =>
      submit(id, { type: "read", input }).pipe(
        Effect.flatMap(readPage),
        Effect.mapError((e) => (isFailure(e) ? e : invalidReply())),
      ),
    status: (id: ThreadId, swarmId: string) =>
      submit(id, { type: "status", input: { swarmId } }).pipe(
        Effect.flatMap(readStatus),
        Effect.mapError((e) => (isFailure(e) ? e : invalidReply())),
      ),
  };
});
const isFailure = Schema.is(OrchestratorMcpFailure);
