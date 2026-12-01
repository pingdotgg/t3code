// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node watch synchronizes the test with the worker thread.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The test needs paths for the worker to write.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import type { MilestoneEvent, PluginManifest, PluginInstallation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { supervise, type AutomationEntryLoader } from "./PluginAutomationHost.ts";

const fixture: PluginManifest = {
  apiVersion: 1,
  id: "arbitrary-fixture",
  name: "Arbitrary fixture",
  version: "1",
  contributes: {
    automation: [{ id: "fixture", trigger: "milestones", entrypoint: "custom.mjs" }],
  },
};

it.effect(
  "activates an arbitrary registered package and sends only scoped, redacted milestones",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-automation-test-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const events = yield* Queue.unbounded<MilestoneEvent>();
      const hub = { subscribe: () => Effect.succeed(Stream.fromQueue(events)) };

      const changes = yield* Queue.unbounded<ReadonlyArray<PluginInstallation>>();
      const loads = yield* Queue.unbounded<string>();
      const load: AutomationEntryLoader = async ({ manifest, entrypoint }) => {
        Queue.offerUnsafe(loads, `${manifest.id}/${entrypoint}`);
        return `
import { parentPort, workerData } from "node:worker_threads";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const file = (name) => join(workerData.stateDir, name);
parentPort.on("message", (event) => {
  if (event === "subscribed") { appendFileSync(file("ready"), "ready"); return; }
  appendFileSync(file("events"), JSON.stringify(event) + "\\n");
  parentPort.postMessage("ack");
});
parentPort.postMessage({ subscribe: ["chosen"] });
`;
      };
      yield* supervise(Stream.fromQueue(changes), [fixture], hub, dir, load).pipe(
        Effect.forkScoped,
      );
      const pendingFiles = NodeFSP.watch(dir, { signal: AbortSignal.timeout(4_000) });
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await pendingFiles.return?.();
        }),
      );
      const waitFor = (name: string) =>
        Effect.promise(async () => {
          for (;;) {
            const change = await pendingFiles.next();
            if (change.done) throw new Error("Directory watcher closed");
            if (change.value.filename === name) return;
          }
        });
      const ready = yield* waitFor("ready").pipe(Effect.forkScoped);
      const install = (manifest: PluginManifest): PluginInstallation => ({
        manifest,
        source: "catalog",
        enabled: true,
      });
      yield* Queue.offer(changes, [install({ ...fixture, id: "untrusted" }), install(fixture)]);
      expect(yield* Queue.take(loads)).toBe("arbitrary-fixture/custom.mjs");
      yield* Fiber.join(ready);
      const recorded = yield* waitFor("events").pipe(Effect.forkScoped);
      const event: MilestoneEvent = {
        id: "selected" as MilestoneEvent["id"],
        type: "thread.run_settled",
        runId: "run" as Extract<MilestoneEvent, { type: "thread.run_settled" }>["runId"],
        threadId: "chosen" as MilestoneEvent["threadId"],
        parentThreadId: null,
        projectId: null,
        actor: { type: "agent", label: "must not reach the plugin" },
        outcome: "completed",
        occurredAt: "2026-01-01T00:00:00.000Z",
        isSubagentChild: false,
      };
      yield* Queue.offer(events, {
        ...event,
        id: "outside" as MilestoneEvent["id"],
        threadId: "outside" as MilestoneEvent["threadId"],
      });
      yield* Queue.offer(events, event);
      yield* Fiber.join(recorded);
      yield* Queue.offer(changes, []);
      yield* Queue.offer(changes, [install(fixture)]);
      expect(yield* Queue.take(loads)).toBe("arbitrary-fixture/custom.mjs");
      const lines = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "events"), "utf8"),
      );
      expect(
        lines
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([{ type: "thread.run_settled", threadId: "chosen", outcome: "completed" }]);
    }).pipe(Effect.scoped),
);
