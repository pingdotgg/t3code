import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryHostSummary } from "@t3tools/contracts/memoryMonitor";
import type { AgentProcess } from "@t3tools/shared/AgentScope";

import {
  buildAgentMemorySnapshots,
  buildRecommendations,
  classifyMemoryRun,
  commandLineArgs,
  evaluateMemoryAlerts,
  MemoryHistoryTracker,
  type ProcessSample,
} from "./MemoryMonitorModel.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("classifyMemoryRun", () => {
  it.each([
    ["vp test run --maxWorkers=2 secret.test.ts", "test", "vp test"],
    ["node /w/node_modules/.bin/vitest run", "test", "vitest"],
    ["python3 -m pytest -q", "test", "pytest"],
    ["cargo nextest run", "test", "cargo nextest"],
    ["vp run test:server", "test", "vp run test:server"],
    ["vp run check:changed", "build", "vp run check:changed"],
    ["pnpm -C apps/web knip", "build", "pnpm knip"],
    ["node /w/node_modules/typescript/bin/tsc --noEmit", "build", "tsc"],
    ["scip-typescript index", "build", "scip-typescript"],
    ["./gradlew :app:assembleDebug", "build", "gradlew :app:assembleDebug"],
    ["vp run dev --home-dir /tmp/x", "dev-server", "vp run dev"],
    ["vitest watch", "dev-server", "vitest watch"],
    ["tsc -w", "dev-server", "tsc"],
    ["webpack serve", "dev-server", "webpack serve"],
    ["./gradlew bootRun", "dev-server", "gradlew bootRun"],
    ["node /w/node_modules/.bin/oxlint --lsp", "helper", "oxlint"],
    ["tsgo --lsp --stdio", "helper", "tsgo"],
    ["npx eslint --mcp", "helper", "eslint"],
    ["node scripts/test-mcp-server.mjs", "helper", "test-mcp-server"],
    ["python3 /tmp/hog.py --mb 512", "command", "python3"],
  ] as const)("classifies %s as %s (%s)", (command, kind, label) => {
    const result = classifyMemoryRun(command.split(" "));
    expect(result.kind).toBe(kind);
    expect(result.label).toBe(label);
    expect(result.shell).toBe(false);
  });

  it("handles npm's overwritten argv[0]", () => {
    expect(classifyMemoryRun(["npm install", "", ""])).toEqual({
      kind: "build",
      label: "npm install",
      shell: false,
    });
  });

  it.each([
    [
      String.raw`"C:\Program Files\nodejs\node.exe" C:\w\node_modules\vitest\vitest.mjs run`,
      "test",
      "vitest",
    ],
    [String.raw`C:\Users\me\AppData\Roaming\npm\pnpm.CMD -C apps\web knip`, "build", "pnpm knip"],
    [String.raw`C:\w\node_modules\.bin\tsc.cmd --noEmit`, "build", "tsc"],
    [String.raw`NODE.EXE C:\w\node_modules\oxlint\bin\oxlint --lsp`, "helper", "oxlint"],
    [String.raw`node C:\w\scripts\test-mcp-server.mjs`, "helper", "test-mcp-server"],
  ] as const)("classifies the Windows command line %s as %s (%s)", (command, kind, label) => {
    const result = classifyMemoryRun(commandLineArgs(command));
    expect(result.kind).toBe(kind);
    expect(result.label).toBe(label);
  });

  it("marks Windows shells as transparent wrappers", () => {
    expect(
      classifyMemoryRun(
        commandLineArgs(String.raw`C:\Windows\system32\cmd.exe /d /s /c "vp test run"`),
      ).shell,
    ).toBe(true);
    expect(classifyMemoryRun(["pwsh.exe", "-Command", "vp test run"]).shell).toBe(true);
  });

  it("marks shells as transparent wrappers", () => {
    expect(classifyMemoryRun(["/bin/zsh", "-c", "vp test run"]).shell).toBe(true);
  });
});

describe("buildAgentMemorySnapshots", () => {
  it("groups process trees by thread and separates stoppable runs from agent and helpers", () => {
    const roots = new Map<number, AgentProcess>([
      [100, { agent: "claude", threadId: "thread:a", registeredAt: 10_000 }],
      // Reused PID (started after registration) must be ignored.
      [200, { agent: "codex", threadId: "thread:stale", registeredAt: 1_000 }],
    ]);
    const samples: ReadonlyArray<ProcessSample> = [
      { pid: 100, ppid: 1, startedAtMicros: 5_000_000, memoryBytes: 400 * MiB, args: ["claude"] },
      {
        pid: 101,
        ppid: 100,
        startedAtMicros: 6_000_000,
        memoryBytes: 10 * MiB,
        args: ["/bin/zsh", "-c", "vp test"],
      },
      {
        pid: 102,
        ppid: 101,
        startedAtMicros: 7_000_000,
        memoryBytes: 1 * GiB,
        args: ["vp", "test", "run"],
      },
      {
        pid: 103,
        ppid: 102,
        startedAtMicros: 8_000_000,
        memoryBytes: 2 * GiB,
        args: ["node", "/w/node_modules/.bin/vitest", "worker"],
      },
      {
        pid: 104,
        ppid: 100,
        startedAtMicros: 9_000_000,
        memoryBytes: 500 * MiB,
        args: ["tsgo", "--lsp", "--stdio"],
      },
      // User's own process (never under any agent root).
      { pid: 500, ppid: 1, startedAtMicros: 5_000_000, memoryBytes: 8 * GiB, args: ["Chrome"] },
      // Reused PID started after registration.
      { pid: 200, ppid: 1, startedAtMicros: 50_000_000, memoryBytes: 3 * GiB, args: ["Safari"] },
    ];

    const threads = buildAgentMemorySnapshots(roots, samples);
    expect(threads).toHaveLength(1);
    const thread = threads[0]!;
    expect(thread.threadId).toBe(ThreadId.make("thread:a"));
    expect(thread.memoryBytes).toBe(3 * GiB + 910 * MiB);
    expect(thread.runs.map((run) => [run.kind, run.label, run.stoppable, run.memoryBytes])).toEqual(
      [
        ["test", "vp test", true, 3 * GiB],
        ["helper", "tsgo", false, 500 * MiB],
        ["agent", "claude", false, 410 * MiB],
      ],
    );
    expect(thread.runs[0]!.pids.map((entry) => entry.pid)).toEqual([102, 103]);
  });
});

describe("MemoryHistoryTracker & evaluateMemoryAlerts", () => {
  const hostSummary = (overrides: Partial<MemoryHostSummary> = {}): MemoryHostSummary => ({
    totalBytes: 36 * GiB,
    availableBytes: 12 * GiB,
    usedBytes: 24 * GiB,
    swapTotalBytes: 10 * GiB,
    swapUsedBytes: 2 * GiB,
    pressure: "none",
    trend: {
      availableBytesPerMinute: 0,
      swapUsedBytesPerMinute: 0,
      direction: "stable",
      windowSeconds: 60,
    },
    ...overrides,
  });

  it("tracks falling host memory trend and per-run growth rate", () => {
    const tracker = new MemoryHistoryTracker();
    tracker.recordHost({ at: 0, availableBytes: 10 * GiB, swapUsedBytes: 1 * GiB });
    const trend = tracker.recordHost({
      at: 60_000,
      availableBytes: 8 * GiB,
      swapUsedBytes: 2 * GiB,
    });
    expect(trend).toEqual({
      availableBytesPerMinute: -2 * GiB,
      swapUsedBytesPerMinute: 1 * GiB,
      direction: "falling",
      windowSeconds: 60,
    });
  });

  it("warns a fast-growing thread early without escalating to Tandem pill until serious", () => {
    const threadId = ThreadId.make("thread:fast");
    const run = {
      runId: "102:7000000",
      rootPid: 102,
      startedAtMicros: 7_000_000,
      threadId,
      kind: "test" as const,
      label: "vitest",
      memoryBytes: 3 * GiB,
      startedAt: 7_000,
      stoppable: true,
      pids: [{ pid: 102, startedAtMicros: 7_000_000 }],
      processes: [],
    };
    const decision = evaluateMemoryAlerts({
      mode: "warn",
      now: 60_000,
      host: hostSummary({ pressure: "none", availableBytes: 12 * GiB }),
      threads: [
        {
          key: "thread:thread:fast",
          threadId,
          memoryBytes: 3 * GiB,
          growthBytesPerMinute: 800 * MiB,
          topRun: run,
          heaviestStoppable: run,
          heaviestAutoStoppable: run,
        },
      ],
      cooldowns: { lastWarnByThread: new Map(), lastPillAt: 0, lastAutoStopAt: 0 },
    });
    expect(decision.warnThreads).toHaveLength(1);
    expect(decision.escalateToPill).toBe(false);
    expect(decision.autoStop).toBeNull();
  });

  it("escalates to Tandem pill and auto-stops only the heaviest stoppable run in severe limit mode", () => {
    const threadId = ThreadId.make("thread:heavy");
    const testRun = {
      runId: "102:7000000",
      rootPid: 102,
      startedAtMicros: 7_000_000,
      threadId,
      kind: "test" as const,
      label: "vitest",
      memoryBytes: 5 * GiB,
      startedAt: 7_000,
      stoppable: true,
      pids: [{ pid: 102, startedAtMicros: 7_000_000 }],
      processes: [],
    };
    const decision = evaluateMemoryAlerts({
      mode: "limit",
      now: 120_000,
      host: hostSummary({ pressure: "severe", availableBytes: 2 * GiB }),
      threads: [
        {
          key: "thread:thread:heavy",
          threadId,
          memoryBytes: 6 * GiB,
          growthBytesPerMinute: 1 * GiB,
          topRun: testRun,
          heaviestStoppable: testRun,
          heaviestAutoStoppable: testRun,
        },
      ],
      cooldowns: { lastWarnByThread: new Map(), lastPillAt: 0, lastAutoStopAt: 0 },
    });
    expect(decision.escalateToPill).toBe(true);
    expect(decision.autoStop?.run.runId).toBe("102:7000000");

    const tips = buildRecommendations({
      host: hostSummary({ pressure: "severe" }),
      topCommands: [
        {
          runId: testRun.runId,
          threadId,
          kind: "test",
          label: "vitest",
          memoryBytes: testRun.memoryBytes,
          growthBytesPerMinute: 1 * GiB,
          startedAt: 7_000,
          stoppable: true,
          processCount: 4,
        },
      ],
      heavyRunQueueEnabled: false,
    });
    expect(tips.some((tip) => tip.includes("memory_stop_run"))).toBe(true);
    expect(tips.some((tip) => tip.includes("--maxWorkers=2"))).toBe(true);
  });
});
