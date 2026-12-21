import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Support from "../../testkit/McpToolkitSupport.ts";
import * as Providers from "../provider/testUtils/providerRegistryMock.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as Service from "./SwarmService.ts";
import * as Adapters from "./ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import migration from "../persistence/Migrations/174_MessageSwarms.ts";
import deliveryMigration from "../persistence/Migrations/175_SwarmDelivery.ts";
import steeringMigration from "../persistence/Migrations/176_SwarmSteering.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import { invalid, makeEngine, type Host, type Snapshot } from "./SwarmEngine.ts";
import { branchName, holdsWorktree, inspectWorktree } from "./SwarmHost.ts";

const environmentId = EnvironmentId.make("here");
const projectId = ProjectId.make("project");
const providerInstanceId = ProviderInstanceId.make("codex");
const actor = (name: string): McpThreadInvocationScope => ({
  environmentId,
  client: undefined,
  requestNamespace: name,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: { threadId: ThreadId.make(name), providerSessionId: name, providerInstanceId },
});
const owner = actor("owner");
const setup = Effect.fn("SwarmTest.setup")(function* (timeout = 600) {
  yield* migration;
  yield* deliveryMigration;
  yield* steeringMigration;
  const sent: Array<{ name: string; text: string; mode: "queue" | "steer" }> = [];
  const removed: string[] = [];
  const stopped: string[] = [];
  const snapshots = new Map<string, Partial<Snapshot>>();
  const host: Host = {
    here: environmentId,
    base: () => Effect.succeed({ projectId, baseCommit: "a".repeat(40), baseBranch: "main" }),
    launch: (_, s, input, from) =>
      Effect.succeed({
        threadId: ThreadId.make(input.name),
        providerInstanceId: input.target?.providerInstanceId ?? providerInstanceId,
        model: input.target?.model ?? "model",
        environmentId,
        options: input.target?.options ?? [],
        branch: from?.branch ?? branchName(s.swarmId, input.name),
        worktreePath: from?.worktreePath ?? "/" + input.name,
      }),
    snapshot: (_, p) =>
      Effect.succeed({
        worktreePath: p.worktreePath,
        branch: p.branch,
        busy: false,
        updatedAt: 0,
        runId: "first",
        failure: null,
        tokens: { input: 7, output: 2, total: 9, status: "complete" },
        quota: {
          checkedAt: "2026-01-01T00:00:00Z",
          windows: [
            {
              id: "week",
              label: "Weekly",
              kind: "weekly",
              status: "available",
              resetAt: null,
              usedPercent: 73,
            },
          ],
        },
        ...snapshots.get(p.name),
      }),
    isBusy: (_, p) =>
      Effect.succeed(snapshots.get(p?.name ?? "coordinator")?.busy ?? p?.state === "working"),
    send: (_, p, text, _key, mode) =>
      Effect.sync(() => {
        sent.push({ name: p?.name ?? "coordinator", text, mode });
      }),
    stop: (_, p) =>
      Effect.sync(() => {
        stopped.push(p.name);
      }),
    inspect: (_, p) =>
      Effect.succeed({
        name: p.name,
        worktreePath: p.worktreePath,
        branch: p.branch,
        dirty: p.name === "dirty",
        unmerged: p.name === "ahead",
        working: false,
      }),
    remove: (_, p) =>
      Effect.sync(() => {
        removed.push(p.name);
      }),
  };
  const engine = yield* makeEngine(host);
  const { swarm } = yield* engine.manage(owner, {
    action: "create",
    title: "Release",
    stallTimeoutSeconds: timeout,
  });
  const swarmId = swarm.swarmId;
  const add = (name: string, by = owner, from?: string) =>
    engine.manage(by, {
      action: "add",
      name,
      swarmId,
      brief: "Review",
      ...(from ? { workspace: "inherit" as const, inheritFrom: from } : {}),
      target: { providerInstanceId: ProviderInstanceId.make("account2"), model: "reviewer" },
    });
  const finish = (name: string) => engine.reconcile(swarmId, ThreadId.make(name));
  const messages = () => engine.page({ swarmId }).pipe(Effect.map((p) => p.messages));
  return { engine, host, sent, snapshots, removed, stopped, add, finish, swarmId, messages };
});
const layer = Layer.merge(NodeSqlite.layer({ filename: ":memory:" }), NodeCrypto.layerSecureRandom);
it.effect("persists unread deltas and delivers explicit wakes once the current turn finishes", () =>
  Effect.gen(function* () {
    const { engine, host, sent, swarmId, add, finish } = yield* setup();
    yield* add("one");
    yield* add("two");
    yield* finish("one");
    yield* finish("two");
    const quiet = yield* engine.post("user", {
      swarmId,
      text: "A quiet note @ONE @one @two @coordinator @everyone @all name@email.net",
    });
    expect(quiet).toMatchObject({
      mentions: ["one", "two", "coordinator", "everyone", "all"],
      wake: [],
      steer: [],
    });
    yield* engine.tick();
    expect(sent).toHaveLength(0);
    const first = yield* engine.post("user", {
      swarmId,
      text: "@ONE start",
      wake: ["@one", "ONE"],
    });
    expect(first).toMatchObject({ mentions: ["one"], wake: ["one"], steer: [] });
    expect(sent[0]?.mode).toBe("queue");
    expect(sent[0]?.text).not.toContain("swarm_read");
    expect(sent.map((r) => r.name)).toEqual(["one"]);
    expect(sent[0]?.text).toContain("A quiet note");
    yield* engine.post("user", { swarmId, text: "next", wake: ["one"] });
    yield* engine.post("user", { swarmId, text: "@one final", wake: ["one"] });
    expect(sent).toHaveLength(1);
    const restarted = yield* makeEngine(host);
    yield* restarted.reconcile(swarmId, ThreadId.make("one"));
    expect(sent).toHaveLength(2);
    expect(sent[1]?.mode).toBe("queue");
    expect(sent[1]?.text).toContain("next");
    expect(sent[1]?.text).toContain("final");
    expect(sent[1]?.text).not.toContain("start");
    const broadcast = yield* restarted.post(actor("one"), {
      swarmId,
      text: "@everyone status",
      wake: ["@everyone"],
    });
    expect(broadcast.wake).toEqual(["coordinator", "two"]);
    expect(
      sent
        .slice(2)
        .map((r) => r.name)
        .sort(),
    ).toEqual(["coordinator", "two"]);
    yield* restarted.manage("user", { action: "kill", name: "two", swarmId });
    const next = yield* restarted.post("user", {
      swarmId,
      text: "@everyone again",
      wake: ["everyone"],
    });
    expect(next.wake).toEqual(["coordinator", "one"]);
    yield* finish("one");
    expect(sent.filter((r) => r.name === "two")).toHaveLength(1);
    expect(sent.filter((r) => r.name === "coordinator")).toHaveLength(2);
    expect(
      (yield* restarted.manage(owner, { action: "status", swarmId })).peers.map((p) => p.state),
    ).toEqual(["working", "killed"]);
  }).pipe(Effect.provide(layer)),
);
it.effect("separates references from explicit delivery and round-trips the resolved roster", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent } = yield* setup();
    yield* add("writer");
    yield* add("busy");
    yield* add("idle");
    yield* add("gone");
    yield* finish("idle");
    yield* engine.manage(owner, { swarmId, action: "kill", name: "gone" });
    const note = yield* engine.post(actor("writer"), {
      swarmId,
      text: "Ask @coordinator about @busy and @everyone later.",
    });
    expect(note.mentions).toEqual(["coordinator", "busy", "everyone"]);
    expect(sent).toHaveLength(0);
    const target = yield* engine.post(actor("writer"), {
      swarmId,
      text: "Discuss @writer, not @gone",
      wake: ["@everyone", "busy"],
      steer: ["@BUSY", "busy", "@writer", "gone"],
    });
    expect(target).toMatchObject({
      mentions: ["writer", "gone"],
      wake: ["coordinator", "idle"],
      steer: ["busy"],
    });
    expect(sent.map(({ name, mode }) => [name, mode]).sort()).toEqual([
      ["busy", "steer"],
      ["coordinator", "queue"],
      ["idle", "queue"],
    ]);
    expect(sent.find((m) => m.name === "busy")?.text).toContain("Ask @coordinator");
    const resumed = yield* makeEngine(host);
    const result = yield* resumed.read(owner, { swarmId, afterSeq: note.seq });
    expect(result.messages).toEqual([target]);
    const again = yield* resumed.post(actor("writer"), {
      swarmId,
      text: "All live recipients",
      wake: ["everyone"],
      steer: ["@everyone"],
    });
    expect(again).toMatchObject({ mentions: [], wake: [], steer: ["coordinator", "busy", "idle"] });
    expect(sent.filter((m) => m.name === "busy").at(-1)).toMatchObject({
      mode: "steer",
      text: expect.stringContaining("All live recipients"),
    });
    expect(sent.filter((m) => m.name === "busy").at(-1)?.text).not.toContain("Discuss");
    expect(sent.some((m) => m.name === "writer" || m.name === "gone")).toBe(false);
    const self = yield* resumed.post(owner, {
      swarmId,
      text: "My own note",
      wake: ["@coordinator"],
      steer: ["coordinator"],
    });
    expect(self).toMatchObject({ wake: [], steer: [] });
    expect(sent).toHaveLength(6);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "steers busy coordinators, waits to wake them, and starts an idle steer target immediately",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent, snapshots } = yield* setup(0);
      yield* add("reader");
      yield* finish("reader");
      snapshots.set("coordinator", { busy: true });
      yield* engine.post("user", { swarmId, text: "urgent", steer: ["@coordinator", "reader"] });
      expect(sent).toContainEqual(expect.objectContaining({ name: "reader", mode: "queue" }));
      expect(sent).toContainEqual(expect.objectContaining({ name: "coordinator", mode: "steer" }));
      yield* engine.post("user", { swarmId, text: "after", wake: ["coordinator", "@reader"] });
      yield* engine.tick();
      expect(sent).toHaveLength(2);
      snapshots.set("coordinator", { busy: false });
      yield* engine.tick();
      yield* finish("reader");
      expect(sent.slice(2).map((m) => m.mode)).toEqual(["queue", "queue"]);
      for (const item of sent.slice(2)) {
        expect(item.text).toContain("after");
        expect(item.text).not.toContain("urgent");
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries a failed steer with the original key, then keeps a later wake for the next turn",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, sent, snapshots } = yield* setup(0);
      yield* add("worker");
      snapshots.set("worker", { busy: true });
      const attempts: { key: string; text: string; mode: string }[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        if (p) attempts.push({ key, text, mode });
        if (p && attempts.length === 1) return Effect.fail(invalid("temporary failure"));
        return send(s, p, text, key, mode);
      };
      const urgent = yield* engine.post("user", { swarmId, text: "urgent", steer: ["worker"] });
      expect(attempts[0]?.mode).toBe("steer");
      expect((yield* engine.details(swarmId)).peers[0]?.lastReadSeq).toBe(0);
      yield* engine.post("user", { swarmId, text: "next turn", wake: ["worker"] });
      const resumed = yield* makeEngine(host);
      yield* TestClock.adjust("10 seconds");
      yield* resumed.tick();
      yield* resumed.tick();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect((yield* resumed.details(swarmId)).peers[0]?.lastReadSeq).toBe(urgent.seq);
      snapshots.set("worker", { busy: false });
      yield* resumed.reconcile(swarmId, ThreadId.make("worker"));
      expect(sent.at(-1)).toMatchObject({
        name: "worker",
        mode: "queue",
        text: expect.stringContaining("next turn"),
      });
      expect(sent.at(-1)?.text).not.toContain("urgent");
    }).pipe(Effect.provide(layer)),
);

it.effect("continues a truncated steer while busy without steering a subsequent wake", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, sent } = yield* setup(0);
    yield* add("busy");
    yield* engine.read(actor("busy"), { swarmId });
    const urgent = yield* engine.post("user", {
      swarmId,
      text: "begin " + "z".repeat(14000) + " end",
      steer: ["busy"],
    });
    expect(sent[0]).toMatchObject({ mode: "steer", text: expect.stringContaining("swarm_read") });
    const resumed = yield* makeEngine(host);
    yield* resumed.post("user", { swarmId, text: "later", wake: ["busy"] });
    yield* resumed.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ mode: "steer", text: expect.stringContaining(" end") });
    expect(sent[1]?.text).not.toContain("later");
    expect(sent[1]?.text).not.toContain("swarm_read");
    expect((yield* resumed.details(swarmId)).peers[0]?.lastReadSeq).toBe(urgent.seq);
    yield* resumed.reconcile(swarmId, ThreadId.make("busy"));
    expect(sent[2]).toMatchObject({ mode: "queue", text: expect.stringContaining("later") });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses impersonation and duplicate peers, orders concurrent posts and preserves oversized rows for reading",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent } = yield* setup();
      yield* add("reader");
      yield* finish("reader");
      expect((yield* Effect.result(add("reader")))._tag).toBe("Failure");
      expect(
        (yield* Effect.result(engine.post(actor("outsider"), { swarmId, text: "fake" })))._tag,
      ).toBe("Failure");
      yield* Effect.forEach([1, 2, 3], (n) => engine.post("user", { swarmId, text: String(n) }), {
        concurrency: "unbounded",
      });
      const text = "@reader " + "x".repeat(17000);
      yield* engine.post("user", {
        swarmId,
        text,
        wake: ["reader"],
        attachments: [{ commit: "abcdef0" }],
      });
      expect(sent[0]?.text.length).toBeLessThan(12000);
      expect(sent[0]?.text).toContain("Read the remaining messages with swarm_read afterSeq=4.");
      expect(sent[0]?.text).not.toContain("11500");
      const page = yield* engine.read(actor("reader"), { swarmId });
      expect(page.messages.map((m) => m.text)).toEqual([text]);
      expect((yield* engine.page({ swarmId })).messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
      expect((yield* engine.read(actor("reader"), { swarmId })).messages).toEqual([]);
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "reports quota and crash failures once per run to the coordinator and distinct spawner",
  () =>
    Effect.gen(function* () {
      const { add, finish, messages, snapshots, sent, engine, swarmId } = yield* setup();
      yield* add("lead");
      yield* add("worker", actor("lead"));
      yield* finish("lead");
      snapshots.set("worker", { failure: "Quota exhausted" });
      yield* finish("worker");
      yield* finish("worker");
      const errors = (yield* messages()).filter((m) => m.kind === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        mentions: ["coordinator", "lead"],
        wake: ["coordinator", "lead"],
        steer: [],
        text: expect.stringMatching(/worker.*account2.*reviewer.*Quota exhausted/),
      });
      expect(sent.map((s) => s.name).sort()).toEqual(["coordinator", "lead"]);
      expect((yield* engine.details(swarmId)).peers[1]).toMatchObject({
        state: "error",
        lastError: "Quota exhausted",
      });
      snapshots.set("lead", { failure: "Provider crashed" });
      yield* finish("lead");
      expect((yield* messages()).at(-1)).toMatchObject({
        mentions: ["coordinator"],
        wake: ["coordinator"],
        steer: [],
      });
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "preflights all peers before cleanup, retains inherited folders and rolls up account observations",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, removed, messages } = yield* setup();
      yield* add("clean");
      yield* add("dirty");
      yield* add("ahead");
      yield* add("review", owner, "clean");
      const guarded = yield* engine.manage(owner, { swarmId, action: "settle" });
      expect(guarded.swarm.status).toBe("active");
      expect(guarded.stranded?.map((p) => p.name)).toEqual(["dirty", "ahead"]);
      expect(guarded.notice).toContain("force: true");
      expect(removed).toEqual([]);
      const result = yield* engine.manage("user", { swarmId, action: "settle", force: true });
      expect(removed).toEqual(["clean", "dirty", "ahead"]);
      expect(result.tokens).toEqual({ input: 28, output: 8, total: 36, status: "complete" });
      expect(result.peers[0]?.quota?.windows[0]?.usedPercent).toBe(73);
      expect(result.swarm.status).toBe("settled");
      expect((yield* messages()).at(-1)?.text).toContain("73");
      expect((yield* Effect.result(engine.post("user", { swarmId, text: "@everyone" })))._tag).toBe(
        "Failure",
      );
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "deduplicates stall episodes, resets on run or board activity and supports disabling",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent, messages } = yield* setup(5);
      yield* add("lead");
      yield* add("stuck", actor("lead"));
      yield* finish("lead");
      yield* TestClock.adjust("4 seconds");
      yield* engine.tick();
      expect(sent).toEqual([]);
      yield* TestClock.adjust("1 second");
      yield* engine.tick();
      yield* engine.tick();
      expect(sent.map((s) => s.name).sort()).toEqual(["coordinator", "lead"]);
      expect((yield* messages()).at(-1)).toMatchObject({
        kind: "system",
        wake: ["coordinator", "lead"],
        steer: [],
        text: expect.stringContaining("stallTimeoutSeconds=5"),
      });
      yield* engine.activity(ThreadId.make("stuck"), yield* Clock.currentTimeMillis);
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(2);
      yield* finish("lead");
      expect(sent.filter((s) => s.name === "lead")).toHaveLength(2);
      yield* finish("lead");
      yield* finish("stuck");
      yield* engine.post("user", { swarmId, text: "quiet now" });
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(3);
      expect((yield* messages()).at(-1)).toMatchObject({
        wake: ["coordinator"],
        steer: [],
        text: expect.stringContaining("No peers"),
      });
      yield* engine.post("user", { swarmId, text: "another episode" });
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(4);
      yield* engine.manage(owner, { swarmId, action: "configure", stallTimeoutSeconds: 0 });
      yield* add("sleepy");
      yield* TestClock.adjust("1 hour");
      yield* engine.tick();
      yield* finish("sleepy");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(4);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries the original wake after a dispatch failure and restart even with alerts disabled",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, finish, messages } = yield* setup(0);
      yield* add("worker");
      yield* finish("worker");
      const attempts: { key: string; text: string }[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        if (!p) return send(s, p, text, key, mode);
        attempts.push({ key, text });
        return attempts.length === 1
          ? Effect.fail(invalid("delivery uncertain"))
          : send(s, p, text, key, mode);
      };
      const trigger = yield* engine.post("user", {
        swarmId,
        text: "@worker check this",
        wake: ["worker"],
      });
      expect((yield* engine.details(swarmId)).peers[0]).toMatchObject({
        state: "error",
        lastReadSeq: 0,
      });
      yield* engine.post("user", { swarmId, text: "unrelated update" });
      expect(attempts).toHaveLength(1);
      const resumed = yield* makeEngine(host);
      yield* TestClock.adjust("10 seconds");
      yield* resumed.tick();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect((yield* resumed.details(swarmId)).peers[0]).toMatchObject({
        state: "working",
        lastReadSeq: trigger.seq,
      });
      yield* resumed.reconcile(swarmId, ThreadId.make("worker"));
      expect(attempts).toHaveLength(2);
      expect((yield* messages()).filter((m) => m.kind === "error")).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "continues past both page and character boundaries until the triggering mention arrives",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, finish, sent } = yield* setup(0);
      const keys: string[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        keys.push(key);
        return send(s, p, text, key, mode);
      };
      yield* add("reader");
      yield* finish("reader");
      for (let n = 1; n < 50; n++) yield* engine.post("user", { swarmId, text: "note " + n });
      yield* engine.post("user", {
        swarmId,
        text: "@reader @coordinator oldest mention",
        wake: ["reader", "coordinator"],
      });
      expect(sent).toHaveLength(2);
      expect(sent.every((s) => !s.text.includes("oldest mention"))).toBe(true);
      yield* engine.tick();
      expect(sent[2]).toMatchObject({
        name: "coordinator",
        text: expect.stringContaining("oldest mention"),
      });
      yield* finish("reader");
      expect(sent[3]).toMatchObject({
        name: "reader",
        text: expect.stringContaining("oldest mention"),
      });
      yield* finish("reader");
      const oversized = yield* engine.post("user", {
        swarmId,
        text: "first part " + "x".repeat(15000) + " @reader last part",
        wake: ["reader"],
      });
      expect(sent[4]?.text).toContain("first part");
      expect(sent[4]?.text).not.toContain("last part");
      expect((yield* engine.details(swarmId)).peers[0]?.lastReadSeq).toBe(oversized.seq - 1);
      const restarted = yield* makeEngine(host);
      yield* restarted.reconcile(swarmId, ThreadId.make("reader"));
      expect(sent[5]?.text).toContain("@reader last part");
      expect(sent[5]?.text).not.toContain("first part");
      expect((yield* restarted.details(swarmId)).peers[0]?.lastReadSeq).toBe(oversized.seq);
      yield* finish("reader");
      expect(sent).toHaveLength(6);
      expect(new Set(keys).size).toBe(6);
    }).pipe(Effect.provide(layer)),
);

it.effect("an idle recipient starts a new turn when a failed steer is retried", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, sent, snapshots } = yield* setup(0);
    yield* add("recipient");
    const send = host.send;
    const modes: string[] = [];
    host.send = (s, p, text, key, mode) => {
      if (p) modes.push(mode);
      if (p && modes.length === 1) return Effect.fail(invalid("turn ended"));
      return send(s, p, text, key, mode);
    };
    yield* engine.post("user", { swarmId, text: "important", steer: ["recipient"] });
    snapshots.set("recipient", { busy: false });
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect(modes).toEqual(["steer", "queue"]);
    expect(sent.at(-1)).toMatchObject({
      name: "recipient",
      mode: "queue",
      text: expect.stringContaining("important"),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("an unwakeable coordinator does not rearm the quiet watchdog or flood the board", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, messages } = yield* setup(5);
    const send = host.send;
    let attempts = 0;
    host.send = () => {
      attempts++;
      return Effect.fail(invalid("archived coordinator"));
    };
    yield* TestClock.adjust("5 seconds");
    yield* engine.tick();
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect(attempts).toBe(3);
    expect((yield* messages()).map((m) => m.kind)).toEqual(["system", "error"]);
    host.send = send;
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect((yield* messages()).map((m) => m.kind)).toEqual(["system", "error"]);
    yield* engine.post("user", { swarmId, text: "new activity" });
    yield* TestClock.adjust("5 seconds");
    yield* engine.tick();
    expect((yield* messages()).filter((m) => m.kind === "system")).toHaveLength(2);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "settlement preserves an idle parent's worktree for background tasks and live child work",
  () =>
    Effect.gen(function* () {
      const { host, engine, add, finish, removed, swarmId } = yield* setup();
      const idle = { activeRunId: null, status: "completed", pendingBackgroundTasks: [] } as const;
      const live = new Map([
        [
          "background",
          holdsWorktree(
            { ...idle, pendingBackgroundTasks: [{ taskId: "pending", kind: "command" }] },
            [],
            [],
          ),
        ],
        ["native", holdsWorktree({ ...idle, runningSubagentCount: 1 }, [], [])],
        ["delegated", holdsWorktree(idle, [], [{ status: "running" }])],
        ["queued", holdsWorktree(idle, [{ status: "queued", queueHeld: false }], [])],
      ]);
      expect(
        holdsWorktree(idle, [{ status: "queued", queueHeld: true }], [{ status: "completed" }]),
      ).toBe(false);
      const inspect = host.inspect;
      host.inspect = (s, p) =>
        inspect(s, p).pipe(
          Effect.map((check) => ({ ...check, working: live.get(p.name) ?? false })),
        );
      for (const name of live.keys()) {
        yield* add(name);
        yield* finish(name);
      }
      const blocked = yield* engine.manage(owner, { action: "settle", swarmId });
      expect(blocked.stranded?.map((p) => p.name)).toEqual([...live.keys()]);
      expect(removed).toEqual([]);
      live.clear();
      expect((yield* engine.manage(owner, { action: "settle", swarmId })).swarm.status).toBe(
        "settled",
      );
      expect(removed).toHaveLength(4);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "resumes partial cleanup without restoring a removed checkout from stale thread metadata",
  () =>
    Effect.gen(function* () {
      const { host, engine, add, swarmId, snapshots, removed } = yield* setup();
      yield* add("first");
      yield* add("second");
      const remove = host.remove;
      host.remove = (s, p, force) =>
        p.name === "second" ? Effect.fail(invalid("temporarily locked")) : remove(s, p, force);
      const settle = { swarmId, action: "settle" } as const;
      expect((yield* Effect.result(engine.manage(owner, settle)))._tag).toBe("Failure");
      expect(removed).toEqual(["first"]);
      snapshots.set("first", { worktreePath: "/first" });
      const resumed = yield* makeEngine(host);
      yield* resumed.reconcile(swarmId, ThreadId.make("first"));
      expect((yield* resumed.details(swarmId)).peers[0]?.worktreePath).toBeNull();
      host.remove = remove;
      const inspect = host.inspect;
      host.inspect = (s, p) =>
        p.name === "first" ? Effect.fail(invalid("stale checkout")) : inspect(s, p);
      expect((yield* resumed.manage(owner, settle)).swarm.status).toBe("settled");
      expect(removed).toEqual(["first", "second"]);
    }).pipe(Effect.provide(layer)),
);

it.effect("replays linked post and read replies across transport loss and an owner restart", () =>
  Effect.gen(function* () {
    const { host, engine, add, swarmId, sent, messages } = yield* setup();
    const peer = (yield* add("remote")).peers[0]!;
    const post = {
      id: "post",
      command: {
        type: "post",
        input: { swarmId, text: "@coordinator only once", wake: ["coordinator"] },
      },
    } as const;
    const original = yield* engine.linkedRequest(peer, post);
    const resumed = yield* makeEngine(host);
    expect(yield* resumed.lastReply(peer)).toEqual(original);
    expect(yield* resumed.linkedRequest(peer, post)).toEqual(original);
    expect((yield* messages()).filter((m) => m.kind === "message")).toHaveLength(1);
    expect(sent).toHaveLength(1);
    yield* resumed.acknowledge(peer, post.id);
    const read = { id: "read", command: { type: "read", input: { swarmId, limit: 1 } } } as const;
    const first = yield* resumed.linkedRequest(peer, read);
    expect(first.result).toMatchObject({ nextSeq: 1, hasMore: true });
    const restarted = yield* makeEngine(host);
    yield* restarted.acknowledge(peer, post.id);
    expect(yield* restarted.linkedRequest(peer, read)).toEqual(first);
    expect((yield* restarted.details(swarmId)).peers[0]?.lastReadSeq).toBe(1);
    yield* restarted.acknowledge(peer, read.id);
    expect(yield* restarted.lastReply(peer)).toBeUndefined();
    const second = yield* restarted.linkedRequest(peer, { ...read, id: "read-next" });
    expect(second.result).toMatchObject({ nextSeq: 2, hasMore: false });
  }).pipe(Effect.provide(layer)),
);

const gitLayer = Git.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "swarm-git-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
it.live(
  "checks untracked files and commits in a real prepared worktree against a moving base",
  () =>
    Effect.gen(function* () {
      const git = yield* Git.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(dir, "project");
      yield* fs.makeDirectory(cwd);
      const run = (root: string, ...args: string[]) =>
        git.execute({ cwd: root, operation: "Swarm.fixture", args });
      yield* run(cwd, "init", "-b", "main");
      yield* run(cwd, "config", "user.name", "Worker");
      yield* run(cwd, "config", "user.email", "worker@example.com");
      yield* run(cwd, "commit", "--allow-empty", "-m", "base");
      const baseCommit = (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
      const branch = branchName("demo", "worker");
      const worktreePath = path.join(dir, "worker");
      yield* git.createWorktree({
        cwd,
        path: worktreePath,
        refName: baseCommit,
        newRefName: branch,
      });
      const inspect = inspectWorktree(
        git,
        fs,
        cwd,
        worktreePath,
        { name: "worker", worktreePath, branch, working: false, dirty: false, unmerged: false },
        { baseBranch: "main", baseCommit },
      );
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: false });
      yield* fs.writeFileString(path.join(worktreePath, "new.txt"), "work");
      expect((yield* inspect).dirty).toBe(true);
      yield* run(worktreePath, "add", "new.txt");
      yield* run(worktreePath, "commit", "-m", "change");
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: true });
      yield* git.removeWorktree({ cwd, path: worktreePath, force: false });
      expect(yield* fs.exists(worktreePath)).toBe(false);
      expect(yield* inspect).toMatchObject({ worktreePath: null, dirty: false, unmerged: true });
      yield* run(cwd, "merge", "--ff-only", branch);
      expect(yield* inspect).toMatchObject({ worktreePath: null, dirty: false, unmerged: false });
    }).pipe(Effect.scoped, Effect.provide(gitLayer)),
);

it.live(
  "launches from the pinned commit and sends a mid-turn board update through the provider steer path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const model = "reviewer";
      const turns: Support.ScriptedStartedTurn[] = [];
      const steered: string[] = [];
      const scripted = Support.makeScriptedProviderAdapter({
        driver,
        instanceId,
        model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns,
      });
      const adapter: typeof scripted = {
        ...scripted,
        openSession: (input) =>
          scripted.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              steerTurn: ({ message }) =>
                Effect.sync(() => {
                  steered.push(message.text);
                }),
            })),
          ),
      };
      const services = Service.layer.pipe(
        Layer.provideMerge(
          Support.makeMcpTestBaseLayer({
            providerRegistry: Providers.layer([
              {
                instanceId,
                driver,
                enabled: true,
                installed: true,
                version: "test",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
                slashCommands: [],
                skills: [],
              },
            ]),
            adapterRegistry: Adapters.layerFromAdapters([adapter]),
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
      );
      yield* Effect.gen(function* () {
        const git = yield* Git.GitVcsDriver;
        const projects = yield* ProjectService;
        const threads = yield* ThreadManagementService;
        const service = yield* Service.SwarmService;
        const run = (...args: string[]) =>
          git.execute({ cwd, operation: "Swarm.launchFixture", args });
        yield* run("init", "-b", "main");
        yield* run("config", "user.name", "Worker");
        yield* run("config", "user.email", "worker@example.com");
        yield* run("commit", "--allow-empty", "-m", "base");
        yield* projects.create({
          commandId: CommandId.make("project"),
          projectId,
          title: "Repository",
          workspaceRoot: cwd,
        });
        yield* threads.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          threadId: owner.thread.threadId,
          projectId,
          commandId: CommandId.make("owner"),
          modelSelection: { instanceId, model },
          title: "Owner",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
        });
        const scope = {
          ...owner,
          environmentId: EnvironmentId.make("env-local"),
          thread: { ...owner.thread, providerInstanceId: instanceId },
        };
        const { swarm } = yield* service.manage(scope, { action: "create", title: "Review" });
        yield* run("commit", "--allow-empty", "-m", "later");
        const added = yield* service.manage(scope, {
          action: "add",
          name: "dev",
          brief: "Review",
          swarmId: swarm.swarmId,
        });
        const peer = added.peers[0]!;
        const { threadId } = peer;
        yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        expect(thread.branch).toBe(branchName(swarm.swarmId, "dev"));
        expect(thread.worktreePath).toBeTruthy();
        const worktree = thread.worktreePath!;
        expect((yield* git.resolveCommit({ cwd: worktree, revision: "HEAD" })).commitSha).toBe(
          swarm.baseCommit,
        );
        expect((yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha).not.toBe(
          swarm.baseCommit,
        );

        const worker = yield* OrchestrationEffectWorkerV2;
        yield* worker.drain();
        yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );
        const swarmId = swarm.swarmId;
        yield* service.post("user", { swarmId, text: "A reference to @dev." });
        yield* worker.drain();
        expect(steered).toEqual([]);
        yield* service.post("user", { swarmId, text: "Urgent board update", steer: ["dev"] });
        yield* worker.drain();
        expect(steered).toHaveLength(1);
        expect(steered[0]).toContain("A reference to @dev.");
        expect(steered[0]).toContain("Urgent board update");
        yield* service.post("user", { swarmId, text: "After your turn", wake: ["dev"] });
        yield* worker.drain();
        expect(steered).toHaveLength(1);
        expect(turns).toHaveLength(1);
        expect((yield* threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
