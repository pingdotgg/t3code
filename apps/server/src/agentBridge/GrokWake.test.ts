import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Hub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { makeGrokWake } from "./GrokWake.ts";

const posix = it.effect.skipIf(HostProcess.UserId.defaultValue() === undefined);
const url = "https://grok.com/test-only/trigger";
const config = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-test-grok-" });
  const file = path.join(dir, "config.json");
  const write = (target = url, key = "synthetic") =>
    fs.writeFileString(file, JSON.stringify({ url: target, key }), { mode: 0o600 });
  yield* write();
  return { fs, file, write };
});

posix(
  "posts only an empty authenticated wake, rereads keys and reports errors without leaking credentials",
  () =>
    Effect.gen(function* () {
      const { file, write } = yield* config;
      let status = 200;
      const requests: Request[] = [];
      const wake = yield* makeGrokWake(file).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          requests.push(new Request(input, init));
          if (status === 0) throw new Error("network error with synthetic secret");
          return new Response(status === 204 ? null : "internal error with synthetic secret", {
            status,
          });
        }),
      );
      expect(yield* wake.send).toBe("Waiting for Grok Bot");
      const request = requests[0]!;
      expect(request.url).toBe(url);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.body).toBeNull();
      expect(Array.from(request.headers.entries())).toEqual([
        ["authorization", "Bearer synthetic"],
      ]);

      yield* write(url, "rotated");
      for (const [code, recovery] of [
        [401, "key"],
        [403, "key"],
        [429, "limit"],
        [302, "paused"],
        [204, "paused"],
        [0, "uncertain"],
      ] as const) {
        status = code;
        const error = yield* Effect.flip(wake.send);
        expect(error).toContain(recovery);
        expect(error).not.toMatch(/synthetic|rotated|https/);
      }
      expect(requests[1]?.headers.get("authorization")).toBe("Bearer rotated");
      expect(requests.length).toBe(7);
    }).pipe(Effect.provide(NodeServices.layer)),
);

posix("aborts an uncertain POST at the deadline without retrying", () =>
  Effect.gen(function* () {
    const { file } = yield* config;
    const started = Promise.withResolvers<void>();
    const requests: Request[] = [];
    const wake = yield* makeGrokWake(file).pipe(
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        started.resolve();
        return new Promise<Response>((_, reject) =>
          request.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      }),
    );
    const sending = yield* wake.send.pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(sending)).toContain("uncertain");
    expect(requests.map((request) => request.signal.aborted)).toEqual([true]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

posix(
  "rejects writable or readable shared files, symlinks, credentials in URLs and untrusted destinations before POST",
  () =>
    Effect.gen(function* () {
      const { fs, file, write } = yield* config;
      let calls = 0;
      const wake = yield* makeGrokWake(file).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => {
          calls++;
          return new Response(null, { status: 200 });
        }),
      );
      for (const target of [
        "http://grok.com/run",
        "https://grok.com.evil.invalid/run",
        "https://other@grok.com/hook",
        url + "?key=secret",
        "https://localhost/run",
      ]) {
        yield* write(target);
        expect(yield* Effect.flip(wake.send)).toContain("config");
      }
      yield* write();
      yield* fs.chmod(file, 0o644);
      yield* Effect.flip(wake.send);
      yield* fs.chmod(file, 0o600);
      yield* fs.rename(file, file + ".private");
      yield* fs.symlink(file + ".private", file);
      yield* Effect.flip(wake.send);
      expect(calls).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "wakes once per fresh Grok event, keeps failure recoverable, and never wakes from imports or recovery",
  () =>
    Effect.gen(function* () {
      const notices = yield* Queue.unbounded<[string, string]>();
      const instanceId = ProviderInstanceId.make("grokBot");
      const threadId = ThreadId.make("grok-thread");
      const turn: Hub.AgentBridgeTurn = {
        instanceId,
        threadId,
        providerTurnId: ProviderTurnId.make("turn"),
        message: {
          messageId: MessageId.make("first"),
          text: "private",
          attachmentNames: ["private.pdf"],
          createdAt: yield* DateTime.now,
        },
        notice: (message, level) => Queue.offer(notices, [level, message]).pipe(Effect.asVoid),
        requestApproval: () => Effect.succeed(RuntimeRequestId.make("approval")),
        reply: () => Effect.void,
      };
      let calls = 0;
      let saved: Hub.AgentBridgeHubState | undefined;
      const store: Hub.AgentBridgeHubStore = {
        load: Effect.sync(() => saved),
        save: (state) =>
          Effect.sync(() => {
            saved = state;
          }),
        wake: {
          instanceId,
          send: Effect.suspend(() =>
            ++calls === 2 ? Effect.fail("check the key") : Effect.succeed("waiting"),
          ),
          collected: "picked up",
        },
      };
      yield* Effect.gen(function* () {
        const hub = yield* Hub.AgentBridgeHub;
        yield* hub.open({ ...turn, instanceId: ProviderInstanceId.make("museBot") });
        yield* hub.preload({ instanceId, threadId, replies: ["already done"] });
        yield* hub.open(turn);
        yield* hub.open(turn);
        yield* hub.open(turn);
        expect(yield* Queue.take(notices)).toEqual(["info", "waiting"]);
        expect((yield* hub.takeInbox(instanceId))[0]?.messages).toEqual([turn.message]);
        expect(yield* Queue.take(notices)).toEqual(["info", "picked up"]);
        yield* TestClock.adjust(Hub.AGENT_BRIDGE_REDELIVER_AFTER);
        expect(yield* hub.takeInbox(instanceId)).toEqual([]);
        const follow = {
          ...turn,
          message: { ...turn.message, messageId: MessageId.make("follow") },
        };
        yield* hub.steer(follow);
        yield* hub.steer(follow);
        expect(yield* Queue.take(notices)).toEqual(["warning", "check the key"]);
        expect((yield* hub.takeInbox(instanceId))[0]?.messages).toEqual([follow.message]);
        expect(yield* Queue.take(notices)).toEqual(["info", "picked up"]);
        const approval = yield* hub.requestApproval({
          instanceId,
          threadId,
          action: "send",
          reason: undefined,
        });
        const decision = {
          ...turn,
          ...approval,
          message: { ...turn.message, messageId: MessageId.make("decision") },
        };
        yield* hub.decide(decision);
        yield* hub.decide(decision);
        expect(yield* Queue.take(notices)).toEqual(["info", "waiting"]);
        yield* hub.detach(turn);
      }).pipe(Effect.provide(Hub.layerWithStore(store)));
      yield* Effect.gen(function* () {
        const hub = yield* Hub.AgentBridgeHub;
        yield* hub.open({
          ...turn,
          message: {
            ...turn.message,
            messageId: MessageId.make(Hub.AGENT_BRIDGE_RESUME_MESSAGE_PREFIX + "reopen"),
          },
        });
        yield* hub.steer(turn);
        expect((yield* hub.takeInbox(instanceId))[0]?.messages.map((m) => m.messageId)).toEqual([
          "decision",
        ]);
        expect(yield* Queue.take(notices)).toEqual(["info", "picked up"]);
        expect(calls).toBe(3);
      }).pipe(Effect.provide(Hub.layerWithStore(store)));
    }),
);
