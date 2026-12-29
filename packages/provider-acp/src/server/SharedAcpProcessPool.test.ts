import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { closeSharedAcpProcesses } from "./SharedAcpProcessPool.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const makeMockAgentScript = (supportsClose: boolean) => `
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 0;
const sessions = new Map();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          ${supportsClose ? "sessionCapabilities: { close: {} }," : ""}
        },
        agentInfo: { name: "mock-acp", version: String(process.pid) },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const sessionId = "sess-" + process.pid + "-" + (++nextSession);
    sessions.set(sessionId, { cwd: msg.params.cwd });
    send({ id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    const delayMs = text.includes("SLOW") ? 120 : 10;
    setTimeout(() => {
      if (!sessions.has(sessionId)) {
        send({ id: msg.id, result: { stopReason: "cancelled" } });
        return;
      }
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "reply:" + text + ":pid=" + process.pid + ":leakedAuth=" + String(process.env.T3_ACP_MCP_AUTHORIZATION || ""),
            },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }, delayMs);
    return;
  }
  if (msg.method === "session/close") {
    sessions.delete(msg.params.sessionId);
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

it.effect(
  "shares one ACP process across concurrent leases, isolates session updates, strips per-session auth env, and respects env/namespace isolation",
  () =>
    Effect.gen(function* () {
      const script = makeMockAgentScript(true);
      const makeOptions = (
        poolKey: string,
        cwd: string,
        extraEnv: Record<string, string> = {},
      ): AcpSessionRuntime.AcpSessionRuntimeOptions => ({
        spawn: {
          command: process.execPath,
          args: ["-e", script],
          env: {
            ...extraEnv,
            T3CODE_THREAD_ID: `thread-${cwd}`,
            T3_ACP_MCP_AUTHORIZATION: `Bearer secret-${cwd}`,
          },
        },
        cwd,
        clientInfo: { name: "t3-test", version: "0.0.1" },
        sharedProcessPoolKey: poolKey,
        sharedProcessIdleMs: 50,
      });

      const scopeA = yield* Scope.make();
      const scopeB = yield* Scope.make();
      const scopeDifferentSecret = yield* Scope.make();

      try {
        const [rtA, rtB, rtDiff] = yield* Effect.all(
          [
            AcpSessionRuntime.make(makeOptions("pool-test-1", "/tmp/ws-a")).pipe(
              Effect.provideService(Scope.Scope, scopeA),
            ),
            AcpSessionRuntime.make(makeOptions("pool-test-1", "/tmp/ws-b")).pipe(
              Effect.provideService(Scope.Scope, scopeB),
            ),
            AcpSessionRuntime.make(
              makeOptions("pool-test-1", "/tmp/ws-c", { GH_TOKEN: "distinct-workspace-token" }),
            ).pipe(Effect.provideService(Scope.Scope, scopeDifferentSecret)),
          ],
          { concurrency: "unbounded" },
        );

        const updatesA = yield* Queue.unbounded<string>();
        const updatesB = yield* Queue.unbounded<string>();
        yield* rtA.handleSessionUpdate((n) =>
          n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text"
            ? Queue.offer(updatesA, `${n.sessionId}|${n.update.content.text}`).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* rtB.handleSessionUpdate((n) =>
          n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text"
            ? Queue.offer(updatesB, `${n.sessionId}|${n.update.content.text}`).pipe(Effect.asVoid)
            : Effect.void,
        );

        const [startA, startB, startDiff] = yield* Effect.all(
          [rtA.start(), rtB.start(), rtDiff.start()],
          { concurrency: "unbounded" },
        );

        // Same poolKey + same sanitized env => SAME child process PID!
        assert.equal(
          startA.initializeResult.agentInfo?.version,
          startB.initializeResult.agentInfo?.version,
        );
        assert.notEqual(startA.sessionId, startB.sessionId);

        // Distinct workspace secret env => DIFFERENT child process PID (strict isolation)!
        assert.notEqual(
          startA.initializeResult.agentInfo?.version,
          startDiff.initializeResult.agentInfo?.version,
        );

        // Run concurrent prompts: B (fast) finishes while A (SLOW) is still running (no head-of-line blocking!).
        const finishOrder: Array<string> = [];
        const fiberA = yield* rtA.prompt({ prompt: [{ type: "text", text: "SLOW-A" }] }).pipe(
          Effect.tap(() => Effect.sync(() => finishOrder.push("A"))),
          Effect.forkChild,
        );
        const fiberB = yield* rtB.prompt({ prompt: [{ type: "text", text: "FAST-B" }] }).pipe(
          Effect.tap(() => Effect.sync(() => finishOrder.push("B"))),
          Effect.forkChild,
        );
        const [resA, resB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)], {
          concurrency: "unbounded",
        });
        assert.equal(resA.stopReason, "end_turn");
        assert.equal(resB.stopReason, "end_turn");
        assert.deepEqual(finishOrder, ["B", "A"]);

        const msgA = yield* Queue.take(updatesA);
        const msgB = yield* Queue.take(updatesB);
        assert.isTrue(msgA.startsWith(`${startA.sessionId}|reply:SLOW-A:`));
        assert.isTrue(msgB.startsWith(`${startB.sessionId}|reply:FAST-B:`));
        // Per-session bearer token must NOT leak into shared parent process env.
        assert.isTrue(msgA.endsWith(":leakedAuth="));
        assert.isTrue(msgB.endsWith(":leakedAuth="));

        // Closing lease A must NOT break lease B on the same shared process.
        yield* Scope.close(scopeA, Exit.void);
        const resB2 = yield* rtB.prompt({ prompt: [{ type: "text", text: "AFTER-A-CLOSED" }] });
        assert.equal(resB2.stopReason, "end_turn");
        const msgB2 = yield* Queue.take(updatesB);
        assert.isTrue(msgB2.includes("AFTER-A-CLOSED"));
      } finally {
        yield* Scope.close(scopeA, Exit.void);
        yield* Scope.close(scopeB, Exit.void);
        yield* Scope.close(scopeDifferentSecret, Exit.void);
        yield* closeSharedAcpProcesses("pool-test-");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("falls back to dedicated processes when agent does not advertise session/close", () =>
  Effect.gen(function* () {
    const script = makeMockAgentScript(false);
    const scope1 = yield* Scope.make();
    const scope2 = yield* Scope.make();
    try {
      const opts = (cwd: string): AcpSessionRuntime.AcpSessionRuntimeOptions => ({
        spawn: { command: process.execPath, args: ["-e", script] },
        cwd,
        clientInfo: { name: "t3-test", version: "0.0.1" },
        sharedProcessPoolKey: "pool-noclose",
      });
      const rt1 = yield* AcpSessionRuntime.make(opts("/tmp/nc1")).pipe(
        Effect.provideService(Scope.Scope, scope1),
      );
      const rt2 = yield* AcpSessionRuntime.make(opts("/tmp/nc2")).pipe(
        Effect.provideService(Scope.Scope, scope2),
      );
      const s1 = yield* rt1.start();
      const s2 = yield* rt2.start();
      assert.notEqual(
        s1.initializeResult.agentInfo?.version,
        s2.initializeResult.agentInfo?.version,
      );
    } finally {
      yield* Scope.close(scope1, Exit.void);
      yield* Scope.close(scope2, Exit.void);
      yield* closeSharedAcpProcesses("pool-noclose");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeAdvancedMockAgentScript = () => `
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSession = 0;
let nextAgentReq = 0;
const sessions = new Map();
const closedSessions = [];
const pendingPerm = new Map();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingPerm.get(msg.id);
    if (waiter) {
      pendingPerm.delete(msg.id);
      waiter(msg);
    }
    return;
  }
  if (msg.method === "initialize") {
    const initDelay = Number(process.env.MOCK_INIT_DELAY_MS || "0");
    setTimeout(() => {
      send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {}, resume: {} },
          },
          agentInfo: { name: "mock-acp-adv", version: String(process.pid) },
        },
      });
    }, initDelay);
    return;
  }
  if (msg.method === "session/new") {
    const sessionId = "sess-" + process.pid + "-" + (++nextSession);
    sessions.set(sessionId, { cwd: msg.params.cwd });
    send({ id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/load") {
    const sessionId = msg.params.sessionId;
    if (sessionId === "fail-load") {
      send({ id: msg.id, error: { code: -32001, message: "load failed" } });
      return;
    }
    sessions.set(sessionId, { cwd: msg.params.cwd });
    for (let i = 1; i <= 5; i++) {
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "replay-" + i },
          },
        },
      });
    }
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/resume") {
    const sessionId = msg.params.sessionId;
    if (sessionId === "fail-resume") {
      send({ id: msg.id, error: { code: -32001, message: "resume failed" } });
      return;
    }
    sessions.set(sessionId, { cwd: msg.params.cwd });
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/close") {
    sessions.delete(msg.params.sessionId);
    closedSessions.push(msg.params.sessionId);
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "ASK_PERM") {
      const reqId = "perm-" + (++nextAgentReq);
      pendingPerm.set(reqId, () => {
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      });
      send({
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-1", title: "Run tool" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      return;
    }
    if (text === "CHECK_CLOSED") {
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "closed:" + closedSessions.join(",") },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok:" + text },
        },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

it.effect("reaps idle shared ACP processes after idle deadline without self-interruption", () =>
  Effect.gen(function* () {
    const script = makeAdvancedMockAgentScript();
    const scope = yield* Scope.make();
    let pid = 0;
    try {
      const rt = yield* AcpSessionRuntime.make({
        spawn: { command: process.execPath, args: ["-e", script] },
        cwd: "/tmp/idle-reap",
        clientInfo: { name: "t3-test", version: "0.0.1" },
        sharedProcessPoolKey: "pool-idle-reap",
        sharedProcessIdleMs: 40,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      const started = yield* rt.start();
      pid = Number(started.initializeResult.agentInfo?.version);
      assert.isTrue(Number.isInteger(pid) && pid > 0);
      yield* Scope.close(scope, Exit.void);

      yield* TestClock.adjust("50 millis");
      yield* Effect.promise(() =>
        expect.poll(() => isPidAlive(pid), { timeout: 2_000 }).toBe(false),
      );
    } finally {
      yield* Scope.close(scope, Exit.void);
      yield* closeSharedAcpProcesses("pool-idle-reap");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("recovers cleanly when the creator acquisition is interrupted during initialization", () =>
  Effect.gen(function* () {
    const script = makeAdvancedMockAgentScript();
    const scopeA = yield* Scope.make();
    const scopeB = yield* Scope.make();
    const scopeC = yield* Scope.make();
    try {
      const spawnStarted = yield* Deferred.make<void>();
      const opts = (
        cwd: string,
        markStart = false,
      ): AcpSessionRuntime.AcpSessionRuntimeOptions => ({
        spawn: {
          command: process.execPath,
          args: ["-e", script],
          env: { MOCK_INIT_DELAY_MS: "150" },
        },
        cwd,
        clientInfo: { name: "t3-test", version: "0.0.1" },
        sharedProcessPoolKey: "pool-interrupt-init",
        sharedProcessIdleMs: 50,
        ...(markStart
          ? {
              onBeforeSharedSpawn: () =>
                Deferred.succeed(spawnStarted, undefined).pipe(Effect.asVoid),
            }
          : {}),
      });
      const fiberA = yield* AcpSessionRuntime.make(opts("/tmp/int-a", true)).pipe(
        Effect.provideService(Scope.Scope, scopeA),
        Effect.forkChild,
      );
      yield* Deferred.await(spawnStarted);
      const fiberB = yield* AcpSessionRuntime.make(opts("/tmp/int-b")).pipe(
        Effect.provideService(Scope.Scope, scopeB),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiberA);

      const rtB = yield* Fiber.join(fiberB);
      const startedB = yield* rtB.start();
      const rtC = yield* AcpSessionRuntime.make(opts("/tmp/int-c")).pipe(
        Effect.provideService(Scope.Scope, scopeC),
      );
      const startedC = yield* rtC.start();
      assert.equal(
        startedB.initializeResult.agentInfo?.version,
        startedC.initializeResult.agentInfo?.version,
      );
    } finally {
      yield* Scope.close(scopeA, Exit.void);
      yield* Scope.close(scopeB, Exit.void);
      yield* Scope.close(scopeC, Exit.void);
      yield* closeSharedAcpProcesses("pool-interrupt-init");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "drains replay updates before loadSession returns, switches sessions without leaking or corrupting ownership, routes response acks to the originating lease, and fails cleanly on handler defects",
  () =>
    Effect.gen(function* () {
      const script = makeAdvancedMockAgentScript();
      const scopeA = yield* Scope.make();
      const scopeB = yield* Scope.make();
      const scopeDefect = yield* Scope.make();
      try {
        const acksA: Array<string> = [];
        const acksB: Array<string> = [];
        const makeOpts = (
          cwd: string,
          acks: Array<string>,
        ): AcpSessionRuntime.AcpSessionRuntimeOptions => ({
          spawn: { command: process.execPath, args: ["-e", script] },
          cwd,
          clientInfo: { name: "t3-test", version: "0.0.1" },
          sharedProcessPoolKey: "pool-adv-checks",
          sharedProcessIdleMs: 50,
          onOutgoingResponse: (requestId) =>
            Effect.sync(() => {
              acks.push(requestId);
            }),
        });

        const rtA = yield* AcpSessionRuntime.make(makeOpts("/tmp/adv-a", acksA)).pipe(
          Effect.provideService(Scope.Scope, scopeA),
        );
        const rtB = yield* AcpSessionRuntime.make(makeOpts("/tmp/adv-b", acksB)).pipe(
          Effect.provideService(Scope.Scope, scopeB),
        );

        const replayed: Array<string> = [];
        yield* rtA.handleSessionUpdate((n) =>
          Effect.yieldNow.pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(
              Effect.sync(() => {
                if (
                  n.update.sessionUpdate === "agent_message_chunk" &&
                  n.update.content.type === "text"
                ) {
                  replayed.push(n.update.content.text);
                }
              }),
            ),
          ),
        );
        yield* rtB.handleRequestPermission(() =>
          Effect.succeed({ outcome: { outcome: "selected", optionId: "allow" } }),
        );

        const startedA = yield* rtA.start();
        yield* rtB.start();

        // 1) Failed loadSession must preserve previous session ownership.
        const failedLoad = yield* Effect.exit(rtA.loadSession("fail-load"));
        assert.isTrue(Exit.isFailure(failedLoad));
        replayed.length = 0;
        yield* rtA.prompt({ prompt: [{ type: "text", text: "still-a" }] });
        assert.deepEqual(replayed, ["ok:still-a"]);

        // 2) Successful loadSession must drain all 5 replay updates BEFORE returning
        //    AND close the previous session.
        replayed.length = 0;
        yield* rtA.loadSession("loaded-sess-2");
        assert.deepEqual(replayed, ["replay-1", "replay-2", "replay-3", "replay-4", "replay-5"]);

        replayed.length = 0;
        yield* rtA.prompt({ prompt: [{ type: "text", text: "CHECK_CLOSED" }] });
        assert.isTrue(replayed[0]?.includes(startedA.sessionId));

        // 3) Native response acknowledgement must route to lease B (not creator lease A).
        yield* rtB.prompt({ prompt: [{ type: "text", text: "ASK_PERM" }] });
        assert.lengthOf(acksA, 0);
        assert.lengthOf(acksB, 1);

        // 4) Defective or interrupted session update handler must fail prompt cleanly instead of hanging.
        const rtDefect = yield* AcpSessionRuntime.make(makeOpts("/tmp/adv-c", [])).pipe(
          Effect.provideService(Scope.Scope, scopeDefect),
        );
        yield* rtDefect.handleSessionUpdate(() => Effect.die(new Error("boom handler defect")));
        yield* rtDefect.start();
        const defectOutcome = yield* Effect.exit(
          rtDefect.prompt({ prompt: [{ type: "text", text: "TRIGGER_DEFECT" }] }),
        );
        assert.isTrue(Exit.isFailure(defectOutcome));

        // 5) An interrupted session update handler while lease is alive must also fail prompt cleanly.
        const scopeInterrupt = yield* Scope.make();
        try {
          const rtInt = yield* AcpSessionRuntime.make(makeOpts("/tmp/adv-int", [])).pipe(
            Effect.provideService(Scope.Scope, scopeInterrupt),
          );
          yield* rtInt.handleSessionUpdate(() => Effect.interrupt);
          yield* rtInt.start();
          const intOutcome = yield* Effect.exit(
            rtInt.prompt({ prompt: [{ type: "text", text: "TRIGGER_INTERRUPT" }] }),
          );
          assert.isTrue(Exit.isFailure(intOutcome));
        } finally {
          yield* Scope.close(scopeInterrupt, Exit.void);
        }

        // 6) Lease B failing provisional load/resume must never disturb Lease A's committed routing.
        const failedB = yield* Effect.exit(rtB.resumeSession("fail-resume"));
        assert.isTrue(Exit.isFailure(failedB));
        replayed.length = 0;
        yield* rtA.prompt({ prompt: [{ type: "text", text: "after-b-failed" }] });
        assert.deepEqual(replayed, ["ok:after-b-failed"]);
      } finally {
        yield* Scope.close(scopeA, Exit.void);
        yield* Scope.close(scopeB, Exit.void);
        yield* Scope.close(scopeDefect, Exit.void);
        yield* closeSharedAcpProcesses("pool-adv-checks");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
