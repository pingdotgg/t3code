import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { capPillReply } from "./PillAnswer.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";

const ledgerAt = (baseDir: string, enabled = true) =>
  TandemTaskLedger.layer.pipe(
    Layer.provide(ServerSettingsService.layerTest({ tandemTaskLedgerEnabled: enabled })),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

/** Each call builds the ledger afresh over the same state directory, as a restart does. */
const withLedger = <A, E>(
  baseDir: string,
  run: (ledger: TandemTaskLedger.TandemTaskLedger["Service"]) => Effect.Effect<A, E>,
  enabled = true,
) =>
  TandemTaskLedger.TandemTaskLedger.pipe(
    Effect.flatMap(run),
    Effect.provide(ledgerAt(baseDir, enabled), { local: true }),
  );

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "t3-tandem-tasks-" }),
);

it.layer(NodeServices.layer)("TandemTaskLedger", (it) => {
  it.effect("adds, updates, lists and removes tasks that survive a reload", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const first = yield* withLedger(dir, (ledger) =>
        ledger.add({ title: "Ship", idempotencyKey: "ship" }),
      );
      const again = yield* withLedger(dir, (ledger) =>
        ledger.add({ title: "Ship", idempotencyKey: "ship" }),
      );
      expect(again).toEqual({ task: first.task, deduplicated: true });

      yield* withLedger(dir, (ledger) =>
        ledger.update({ id: "t-1", note: "CI running", addThreadIds: ["thread-a"] }),
      );
      const conflict = yield* withLedger(dir, (ledger) =>
        ledger.update({ id: "t-1", status: "done", expectedRevision: 1 }),
      ).pipe(Effect.flip);
      expect(conflict.message).toContain("retry with expectedRevision: 2");

      const listed = yield* withLedger(dir, (ledger) => ledger.list({}));
      expect(listed).toMatchObject({
        total: 1,
        truncated: false,
        tasks: [{ id: "t-1", revision: 2, note: "CI running", threadIds: ["thread-a"] }],
      });

      expect(
        yield* withLedger(dir, (ledger) => ledger.update({ id: "t-1", remove: true })),
      ).toEqual({ removed: true });
      const missing = yield* withLedger(dir, (ledger) => ledger.update({ id: "t-1" })).pipe(
        Effect.flip,
      );
      expect(missing.message).toContain("Call tandem_list_tasks");
      // Ids are never reused, and a removed task's key is free again.
      const next = yield* withLedger(dir, (ledger) =>
        ledger.add({ title: "Ship again", idempotencyKey: "ship" }),
      );
      expect(next.task.id).toBe("t-2");
    }),
  );

  it.effect("bounds the list and puts the oldest waiting tasks first", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* withLedger(dir, (ledger) =>
        Effect.gen(function* () {
          for (const [title, status] of [
            ["open", "open"],
            ["asked first", "waiting-on-user"],
            ["finished", "done"],
            ["asked later", "waiting-on-thread"],
          ] as const) {
            yield* ledger.add({ title, status });
            yield* TestClock.adjust("1 second");
          }
          const listed = yield* ledger.list({ limit: 2 });
          expect(listed).toMatchObject({ total: 3, truncated: true });
          expect(listed.tasks.map((task) => task.title)).toEqual(["asked first", "asked later"]);
          expect((yield* ledger.list({ limit: 0 })).tasks).toHaveLength(1);

          const summary = (yield* ledger.summaryForPrompt)!.split("\n");
          expect(summary.map((line) => line.split(" ")[0])).toEqual(["t-2", "t-4", "t-1"]);
          for (let index = 0; index < 10; index += 1) yield* ledger.add({ title: "more" });
          expect((yield* ledger.summaryForPrompt)!.split("\n")).toHaveLength(8);
        }),
      );
    }),
  );

  it.effect("refuses empty titles, and everything while turned off", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const untitled = yield* withLedger(dir, (ledger) => ledger.add({ title: "  " })).pipe(
        Effect.flip,
      );
      expect(untitled.message).toContain("needs a title");
      yield* withLedger(dir, (ledger) => ledger.add({ title: "Kept", threadIds: ["thread-a"] }));
      yield* withLedger(
        dir,
        (ledger) =>
          Effect.gen(function* () {
            const off = yield* ledger.list({}).pipe(Effect.flip);
            expect(off.message).toContain("turned off");
            expect(yield* ledger.summaryForPrompt).toBeUndefined();
            expect(yield* ledger.tasksForThread("thread-a")).toEqual([]);
          }),
        false,
      );
    }),
  );
});

describe("capPillReply", () => {
  it("cuts on a word boundary within the limit", () => {
    expect(capPillReply("Done.")).toBe("Done.");
    expect(capPillReply("alpha beta gamma delta", 14)).toBe("alpha beta…");
    expect(capPillReply("x".repeat(120))).toBe(`${"x".repeat(99)}…`);
  });
});
