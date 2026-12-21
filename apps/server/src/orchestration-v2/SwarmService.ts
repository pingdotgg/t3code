import type {
  Swarm,
  SwarmManage,
  SwarmPeer,
  SwarmPost,
  SwarmRead,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { type McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { makeBridge, route } from "../peer/SwarmLink.ts";
import { invalid, makeEngine, type Actor } from "./SwarmEngine.ts";
import { makeLocalHost } from "./SwarmHost.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const threads = yield* ThreadManagementService;
  const local = yield* makeLocalHost;
  const bridge = yield* makeBridge(local);
  const engine = yield* makeEngine(bridge.host);
  const watched = new Set<string>();
  const localIds = new Map<ThreadId, string>();
  const followers = new Set<ThreadId>();
  const activity = new Map<ThreadId, number>();
  const follow = Effect.fn("Swarm.follow")(function* (swarm: Swarm, peer: SwarmPeer) {
    let reply = yield* engine.lastReply(peer);
    let seen: number | undefined;
    while (true) {
      const current = yield* engine.details(swarm.swarmId);
      if (
        current.swarm.status === "settled" ||
        !current.peers.some((p) => p.threadId === peer.threadId && p.state !== "killed")
      )
        return;
      if (!reply) {
        const snapshot = yield* bridge.host.snapshot(swarm, peer);
        if (snapshot.updatedAt !== seen) {
          yield* engine.reconcile(swarm.swarmId, peer.threadId);
          seen = snapshot.updatedAt;
        }
      }
      const { pending } = yield* bridge.exchange({ swarm, peer, operation: "watch", reply });
      if (reply && pending?.id !== reply.id) yield* engine.acknowledge(peer, reply.id);
      reply = pending ? yield* engine.linkedRequest(peer, pending) : undefined;
    }
  });
  const register = Effect.fn("Swarm.register")(function* (swarm: Swarm, peer: SwarmPeer) {
    const id = peer.threadId;
    if (swarm.status === "settled" || peer.state === "killed") {
      localIds.delete(id);
      activity.delete(id);
      return;
    }
    if (peer.environmentId === local.here) {
      localIds.set(id, swarm.swarmId);
      return;
    }
    if (followers.has(id)) return;
    followers.add(id);
    yield* follow(swarm, peer).pipe(
      Effect.tapError((e) => Effect.logWarning(e.message)),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- A paired machine can be offline until the peer is killed or the swarm settles.
      Effect.retry(Schedule.spaced("10 seconds")),
      Effect.ensuring(
        Effect.sync(() => {
          followers.delete(id);
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  const linked = Effect.fn("Swarm.linked")(function* (actor: McpThreadInvocationScope) {
    return (yield* local.shell(actor.thread.threadId)).linkOrigin !== undefined;
  });
  const manage = Effect.fn("Swarm.manageThread")(function* (actor: Actor, input: SwarmManage) {
    if (actor !== "user" && !("linked" in actor) && (yield* linked(actor))) {
      if (input.action === "status" && input.swarmId)
        return yield* bridge.status(actor.thread.threadId, input.swarmId);
      return yield* invalid(
        "Linked peers can read status and use the board. Roster changes run on the swarm owner.",
      );
    }
    const result = yield* engine.manage(actor, input);
    if (result.swarm.status === "active") watched.add(result.swarm.swarmId);
    else watched.delete(result.swarm.swarmId);
    for (const p of result.peers) yield* register(result.swarm, p);
    if (input.action === "add") {
      const peer = result.peers.find((p) => p.name === input.name);
      if (peer && peer.environmentId === local.here) {
        yield* engine.reconcile(result.swarm.swarmId, peer.threadId);
        return yield* engine.details(result.swarm.swarmId);
      }
    }
    return result;
  });
  const post = Effect.fn("Swarm.postThread")(function* (
    actor: McpThreadInvocationScope | "user",
    input: SwarmPost,
  ) {
    if (actor !== "user" && (yield* linked(actor)))
      return yield* bridge.post(actor.thread.threadId, input);
    return yield* engine.post(actor, input);
  });
  const read = Effect.fn("Swarm.readThread")(function* (
    actor: McpThreadInvocationScope,
    input: SwarmRead,
  ) {
    if (yield* linked(actor)) return yield* bridge.read(actor.thread.threadId, input);
    return yield* engine.read(actor, input);
  });
  const start = Effect.gen(function* () {
    yield* threads.streamDomainEvents.pipe(
      Stream.runForEach((event) => {
        const id = localIds.get(event.threadId);
        const lifecycle = event.type === "run.updated" || event.type === "run.created";
        if (!id) return lifecycle ? bridge.signal(event.threadId) : Effect.void;
        return Effect.gen(function* () {
          activity.set(event.threadId, yield* Clock.currentTimeMillis);
          if (lifecycle)
            yield* engine.reconcile(id, event.threadId).pipe(Effect.ignoreCause({ log: true }));
        });
      }),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- The event subscription lives for the server scope.
      Effect.retry(Schedule.spaced("1 second")),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    for (const { id } of yield* engine.active()) {
      const current = yield* engine.details(id);
      watched.add(id);
      for (const peer of current.peers) {
        yield* register(current.swarm, peer);
        if (localIds.has(peer.threadId))
          yield* engine.reconcile(id, peer.threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    yield* Effect.gen(function* () {
      for (const [id, time] of activity) {
        activity.delete(id);
        yield* engine.activity(id, time);
      }
      if (watched.size) yield* engine.tick();
    }).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.forkIn(scope),
    );
  });
  return { ...engine, manage, post, read, start, handle: bridge.handle };
});
export class SwarmService extends Context.Service<SwarmService, Effect.Success<typeof make>>()(
  "t3/orchestration-v2/SwarmService",
) {}
export const layer = Layer.effect(SwarmService, make);
export const linkRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // Read here: request handlers only see the server's own services, not ones given to its routes.
    const service = yield* SwarmService;
    yield* router.add(
      "POST",
      route,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth;
        const settings = yield* ServerSettingsService;
        const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (
          request.headers.origin !== undefined ||
          client._tag === "None" ||
          !client.value.peerLink ||
          client.value.access === "read-only" ||
          settings.managedPolicy?.limits?.linkedEnvironments === false
        )
          return HttpServerResponse.empty({ status: 403 });
        const input = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const body = yield* service
          .handle(client.value.sessionId, client.value.access, input)
          .pipe(Effect.catch((e) => Effect.succeed({ error: e.message })));
        return HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } });
      }),
    );
  }),
);
