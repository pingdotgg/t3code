import { assert, it } from "@effect/vitest";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import {
  MessageId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Hub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as MusePilot from "../src/muse/MusePilot.ts";
import { threadId, instanceId } from "../testkit/AgentBridgeHarness.ts";
import { registeredHost } from "./muse-pilot-tunnel.ts";
import { connect, pilotLayer, runPilot } from "./muse-pilot.ts";

const messageId = MessageId.make("pilot:one");
const listen = () => MusePilot.listen({ threadId, messageId });
const args = { agent: instanceId };
const answer = { ...args, threadId, text: "ok", done: true };
const turn = (replies: string[], id = threadId, message = messageId): Hub.AgentBridgeTurn => ({
  instanceId,
  threadId: id,
  providerTurnId: ProviderTurnId.make(`turn:${message}`),
  message: {
    messageId: message,
    text: `Prompt ${message}`,
    attachmentNames: [],
    createdAt: DateTime.makeUnsafe(0),
  },
  reply: ({ text }) =>
    Effect.sync(() => {
      replies.push(text);
    }),
  requestApproval: () => Effect.succeed(RuntimeRequestId.make("unused")),
});

it.effect("uses one resource event to complete a normal T4 thread over loopback MCP", () =>
  Effect.gen(function* () {
    const outcome = yield* runPilot(false);
    assert.include(outcome, {
      completed: true,
      localStandIn: true,
      replies: 1,
      initialized: true,
      subscribed: true,
      streamOpened: true,
      taskState: "closed",
      notificationAttempted: true,
    });
    assert.isNumber(outcome.pickupMs);
  }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it.effect(
  "arms one Muse tab and wakes only for the granted task without exposing its contents",
  () =>
    Effect.gen(function* () {
      const wake = { id: "run-id", expectedAnswer: "42" };
      const pilot = yield* MusePilot.listen({ threadId, messageId, wake });
      const headers = { origin: "https://muse.ai" };
      for (const denied of [
        {},
        { origin: "https://other.test" },
        { ...headers, cookie: "x=y" },
        { ...headers, authorization: "Bearer x" },
      ]) {
        assert.equal((yield* HttpClient.get("/ready", { headers: denied })).status, 403);
      }
      const pending = yield* HttpClient.get("/ready", { headers }).pipe(Effect.forkScoped);
      yield* pilot.armed;
      assert.equal((yield* HttpClient.get("/ready", { headers })).status, 409);
      yield* pilot.bridge.open(turn([], ThreadId.make("another")));
      assert.isFalse((yield* pilot.metrics).wakeSent);
      const replies: string[] = [];
      yield* pilot.bridge.open(turn(replies));
      const response = yield* Fiber.join(pending);
      assert.equal(response.headers["access-control-allow-origin"], headers.origin);
      assert.equal(yield* response.text, wake.id);
      assert.isTrue((yield* pilot.metrics).wakeSent);
      assert.equal((yield* HttpClient.get("/ready", { headers })).status, 409);
      const { call } = yield* connect(pilot);
      yield* call("t3_bridge_inbox", args);
      assert.equal(
        (yield* Effect.flip(call("t3_bridge_reply", answer))).code,
        ErrorCode.InvalidParams,
      );
      yield* call("t3_bridge_reply", { ...answer, text: "42" });
      assert.deepEqual(replies, ["42"]);
    }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it.effect(
  "rejects missing and wrong pilot credentials and browser origins before MCP initialization",
  () =>
    Effect.gen(function* () {
      const { url, token, metrics, bridge } = yield* listen();
      assert.equal(url.hostname, "127.0.0.1");
      assert.equal((yield* HttpClient.get(url.pathname)).status, 401);
      yield* bridge.open(turn([]));
      const authorization = `Bearer ${Redacted.value(token)}`;
      for (const headers of [
        {},
        { authorization: "Bearer invalid" },
        { authorization, origin: "https://example.test" },
      ]) {
        assert.equal((yield* HttpClient.get(url.pathname, { headers })).status, 401);
      }
      assert.deepEqual((yield* metrics).requests, {
        rejectedRoute: 0,
        browserOrigin: 1,
        missingAuth: 1,
        invalidAuth: 1,
        authenticated: 0,
      });
    }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it.effect(
  "limits discovery, pickup and reply to one grant even with concurrent calls or a late subscriber",
  () =>
    Effect.gen(function* () {
      const pilot = yield* listen();
      const replies: string[] = [];
      const other = turn(replies, ThreadId.make("private"), MessageId.make("secret"));
      yield* pilot.bridge.open(other);
      yield* pilot.bridge.open(turn(replies));
      assert.include(yield* pilot.metrics, {
        initialized: false,
        toolsListed: false,
        taskState: "ready",
      });
      const { client, call, updated } = yield* connect(pilot);
      yield* updated;
      const listed = yield* Effect.promise(() => client.listTools());
      assert.isAbove((yield* pilot.metrics).requests.authenticated, 0);
      assert.include(yield* pilot.metrics, {
        initialized: true,
        toolsListed: true,
        taskState: "ready",
      });
      assert.deepEqual(
        listed.tools.map((t) => t.name),
        ["t3_bridge_inbox", "t3_bridge_reply"],
      );
      for (const [tool, input] of [
        ["t3_thread_read", args],
        ["t3_bridge_share", args],
        ["t3_bridge_inbox", { agent: "grokBot" }],
        ["t3_bridge_inbox", { ...args, threadId: other.threadId }],
        ["t3_bridge_reply", answer],
      ] as const) {
        assert.equal((yield* Effect.flip(call(tool, input))).code, ErrorCode.InvalidParams);
      }
      const pickup = call("t3_bridge_inbox", args);
      const results = yield* Effect.all([pickup, pickup], { concurrency: "unbounded" });
      const content = results.map((r) => JSON.stringify(r.content));
      assert.lengthOf(
        content.filter((s) => s.includes("Prompt pilot:one")),
        1,
      );
      assert.isFalse(content.some((s) => s.includes("secret")));
      const rest = yield* pilot.bridge.takeInbox(instanceId);
      assert.deepEqual(
        rest.map((task) => task.threadId),
        [other.threadId],
      );
      assert.equal(
        (yield* Effect.flip(call("t3_bridge_reply", { ...answer, threadId: other.threadId }))).code,
        ErrorCode.InvalidParams,
      );
      yield* TestClock.adjust(Hub.AGENT_BRIDGE_REDELIVER_AFTER);
      assert.deepEqual((yield* pickup).content, [{ type: "text", text: '{"tasks":[]}' }]);
      const reply = Effect.result(call("t3_bridge_reply", answer));
      const outcomes = yield* Effect.all([reply, reply], { concurrency: "unbounded" });
      assert.lengthOf(
        outcomes.filter((o) => o._tag === "Success"),
        1,
      );
      assert.deepEqual(replies, ["ok"]);
    }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it.effect("allows a new MCP client for the reply without issuing another pickup or reply", () =>
  Effect.gen(function* () {
    const pilot = yield* listen();
    const replies: string[] = [];
    yield* pilot.bridge.open(turn(replies));
    const first = yield* connect(pilot);
    yield* first.updated;
    yield* first.call("t3_bridge_inbox", args);
    const second = yield* connect(pilot);
    assert.deepEqual((yield* second.call("t3_bridge_inbox", args)).content, [
      { type: "text", text: '{"tasks":[]}' },
    ]);
    yield* second.call("t3_bridge_reply", answer);
    assert.equal(
      (yield* Effect.flip(first.call("t3_bridge_reply", answer))).code,
      ErrorCode.InvalidParams,
    );
    assert.deepEqual(replies, ["ok"]);
  }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it.effect(
  "refuses an old reply after the owner stops the turn and another starts in the same thread",
  () =>
    Effect.gen(function* () {
      const pilot = yield* listen();
      const replies: string[] = [];
      const first = turn(replies);
      const { call, updated } = yield* connect(pilot);
      yield* pilot.bridge.open(first);
      yield* updated;
      yield* call("t3_bridge_inbox", args);
      yield* pilot.bridge.close({ ...first, interrupted: true });
      yield* pilot.bridge.open({
        ...first,
        providerTurnId: ProviderTurnId.make("turn:replacement"),
      });
      yield* pilot.bridge.takeInbox(instanceId);
      assert.equal(
        (yield* Effect.flip(call("t3_bridge_reply", answer))).code,
        ErrorCode.InvalidParams,
      );
      assert.deepEqual(replies, []);
    }).pipe(Effect.scoped, Effect.provide(pilotLayer)),
);

it("only accepts an SSH registration for a free localhost.run hostname", () => {
  const host = "temporary.app.lhr.life";
  const event = (address: string) =>
    JSON.stringify({ type: "run.localhost.tunnel.registered", data: { address } });
  assert.equal(registeredHost(event(host)), host);
  for (const other of [
    "https://" + host,
    host + ".example.org",
    host + "/mcp",
    "127.0.0.1",
    "user@" + host,
  ]) {
    assert.isUndefined(registeredHost(event(other)));
  }
  assert.isUndefined(registeredHost("welcome to localhost.run"));
  assert.isUndefined(registeredHost(event(host).replace("registered", "closed")));
});

it("accepts a forwarded HTTPS request only for the active host and rejects mixed proxy headers", () => {
  const local = "127.0.0.1:12345";
  const host = "temporary.app.lhr.life";
  const forwarded = { host, "x-forwarded-host": host, "x-forwarded-proto": "https" };
  assert.isTrue(MusePilot.matchesPilotRoute({ host: local }, local, undefined));
  assert.isFalse(MusePilot.matchesPilotRoute(forwarded, local, undefined));
  assert.isTrue(MusePilot.matchesPilotRoute(forwarded, local, host));
  for (const headers of [
    { host },
    { ...forwarded, host: local },
    { ...forwarded, host: "other.app.lhr.life" },
    { ...forwarded, "x-forwarded-host": "other.app.lhr.life" },
    { ...forwarded, "x-forwarded-proto": "http" },
    { ...forwarded, "x-forwarded-proto": "https, http" },
  ])
    assert.isFalse(MusePilot.matchesPilotRoute(headers, local, host));
});

it("requires Funnel's HTTPS authority and socket host on the private listener", () => {
  const host = "pilot.example.ts.net:10000";
  const headers = { host: "localhost", "x-forwarded-host": host, "x-forwarded-proto": "https" };
  assert.isTrue(MusePilot.matchesPilotRoute(headers, undefined, host));
  assert.isFalse(MusePilot.matchesPilotRoute(headers, "127.0.0.1:12345", host));
  for (const invalid of [
    {},
    { host: "localhost" },
    { ...headers, host },
    { ...headers, "x-forwarded-host": "pilot.example.ts.net" },
    { ...headers, "x-forwarded-proto": "http" },
  ]) {
    assert.isFalse(MusePilot.matchesPilotRoute(invalid, undefined, host));
  }
});
