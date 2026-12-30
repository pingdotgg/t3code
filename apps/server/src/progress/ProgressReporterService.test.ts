import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProgressHttpInput,
  ProgressReportHttpInput,
  ProgressTaskSnapshot,
} from "@t3tools/contracts/progress";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { hostCpuPercent, reportedCpuPercent } from "../resourceTelemetry/hostCpu.ts";
import { parseProcMetrics } from "./processTreeMetrics.ts";
import * as ProgressReporterService from "./ProgressReporterService.ts";

const report = Schema.decodeEffect(ProgressReportHttpInput);
const decodeTask = Schema.decodeEffect(ProgressTaskSnapshot);
const testLayer = ProgressReporterService.layer.pipe(
  Layer.provide(NodeServices.layer),
  Layer.provide(
    Layer.effect(
      ServerConfig,
      Effect.gen(function* () {
        const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        return { port: 13773, stateDir } as ServerConfig["Service"];
      }),
    ).pipe(Layer.provide(NodeServices.layer)),
  ),
);

describe("ProgressReporterService", () => {
  it.effect(
    "ingests HTTP and terminal OSC/Ninja progress, computes env, and dismisses cleanly",
    () =>
      Effect.gen(function* () {
        const svc = yield* ProgressReporterService.ProgressReporterService;
        const env = svc.environmentFor({ threadId: "th-1", terminalId: "term-1" });
        assert.strictEqual(env.AKCODE_PROGRESS, "1");
        assert.strictEqual(env.AKCODE_PROGRESS_VERSION, "2");
        assert.strictEqual(env.T3CODE_THREAD_ID, "th-1");
        assert.strictEqual(env.T3CODE_TERMINAL_ID, "term-1");
        assert.strictEqual(env.T3CODE_PROGRESS_URL, "http://127.0.0.1:13773/api/progress");
        assert.isUndefined(env.T3CODE_HOST);
        assert.isUndefined(env.T3CODE_PORT);
        assert.strictEqual(env.T3CODE_PROGRESS_TOKEN, svc.token);

        yield* svc.reportHttp({
          id: "oneios-build",
          threadId: "th-1",
          label: "oneios-tool",
          detail: "Packaging firmware",
          percent: 45,
          etaSeconds: 90,
        });

        svc.ingestTerminalOutput({
          threadId: "th-1",
          terminalId: "term-1",
          chunk: "[ 60% 600/1000] target C++: surfaceflinger\r\n",
        });

        const list = yield* svc.listTasks({ threadId: "th-1" });
        assert.strictEqual(list.tasks.length, 2);
        const httpTask = list.tasks.find((t) => t.id === "oneios-build");
        const termTask = list.tasks.find((t) => t.id === "term:th-1:term-1");
        assert.strictEqual(httpTask?.percent, 45);
        assert.strictEqual(httpTask?.etaSeconds, 90);
        assert.strictEqual(termTask?.percent, 60);
        assert.strictEqual(termTask?.current, 600);
        assert.strictEqual(termTask?.total, 1000);

        const dismissed = yield* svc.dismissTask({ id: "oneios-build" });
        assert.isTrue(dismissed.dismissed);
        const after = yield* svc.listTasks({ threadId: "th-1" });
        assert.strictEqual(after.tasks.length, 1);
      }).pipe(Effect.provide(testLayer)),
  );
});

it.effect(
  "syncs lanes and updates a single worker without overwriting siblings or other builds",
  () =>
    Effect.gen(function* () {
      const svc = yield* ProgressReporterService.ProgressReporterService;
      const parent = { id: "rom", label: "ROM", threadId: "th-1" };
      const other = yield* svc.reportHttp(
        yield* report({ id: "release", label: "Release", threadId: "th-2", percent: 30 }),
      );
      const { lanes: _, ...legacy } = other;
      assert.deepEqual((yield* decodeTask(legacy)).lanes, []);
      yield* svc.reportHttp(
        yield* report({
          ...parent,
          lanes: [
            { id: "a", label: "Kernel", percent: 10 },
            {
              id: "b",
              label: "Vendor",
              percent: 40,
              etaSeconds: 15,
              resources: { cpuPercent: 10 },
            },
          ],
        }),
      );
      yield* TestClock.adjust("10 seconds");
      const task = yield* svc.reportHttp(
        yield* report({ ...parent, laneId: "a", percent: 20, resources: { cpuPercent: 40 } }),
      );
      assert.strictEqual(task.lanes.length, 2);
      assert.strictEqual(task.lanes[0]?.label, "Kernel");
      assert.strictEqual(task.lanes[0]?.etaSeconds, 80);
      assert.strictEqual(task.etaSeconds, 80);
      assert.strictEqual(task.resources?.cpuPercent, 50);
      assert.strictEqual(task.percent, 30);
      assert.strictEqual((yield* svc.listTasks({})).tasks.length, 2);
      assert.strictEqual((yield* svc.listTasks({ threadId: "th-1" })).tasks.length, 1);
      const sync = yield* svc.reportHttp({
        ...parent,
        percent: 70,
        etaSeconds: 12,
        lanes: [{ id: "a", label: "Kernel", percent: 55 }],
      });
      assert.strictEqual(sync.lanes.length, 1);
      assert.strictEqual(sync.percent, 70);
      assert.strictEqual(sync.etaSeconds, 12);
    }).pipe(Effect.provide(testLayer)),
);

it("shows the share of total host CPU even with hundreds of software threads", () => {
  assert.strictEqual(reportedCpuPercent(200), hostCpuPercent(200));
  assert.strictEqual(reportedCpuPercent(25), 25);
  assert.strictEqual(hostCpuPercent(1776, 32), 55.5);
  assert.strictEqual(hostCpuPercent(20000, 32), 100);
  assert.strictEqual(hostCpuPercent(100, 8), 12.5);
});

it.effect("starts estimates on dispatch and leaves milestone-only lanes untimed", () =>
  Effect.gen(function* () {
    const svc = yield* ProgressReporterService.ProgressReporterService;
    const parent = { id: "release", label: "Release" };
    const worker = { ...parent, laneId: "apk" };
    yield* svc.reportHttp({
      ...parent,
      lanes: [{ id: "apk", label: "Android", percent: 0, state: "paused" }],
    });
    yield* TestClock.adjust("210 seconds");
    const first = yield* svc.reportHttp({ ...worker, percent: 2 });
    assert.isNull(first.etaSeconds);
    assert.strictEqual(first.lanes[0]?.startedAt, first.updatedAt);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual((yield* svc.reportHttp({ ...worker, percent: 12 })).etaSeconds, 88);
    yield* TestClock.adjust("15 seconds");
    assert.isNull((yield* svc.reportHttp({ ...worker, percent: 15, etaSeconds: null })).etaSeconds);
    yield* svc.reportHttp({ ...parent, etaSeconds: 120 });
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual(
      (yield* svc.reportHttp({ ...worker, percent: 16, etaSeconds: null })).etaSeconds,
      90,
    );
    yield* TestClock.adjust("91 seconds");
    assert.isNull((yield* svc.listTasks({})).tasks[0]?.etaSeconds);
  }).pipe(Effect.provide(testLayer)),
);

it("parses proc counters even for a process name containing parentheses", () => {
  const row = parseProcMetrics(
    "99 (cc) worker) S 1 2 3 4 5 6 7 8 9 10 23 7 0 0 0 0 3 0 456 0",
    "VmRSS: 123 kB\nVmHWM: 456 kB\nThreads: 3\n",
    "read_bytes: 120\nwrite_bytes: 240\n",
  );
  assert.deepEqual(row?.usage, {
    memoryBytes: 123 * 1024,
    peakMemoryBytes: 456 * 1024,
    threadCount: 3,
    processCount: 1,
  });
  assert.deepEqual(row?.counters, { start: "456", cpuMs: 300, read: 120, write: 240 });
});

it.effect("only cancels the same thread's current exclusive reporter attempt", () =>
  Effect.gen(function* () {
    const svc = yield* ProgressReporterService.ProgressReporterService;
    const first = {
      id: "rom",
      threadId: "release",
      attemptId: "first",
      label: "ROM",
      kind: "download" as const,
      transferTarget: "cdn.example.com",
      ui: { presentation: "expanded" as const, showSpeed: false },
      rate: 2048,
      rateUnit: "B/s",
      lanes: [
        {
          id: "file",
          label: "ZIP",
          rate: 2048,
          rateUnit: "B/s",
          percent: 40,
          ui: { showSpeed: true },
        },
      ],
    };
    const cancel = {
      action: "cancel" as const,
      id: first.id,
      threadId: first.threadId,
      attemptId: first.attemptId,
    };
    const decode = Schema.decodeUnknownOption(ProgressHttpInput);
    assert.isTrue(Option.isNone(decode({ ...cancel, attemptId: undefined, label: "Cancelled" })));
    assert.isTrue(Option.isSome(decode(cancel)));
    const posted = yield* svc.reportHttp(yield* report(first));
    const snapshot = yield* decodeTask(posted);
    assert.strictEqual(snapshot.kind, "download");
    assert.strictEqual(snapshot.transferTarget, first.transferTarget);
    assert.deepEqual(snapshot.ui, first.ui);
    assert.deepEqual(snapshot.lanes[0]?.ui, { showSpeed: true });
    const checking = yield* svc.reportHttp({
      id: first.id,
      threadId: first.threadId,
      attemptId: first.attemptId,
      label: first.label,
      lanes: [],
    });
    assert.deepEqual(checking.lanes, []);
    assert.isUndefined(checking.transferTarget);
    assert.isUndefined(checking.ui);
    assert.isNull(checking.rate);
    assert.isNull(checking.rateUnit);
    yield* svc.reportHttp({ ...first, attemptId: "second" });
    assert.isFalse((yield* svc.cancelHttp(cancel)).dismissed);
    const current = { ...cancel, attemptId: "second" };
    assert.isFalse((yield* svc.cancelHttp({ ...current, threadId: "other" })).dismissed);
    yield* svc.reportHttp({ ...first, id: "sibling" });
    assert.isTrue((yield* svc.cancelHttp(current)).dismissed);
    assert.isFalse((yield* svc.cancelHttp(current)).dismissed);
    assert.deepEqual(
      (yield* svc.listTasks({ threadId: first.threadId })).tasks.map((t) => t.id),
      ["sibling"],
    );
    assert.deepEqual(
      (yield* svc.listTasks({ threadId: first.threadId, includeHistory: true })).tasks,
      [],
    );
    yield* svc.reportHttp({ id: "sibling", label: "ROM", laneId: "child", percent: 20 });
    assert.isFalse((yield* svc.cancelHttp({ ...cancel, id: "sibling" })).dismissed);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("uses fresh reports before falling back to cached Linux process samples", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const svc = yield* ProgressReporterService.ProgressReporterService;
    yield* svc.reportHttp({
      id: "host",
      label: "Host",
      pid: process.pid,
      resources: { memoryBytes: 42 },
    });
    const usage = () => svc.listTasks({}).pipe(Effect.map((result) => result.tasks[0]?.resources));
    assert.strictEqual((yield* usage())?.memoryBytes, 42);
    yield* TestClock.adjust("5 seconds");
    const first = yield* usage();
    assert.isAbove(first?.memoryBytes ?? 0, 42);
    assert.isAbove(first?.processCount ?? 0, 0);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* usage(), first);
    yield* TestClock.adjust("1 second");
    const second = yield* usage();
    assert.isNumber(second?.cpuPercent);
    assert.isNumber(second?.diskReadBytesPerSec);
    assert.isAtLeast(second?.peakMemoryBytes ?? 0, first?.memoryBytes ?? 0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("retries a failed lane in place and replaces the failed history entry on recovery", () =>
  Effect.gen(function* () {
    const svc = yield* ProgressReporterService.ProgressReporterService;
    const build = { id: "release", label: "Release", threadId: "retry-thread" };
    const history = () => svc.listTasks({ threadId: build.threadId, includeHistory: true });
    const failed = yield* svc.reportHttp({
      ...build,
      state: "error",
      detail: "Build failed",
      lanes: [
        { id: "linux", label: "Linux", state: "completed" },
        {
          id: "mac",
          label: "Mac",
          state: "error",
          detail: "Connection lost",
          pid: 1234,
          current: 3,
          total: 4,
        },
      ],
    });
    assert.strictEqual((yield* history()).tasks.length, 1);
    yield* TestClock.adjust("1 second");
    const retry = yield* svc.reportHttp({ ...build, laneId: "mac", state: "normal", percent: 0 });
    assert.strictEqual(retry.startedAt, failed.startedAt);
    assert.strictEqual(retry.state, "normal");
    assert.isNull(retry.detail);
    assert.strictEqual(retry.lanes[0]?.state, "completed");
    assert.isNull(retry.lanes[1]?.detail);
    assert.isNull(retry.lanes[1]?.pid);
    assert.isNull(retry.lanes[1]?.current);
    assert.isEmpty((yield* history()).tasks);
    yield* svc.reportHttp({ ...build, laneId: "mac", state: "completed", detail: "Accepted" });
    assert.deepEqual(
      (yield* history()).tasks.map((t) => t.state),
      ["completed"],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "keeps unfinished lanes active, resets reused build ids, and propagates lane errors",
  () =>
    Effect.gen(function* () {
      const svc = yield* ProgressReporterService.ProgressReporterService;

      // 1. 9,999 / 10,000 must NOT round up to completed 100%
      const almostDone = yield* svc.reportHttp({
        id: "build-edge",
        label: "Edge Build",
        laneId: "compile",
        laneLabel: "Compile",
        current: 9_999,
        total: 10_000,
      });
      assert.strictEqual(almostDone.state, "normal");
      assert.strictEqual(almostDone.percent, 99.9);
      assert.strictEqual(almostDone.lanes[0]?.state, "normal");
      assert.strictEqual(almostDone.lanes[0]?.percent, 99.9);

      // 2. Reusing a completed build ID with a newly active lane at 18% must become active again
      yield* svc.reportHttp({
        id: "build-reuse",
        label: "Reuse Build",
        percent: 100,
        state: "completed",
      });
      const restarted = yield* svc.reportHttp({
        id: "build-reuse",
        label: "Reuse Build",
        laneId: "package",
        laneLabel: "Package",
        percent: 18,
      });
      assert.strictEqual(restarted.state, "normal");
      assert.strictEqual(restarted.percent, 18);

      // 3. One completed lane + one failed lane without percentage must report error and <100%
      yield* svc.reportHttp({
        id: "build-err",
        label: "Err Build",
        laneId: "ok",
        laneLabel: "OK",
        state: "completed",
      });
      const failed = yield* svc.reportHttp({
        id: "build-err",
        label: "Err Build",
        laneId: "broken",
        laneLabel: "Broken",
        state: "error",
      });
      assert.strictEqual(failed.state, "error");
      assert.isBelow(failed.percent ?? 0, 100);

      // 4. Individual lane updates must NOT discard explicit parent progress & ETA on an active build
      yield* svc.reportHttp({
        id: "build-parent",
        label: "Parent Build",
        percent: 70,
        etaSeconds: 12,
        lanes: [{ id: "lane-a", label: "Lane A", percent: 55, etaSeconds: 95 }],
      });
      const updatedLane = yield* svc.reportHttp({
        id: "build-parent",
        label: "Parent Build",
        laneId: "lane-a",
        laneLabel: "Lane A",
        percent: 56,
        etaSeconds: 95,
      });
      assert.strictEqual(updatedLane.percent, 70);
      assert.strictEqual(updatedLane.etaSeconds, 12);

      // 5. Completing the only lane and then restarting it must clear stale parent progress & ETA
      yield* svc.reportHttp({
        id: "build-parent",
        label: "Parent Build",
        laneId: "lane-a",
        laneLabel: "Lane A",
        state: "completed",
      });
      const restartedLane = yield* svc.reportHttp({
        id: "build-parent",
        label: "Parent Build",
        laneId: "lane-a",
        laneLabel: "Lane A",
        percent: 18,
        etaSeconds: 85,
      });
      assert.strictEqual(restartedLane.state, "normal");
      assert.strictEqual(restartedLane.percent, 18);
      assert.strictEqual(restartedLane.etaSeconds, 85);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps repeat builds in their own thread after the live strip expires", () =>
  Effect.gen(function* () {
    const svc = yield* ProgressReporterService.ProgressReporterService;
    const base = { threadId: "thread", id: "release", label: "AK Code" };
    for (const lane of ["Android", "Linux"]) {
      yield* svc.reportHttp({ ...base, lanes: [{ id: lane, label: lane, percent: 1 }] });
      const updated = yield* svc.reportHttp(
        yield* report({
          ...base,
          laneId: lane,
          percent: 50,
          kind: "upload",
          transferTarget: "private destination",
          ui: { showEta: false },
        }),
      );
      assert.strictEqual(updated.lanes[0]?.transferTarget, "private destination");
      yield* TestClock.adjust("10 seconds");
      yield* svc.reportHttp({ ...base, laneId: lane, percent: 100 });
      yield* svc.reportHttp({ ...base, state: "completed" });
    }
    yield* TestClock.adjust("61 seconds");
    assert.isEmpty((yield* svc.listTasks({ threadId: "thread" })).tasks);
    assert.isEmpty((yield* svc.listTasks({ threadId: "other", includeHistory: true })).tasks);
    const list = yield* svc.listTasks({ threadId: "thread", includeHistory: true });
    assert.strictEqual(list.tasks[0]?.lanes[0]?.kind, "upload");
    assert.isNull(list.tasks[0]?.lanes[0]?.transferTarget);
    assert.deepEqual(
      list.tasks.map((t) => t.lanes[0]?.label),
      ["Linux", "Android"],
    );
  }).pipe(Effect.provide(testLayer)),
);
