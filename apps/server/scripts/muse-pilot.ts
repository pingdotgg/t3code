#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes a Node server factory for Unix sockets.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import * as AgentBridgeHub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import { buildTailscaleHttpsBaseUrl, readTailscaleStatus } from "@t3tools/tailscale";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Terminal from "effect/Terminal";

import * as PilotTunnel from "./muse-pilot-tunnel.ts";
import { wakeExpression } from "./muse-pilot-wake.ts";
import * as MusePilot from "../src/muse/MusePilot.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import {
  firstMessageId,
  harness,
  instanceId,
  threadId,
  watch,
} from "../testkit/AgentBridgeHarness.ts";

type Connection = { readonly url: URL; readonly token: Redacted.Redacted<string> };

class PilotClientError extends Schema.TaggedError<
  PilotClientError,
  { readonly brand: unique symbol }
>()("PilotClientError", { operation: Schema.String, code: Schema.optional(Schema.Number) }) {}

const request = <A>(operation: string, send: () => Promise<A>) =>
  Effect.tryPromise({
    try: send,
    catch: (cause) =>
      new PilotClientError({
        operation,
        ...(cause instanceof McpError ? { code: cause.code } : {}),
      }),
  });

export const connect = Effect.fn("MusePilot.connect")(function* ({ url, token }: Connection) {
  const client = new Client({ name: "local-muse-stand-in", version: "0.1.0" });
  const updated = yield* Deferred.make<void>();
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, async ({ params }) => {
    if (params.uri === MusePilot.taskUri) await run(Deferred.succeed(updated, undefined));
  });
  yield* Effect.acquireRelease(
    request("connect", () =>
      client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${Redacted.value(token)}` } },
        }),
      ),
    ),
    () => Effect.promise(() => client.close()),
  );
  yield* request("subscribe", () => client.subscribeResource({ uri: MusePilot.taskUri }));
  const call = (name: string, args: Record<string, unknown>) =>
    request(name, () => client.callTool({ name, arguments: args }));
  return { client, call, updated: Deferred.await(updated) };
});

const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const credentials = Effect.fn("MusePilot.credentials")(function* (
  { url, token }: Connection,
  wakeId?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-muse-pilot-" });
  const file = path.join(directory, "connection.json");
  yield* fs.writeFileString(
    file,
    yield* encodeCredentials({
      url: url.href,
      headers: { Authorization: `Bearer ${Redacted.value(token)}` },
    }),
    { mode: 0o600 },
  );
  yield* Console.log(
    `${url.protocol === "https:" ? "HTTPS" : "Local"} pilot ready. Private connection settings are in ${file} for this run only.`,
  );
  if (wakeId) {
    const script = path.join(directory, "wake.js");
    yield* fs.writeFileString(script, wakeExpression(url, wakeId), { mode: 0o600 });
    yield* Console.log(
      `Connect T4 Sum ${wakeId.slice(0, 6)} and arm the dedicated Muse tab with ${script}`,
    );
  }
});

const inboxResponse = Schema.Struct({
  content: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("text"),
      text: Schema.fromJsonString(
        Schema.Struct({
          tasks: Schema.Tuple([
            Schema.Struct({
              threadId: Schema.String,
              messages: Schema.Tuple([Schema.Struct({ text: Schema.String })]),
            }),
          ]),
        }),
      ),
    }),
  ]),
});

export const runPilot = Effect.fn("MusePilot.run")(function* (
  listenOnly: boolean,
  https = false,
  funnelUrl?: URL,
  automatic = false,
) {
  const random = yield* SecureRandom.SecureRandom;
  const numbers = automatic
    ? ([yield* random.intBetween(100, 999), yield* random.intBetween(100, 999)] as const)
    : undefined;
  const wake = numbers
    ? { id: yield* random.uuidV4(), expectedAnswer: String(numbers[0] + numbers[1]) }
    : undefined;
  const pilot = yield* MusePilot.listen({
    threadId,
    messageId: firstMessageId(threadId),
    funnelUrl,
    wake,
  });
  if (funnelUrl) yield* PilotTunnel.verifyRoute(funnelUrl, pilot.challenge);
  if (listenOnly) {
    yield* Effect.addFinalizer((exit) =>
      exit._tag === "Failure"
        ? pilot.metrics.pipe(
            Effect.flatMap((metrics) => Console.warn("Pilot ended before verification", metrics)),
          )
        : Effect.void,
    );
  }
  const tunnel = https ? yield* PilotTunnel.open(pilot) : undefined;
  const connection = tunnel ?? pilot;
  const local = listenOnly ? undefined : yield* connect(connection);
  const { layer, start } = yield* harness("muse-pilot").pipe(
    Effect.provideService(AgentBridgeHub.AgentBridgeHub, pilot.bridge),
  );
  const challenge = wake?.expectedAnswer ?? (yield* random.uuidV4());
  const prefix = "Reply with exactly ";
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    if (wake) {
      yield* credentials(connection, wake.id);
      yield* pilot.armed;
      yield* Console.log("Browser armed. Type start to submit one numeric T4 task.");
      if ((yield* (yield* Terminal.Terminal).readLine).trim() !== "start") {
        return yield* new PilotClientError({ operation: "Cancelled before dispatch" });
      }
    }
    const runId = yield* start(threadId, numbers?.join(" ") ?? prefix + challenge);
    const settled = yield* watch(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === runId &&
        event.payload.status !== "running",
    );
    if (local) {
      yield* local.updated;
      const response = yield* local.call("t3_bridge_inbox", { agent: instanceId });
      const decoded = yield* Schema.decodeUnknownEffect(inboxResponse)(response);
      const task = decoded.content[0].text.tasks[0];
      const answer = task.messages[0].text.slice(prefix.length);
      const responder = funnelUrl ? yield* connect(connection) : local;
      yield* responder.call("t3_bridge_reply", {
        agent: instanceId,
        threadId: task.threadId,
        text: answer,
        done: true,
      });
    } else if (!wake) {
      yield* credentials(connection);
    }
    yield* tunnel
      ? Effect.raceFirst(Fiber.join(settled), tunnel.disconnected)
      : Fiber.join(settled);
    yield* worker.drain();
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const replies = projection.messages.filter((message) => message.role === "assistant");
    if (
      projection.runs[0]?.status !== "completed" ||
      replies.length !== 1 ||
      replies[0]?.text !== challenge
    ) {
      return yield* Effect.die(new Error("The pilot did not receive the expected single reply."));
    }
    return {
      completed: true,
      localStandIn: !!local,
      replies: replies.length,
      ...(yield* pilot.metrics),
    };
  }).pipe(Effect.provide(layer));
});

const services = Layer.mergeAll(AgentBridgeHub.layer, NodeCrypto.layer, NodeServices.layer);
export const pilotLayer = Layer.merge(services, NodeHttpServer.layerTest);

const runFunnel = Effect.fn("MusePilot.runFunnel")(function* (listen: boolean, automatic: boolean) {
  const { magicDnsName } = yield* readTailscaleStatus;
  if (!magicDnsName) return yield* new PilotClientError({ operation: "Tailscale DNS unavailable" });
  const base = buildTailscaleHttpsBaseUrl({ magicDnsName, servePort: 10000 });
  const url = new URL("/t4-muse-pilot/mcp", base);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(yield* Config.String("XDG_RUNTIME_DIR"), "t4-muse");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const socket = NodeHttpServer.layer(NodeHttp.createServer, {
    path: path.join(directory, "pilot.sock"),
  });
  return yield* runPilot(listen, false, url, automatic).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(services, socket)),
  );
});

const command = Command.make(
  "muse-pilot",
  {
    automatic: Flag.Boolean("automatic").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Arm a single browser wake for a numeric test with --funnel --listen."),
    ),
    funnel: Flag.Boolean("funnel").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Use the preconfigured Tailscale Funnel path on port 10000."),
    ),
    https: Flag.Boolean("https").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Temporarily expose only this disposable pilot through localhost.run HTTPS.",
      ),
    ),
    listen: Flag.Boolean("listen").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Wait up to five minutes locally or ten minutes for HTTPS connector setup.",
      ),
    ),
  },
  ({ listen, https, funnel, automatic }) => {
    if (automatic && !(listen && funnel))
      return Effect.fail(
        new PilotClientError({ operation: "Automatic requires --funnel --listen" }),
      );
    if (https && funnel)
      return Effect.fail(new PilotClientError({ operation: "Choose one HTTPS route" }));
    const run = funnel
      ? runFunnel(listen, automatic)
      : runPilot(listen, https).pipe(Effect.scoped, Effect.provide(pilotLayer));
    const remote = https || funnel;
    return run.pipe(
      Effect.provideService(References.MinimumLogLevel, "Warn"),
      Effect.timeout(
        listen ? (remote ? "10 minutes" : "5 minutes") : remote ? "60 seconds" : "30 seconds",
      ),
      Effect.tap((outcome) => Console.log(outcome)),
    );
  },
);

if (import.meta.main) {
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
