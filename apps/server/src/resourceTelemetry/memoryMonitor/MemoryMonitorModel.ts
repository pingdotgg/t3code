import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryHostSummary,
  MemoryHostTrend,
  MemoryInspectRun,
  MemoryProcessNode,
} from "@t3tools/contracts/memoryMonitor";
import type {
  HostPressure,
  HostPressureAgent,
  HostPressureAgentMemory,
  HostPressureLevel,
  MemoryRun,
  MemoryRunKind,
} from "@t3tools/contracts/resourceTelemetry";
import type { MemoryMonitorMode } from "@t3tools/contracts/settings";
import type { AgentProcess } from "@t3tools/shared/AgentScope";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

const HOST_HISTORY_LIMIT = 60;
const ENTITY_HISTORY_LIMIT = 30;
const MIN_TREND_SPAN_MS = 15_000;
const TREND_WINDOW_MS = 2 * 60_000;
const HOST_TREND_THRESHOLD_BYTES_PER_MIN = 200 * MiB;
const MAX_FULL_PROCESSES_PER_RUN = 10;

const THREAD_EARLY_WARN_MIN_BYTES = 4 * GiB;
const THREAD_EARLY_WARN_HOST_SHARE = 0.15;
const THREAD_FAST_GROWTH_MIN_BYTES = 2 * GiB;
const THREAD_FAST_GROWTH_BYTES_PER_MIN = 500 * MiB;
const PRESSURE_THREAD_WARN_BYTES = 2 * GiB;
const AUTO_STOP_MIN_RUN_BYTES = 2 * GiB;
const STANDOUT_EXIT_RATIO = 0.6;
const WARN_COOLDOWN_MS = 5 * 60_000;
const WARN_RETRIGGER_GROWTH_BYTES = 2 * GiB;
const PILL_COOLDOWN_MS = 5 * 60_000;
const AUTO_STOP_COOLDOWN_MS = 60_000;

export interface ProcessSample {
  readonly pid: number;
  readonly ppid: number;
  readonly startedAtMicros: number;
  readonly memoryBytes: number;
  readonly args: ReadonlyArray<string>;
  readonly threadId?: string | undefined;
}

export interface ClassifiedRun {
  readonly kind: MemoryRunKind;
  readonly label: string;
  /** True for shells that wrap a command rather than being the command themselves. */
  readonly shell: boolean;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "cmd", "powershell", "pwsh"]);
const RUNTIMES = new Set(["node", "bun", "deno", "tsx"]);
const PACKAGE_MANAGERS = new Set(["vp", "vpr", "npm", "pnpm", "yarn", "bun"]);
const PACKAGE_EXECUTORS = new Set(["npx", "bunx", "pnpx", "vpx"]);
const TEST_TOOLS = new Set(["vitest", "jest", "pytest", "tox"]);
const BUILD_TOOLS = new Set([
  "knip",
  "tsc",
  "tsgo",
  "effect-tsgo",
  "vue-tsc",
  "eslint",
  "oxlint",
  "tsdown",
  "tsup",
  "webpack",
  "rollup",
  "electron-builder",
  "xcodebuild",
  "ninja",
]);
const TARGET_RUNNERS = new Set(["make", "gmake", "gradle", "gradlew", "mvn", "mvnw"]);
const TEST_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  cargo: new Set(["test", "t", "nextest"]),
  go: new Set(["test"]),
  swift: new Set(["test"]),
  dotnet: new Set(["test"]),
  playwright: new Set(["test"]),
  cypress: new Set(["run"]),
};
const BUILD_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  cargo: new Set(["build", "b", "check", "c", "clippy", "install", "doc"]),
  go: new Set(["build", "vet", "install"]),
  swift: new Set(["build"]),
  dotnet: new Set(["build", "publish", "restore"]),
  playwright: new Set(["install"]),
  astro: new Set(["build", "check"]),
  next: new Set(["build"]),
  vite: new Set(["build"]),
  pod: new Set(["install", "update"]),
};
const DEV_WORDS = new Set(["dev", "start", "serve", "watch", "preview"]);
const TEST_WORDS = new Set(["test", "tests", "e2e", "spec", "specs"]);
const BUILD_WORDS = new Set([
  "check",
  "lint",
  "knip",
  "typecheck",
  "tsc",
  "build",
  "i18n",
  "pack",
  "install",
  "i",
  "ci",
  "add",
  "update",
  "up",
  "dedupe",
  "all",
  "assemble",
  "compile",
  "package",
  "verify",
]);
const HELPER_FLAGS = new Set(["--lsp", "--mcp", "--stdio"]);
const DEV_FLAGS = new Set(["--watch", "--watch=true", "--watchAll", "--ui"]);
const SHORT_WATCH_FLAG = new Set(["tsc", "tsgo", "vitest", "webpack", "rollup", "tsdown", "vp"]);
const HELPER_SCRIPT = /(?:^|[-_.])(?:server|mcp|lsp)$/;
const FLAGS_WITH_VALUE = new Set(["-C", "--dir", "--cwd", "--prefix", "-F", "--filter"]);

const programName = (path: string) =>
  path
    .slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(/\.(?:[cm]?[jt]s|exe|cmd|bat|ps1)$/, "")
    .replace(/^-/, "");

const safeLabel = (...words: ReadonlyArray<string | undefined>): string =>
  words
    .filter((word) => word !== undefined && word !== "")
    .join(" ")
    .slice(0, 80) || "process";

function positionals(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const found: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return [...found, ...args.slice(index + 1)];
    if (FLAGS_WITH_VALUE.has(arg)) index++;
    else if (!arg.startsWith("-")) found.push(arg);
  }
  return found;
}

function classifyScriptName(name: string, ...before: ReadonlyArray<string>): ClassifiedRun {
  const label = safeLabel(...before, name);
  const words = name.slice(name.lastIndexOf("#") + 1).split(/[:_.-]/);
  if (HELPER_SCRIPT.test(name)) return { kind: "helper", label, shell: false };
  if (words.some((word) => DEV_WORDS.has(word))) return { kind: "dev-server", label, shell: false };
  if (words.some((word) => TEST_WORDS.has(word))) return { kind: "test", label, shell: false };
  if (words.some((word) => BUILD_WORDS.has(word))) return { kind: "build", label, shell: false };
  return { kind: "command", label, shell: false };
}

function classifyTargetRunner(program: string, args: ReadonlyArray<string>): ClassifiedRun {
  const targets = positionals(args).filter((arg) => !/^\d+$|=/.test(arg));
  if (targets.length === 0) {
    return { kind: program.endsWith("make") ? "build" : "command", label: program, shell: false };
  }
  const hasWord = (target: string, matches: (word: string) => boolean) =>
    target.split(/[:_.-]|(?=[A-Z])/).some((word) => matches(word.toLowerCase()));
  const devTarget = targets.find((name) =>
    hasWord(name, (word) => word === "run" || DEV_WORDS.has(word)),
  );
  if (devTarget !== undefined) {
    return { kind: "dev-server", label: safeLabel(program, devTarget), shell: false };
  }
  const testTarget = targets.find((name) => hasWord(name, (word) => TEST_WORDS.has(word)));
  if (testTarget !== undefined) {
    return { kind: "test", label: safeLabel(program, testTarget), shell: false };
  }
  const buildTarget = targets.find((name) => hasWord(name, (word) => BUILD_WORDS.has(word)));
  if (buildTarget !== undefined) {
    return { kind: "build", label: safeLabel(program, buildTarget), shell: false };
  }
  return { kind: "command", label: safeLabel(program, targets[0]), shell: false };
}

function classifyPackageManager(program: string, args: ReadonlyArray<string>): ClassifiedRun {
  const [command, ...rest] = positionals(args);
  if (command === "env") {
    const separator = args.indexOf("--");
    return separator < 0
      ? { kind: "command", label: safeLabel(program, command), shell: false }
      : classifyMemoryRun(args.slice(separator + 1));
  }
  if (command === undefined) {
    return program === "yarn"
      ? { kind: "build", label: "yarn install", shell: false }
      : { kind: "command", label: program, shell: false };
  }
  if (program === "vpr") return classifyScriptName(command, "vpr");
  if (command === "run" || command === "run-script") {
    return rest[0] === undefined
      ? { kind: "command", label: safeLabel(program, command), shell: false }
      : classifyScriptName(rest[0], program, "run");
  }
  if (command === "exec" || command === "dlx" || command === "x") {
    return classifyMemoryRun(args.slice(args.indexOf(command) + 1).filter((arg) => arg !== "--"));
  }
  if (DEV_WORDS.has(command)) {
    return { kind: "dev-server", label: safeLabel(program, command), shell: false };
  }
  if (command === "test" || command === "t") {
    if (DEV_WORDS.has(rest[0] ?? "")) {
      return { kind: "dev-server", label: safeLabel(program, command, rest[0]), shell: false };
    }
    return { kind: "test", label: safeLabel(program, command), shell: false };
  }
  if (BUILD_WORDS.has(command)) {
    return { kind: "build", label: safeLabel(program, command), shell: false };
  }
  return program === "npm"
    ? { kind: "command", label: safeLabel(program, command), shell: false }
    : classifyScriptName(command, program);
}

/** Classifies a process argv into a memory run kind and safe label (no secrets or file arguments). */
/** Splits a full command line, keeping double-quoted parts (Windows `"C:\\Program Files\\..."`) whole. */
export function commandLineArgs(commandLine: string): ReadonlyArray<string> {
  return [...commandLine.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
}

export function classifyMemoryRun(args: ReadonlyArray<string>): ClassifiedRun {
  const [rawPath, ...rest] = args;
  if (rawPath !== undefined && /^npm /.test(rawPath) && rest.every((arg) => arg === "")) {
    return classifyMemoryRun(rawPath.trim().split(/\s+/));
  }
  if (rawPath === undefined || rawPath === "") {
    return { kind: "command", label: "process", shell: false };
  }
  const program = programName(rawPath);
  if (SHELLS.has(program)) return { kind: "command", label: program, shell: true };
  if (PACKAGE_EXECUTORS.has(program)) {
    const tool = rest.findIndex((arg) => !arg.startsWith("-"));
    return tool < 0
      ? { kind: "command", label: program, shell: false }
      : classifyMemoryRun(rest.slice(tool));
  }
  if (RUNTIMES.has(program)) {
    const runtimeValueFlags = new Set([
      "-r",
      "--require",
      "--import",
      "--loader",
      "--conditions",
      "-C",
    ]);
    let script = -1;
    for (let index = 0; index < rest.length; index++) {
      const arg = rest[index]!;
      if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") break;
      if (runtimeValueFlags.has(arg)) {
        index++;
        continue;
      }
      if (!arg.startsWith("-")) {
        script = index;
        break;
      }
    }
    if (script >= 0) {
      const scriptPath = rest[script]!;
      const tool = classifyMemoryRun([scriptPath, ...rest.slice(script + 1)]);
      if (tool.kind !== "command") return tool;
      const scriptName = programName(scriptPath);
      if (/(?:^|[\\/])scripts[\\/][^\\/]+$/.test(scriptPath)) return classifyScriptName(scriptName);
      if (HELPER_SCRIPT.test(scriptName)) {
        return { kind: "helper", label: scriptName, shell: false };
      }
      return { kind: "command", label: safeLabel(program, scriptName), shell: false };
    }
  }
  if (/^python[\d.]*$/i.test(program) && rest[0] === "-m") {
    return classifyMemoryRun(rest.slice(1));
  }
  if (rest.some((arg) => HELPER_FLAGS.has(arg))) {
    return { kind: "helper", label: program, shell: false };
  }
  if (
    rest.some((arg) => DEV_FLAGS.has(arg)) ||
    (SHORT_WATCH_FLAG.has(program) && rest.includes("-w"))
  ) {
    return { kind: "dev-server", label: program, shell: false };
  }
  if (PACKAGE_MANAGERS.has(program) && !(program === "bun" && /[./]/.test(rest[0] ?? ""))) {
    return classifyPackageManager(program, rest);
  }
  if (RUNTIMES.has(program) || /^python[\d.]*$/i.test(program)) {
    return { kind: "command", label: program, shell: false };
  }
  const [subcommand] = positionals(rest);
  if (TARGET_RUNNERS.has(program)) return classifyTargetRunner(program, rest);
  if (TEST_TOOLS.has(program)) {
    return DEV_WORDS.has(subcommand ?? "")
      ? { kind: "dev-server", label: safeLabel(program, subcommand), shell: false }
      : { kind: "test", label: program, shell: false };
  }
  if (BUILD_TOOLS.has(program)) {
    return DEV_WORDS.has(subcommand ?? "")
      ? { kind: "dev-server", label: safeLabel(program, subcommand), shell: false }
      : { kind: "build", label: program, shell: false };
  }
  if (program === "turbo" || program === "nx") {
    const task = positionals(rest).find((word) => word !== "run" && word !== "run-many");
    return task === undefined
      ? { kind: "command", label: program, shell: false }
      : classifyScriptName(task, program);
  }
  if (program.startsWith("scip-")) return { kind: "build", label: program, shell: false };
  if (subcommand !== undefined && TEST_SUBCOMMANDS[program]?.has(subcommand)) {
    return { kind: "test", label: safeLabel(program, subcommand), shell: false };
  }
  if (subcommand !== undefined && BUILD_SUBCOMMANDS[program]?.has(subcommand)) {
    return { kind: "build", label: safeLabel(program, subcommand), shell: false };
  }
  if (subcommand !== undefined && DEV_WORDS.has(subcommand)) {
    return { kind: "dev-server", label: safeLabel(program, subcommand), shell: false };
  }
  if (HELPER_SCRIPT.test(program)) return { kind: "helper", label: program, shell: false };
  return { kind: "command", label: safeLabel(program, subcommand), shell: false };
}

const isStoppableMemoryRunKind = (kind: MemoryRunKind): boolean =>
  kind !== "agent" && kind !== "helper";

/** Limit mode stops only these on its own; other runs may be MCP servers or provider app-servers. */
export const isAutoStoppableMemoryRunKind = (kind: MemoryRunKind): boolean =>
  kind === "test" || kind === "build" || kind === "dev-server";

export interface BuiltRun {
  readonly runId: string;
  readonly rootPid: number;
  readonly startedAtMicros: number;
  readonly threadId: ThreadId | null;
  readonly kind: MemoryRunKind;
  readonly label: string;
  readonly memoryBytes: number;
  readonly startedAt: number;
  readonly stoppable: boolean;
  readonly pids: ReadonlyArray<{ readonly pid: number; readonly startedAtMicros: number }>;
  readonly processes: ReadonlyArray<MemoryProcessNode>;
}

export interface BuiltThreadMemory {
  readonly key: string;
  readonly threadId: ThreadId | null;
  readonly agent: string;
  readonly memoryBytes: number;
  readonly runs: ReadonlyArray<BuiltRun>;
}

/** Groups verified agent roots and their process trees into per-thread runs. */
export function buildAgentMemorySnapshots(
  roots: ReadonlyMap<number, AgentProcess>,
  samples: ReadonlyArray<ProcessSample>,
): ReadonlyArray<BuiltThreadMemory> {
  const byPid = new Map<number, ProcessSample>();
  const children = new Map<number, ProcessSample[]>();
  const agentRoots: Array<{ readonly sample: ProcessSample; readonly root: AgentProcess }> = [];

  for (const sample of samples) {
    byPid.set(sample.pid, sample);
    const root = roots.get(sample.pid);
    if (root !== undefined && Math.floor(sample.startedAtMicros / 1000) <= root.registeredAt) {
      agentRoots.push({ sample, root });
    } else {
      const list = children.get(sample.ppid);
      if (list === undefined) children.set(sample.ppid, [sample]);
      else list.push(sample);
    }
  }

  const collectTree = (root: ProcessSample): Array<ProcessSample> => {
    const tree = [root];
    for (const current of tree) {
      const kids = children.get(current.pid);
      if (kids !== undefined) tree.push(...kids);
    }
    return tree;
  };

  const toProcessNodes = (tree: ReadonlyArray<ProcessSample>): ReadonlyArray<MemoryProcessNode> =>
    [...tree]
      .filter((entry) => entry.memoryBytes > 0)
      .sort((a, b) => b.memoryBytes - a.memoryBytes)
      .slice(0, MAX_FULL_PROCESSES_PER_RUN)
      .map((entry) => ({
        pid: entry.pid,
        ppid: entry.ppid,
        label: classifyMemoryRun(entry.args).label,
        memoryBytes: entry.memoryBytes,
      }));

  const grouped = new Map<
    string,
    { threadId: ThreadId | null; agent: string; runs: Array<BuiltRun> }
  >();

  for (const { sample: rootSample, root } of agentRoots) {
    const resolvedThreadId = root.threadId ?? rootSample.threadId;
    const threadId = resolvedThreadId === undefined ? null : ThreadId.make(resolvedThreadId);
    const key = threadId === null ? `shared:${root.agent}` : `thread:${threadId}`;
    let bucket = grouped.get(key);
    if (bucket === undefined) {
      bucket = { threadId, agent: root.agent, runs: [] };
      grouped.set(key, bucket);
    }

    const agentMembers: Array<ProcessSample> = [rootSample];
    const open = [...(children.get(rootSample.pid) ?? [])];
    for (const child of open) {
      const classified = classifyMemoryRun(child.args);
      if (classified.shell) {
        agentMembers.push(child);
        open.push(...(children.get(child.pid) ?? []));
        continue;
      }
      const tree = collectTree(child);
      const memoryBytes = tree.reduce((sum, item) => sum + item.memoryBytes, 0);
      if (memoryBytes <= 0) continue;
      bucket.runs.push({
        runId: `${child.pid}:${child.startedAtMicros}`,
        rootPid: child.pid,
        startedAtMicros: child.startedAtMicros,
        threadId,
        kind: classified.kind,
        label: classified.label,
        memoryBytes,
        startedAt: Math.floor(child.startedAtMicros / 1000),
        stoppable: isStoppableMemoryRunKind(classified.kind),
        pids: tree.map((item) => ({ pid: item.pid, startedAtMicros: item.startedAtMicros })),
        processes: toProcessNodes(tree),
      });
    }

    const agentMemoryBytes = agentMembers.reduce((sum, item) => sum + item.memoryBytes, 0);
    if (agentMemoryBytes > 0) {
      bucket.runs.push({
        runId: `${rootSample.pid}:${rootSample.startedAtMicros}`,
        rootPid: rootSample.pid,
        startedAtMicros: rootSample.startedAtMicros,
        threadId,
        kind: "agent",
        label: safeLabel(root.agent),
        memoryBytes: agentMemoryBytes,
        startedAt: Math.floor(rootSample.startedAtMicros / 1000),
        stoppable: false,
        pids: agentMembers.map((item) => ({
          pid: item.pid,
          startedAtMicros: item.startedAtMicros,
        })),
        processes: toProcessNodes(agentMembers),
      });
    }
  }

  return [...grouped.entries()]
    .map(([key, bucket]) => {
      const runs = bucket.runs.toSorted((a, b) => b.memoryBytes - a.memoryBytes);
      const memoryBytes = runs.reduce((sum, run) => sum + run.memoryBytes, 0);
      return {
        key,
        threadId: bucket.threadId,
        agent: bucket.agent,
        memoryBytes,
        runs,
      };
    })
    .filter((entry) => entry.memoryBytes > 0)
    .toSorted((a, b) => b.memoryBytes - a.memoryBytes);
}

interface HostSamplePoint {
  readonly at: number;
  readonly availableBytes: number;
  readonly swapUsedBytes: number | null;
}

interface BytesPoint {
  readonly at: number;
  readonly bytes: number;
}

function growthPerMinute(points: ReadonlyArray<BytesPoint>, now: number): number | null {
  if (points.length < 2) return null;
  const newest = points.at(-1)!;
  const cutoff = now - TREND_WINDOW_MS;
  const earliest = points.find((point) => point.at >= cutoff) ?? points[0]!;
  const spanMs = newest.at - earliest.at;
  if (spanMs < MIN_TREND_SPAN_MS) return null;
  return Math.round(((newest.bytes - earliest.bytes) * 60_000) / spanMs);
}

/** Bounded in-memory ring buffers for host memory trend, thread/run growth, and standout episodes. */
export class MemoryHistoryTracker {
  private readonly hostSamples: Array<HostSamplePoint> = [];
  private readonly threadSamples = new Map<string, Array<BytesPoint>>();
  private readonly runSamples = new Map<string, Array<BytesPoint>>();
  private readonly standoutSince = new Map<string, number>();
  private readonly lastActions = new Map<string, string>();
  private readonly warnedThreads = new Set<string>();

  recordHost(sample: HostSamplePoint): MemoryHostTrend {
    this.hostSamples.push(sample);
    if (this.hostSamples.length > HOST_HISTORY_LIMIT) this.hostSamples.shift();
    if (this.hostSamples.length < 2) {
      return {
        availableBytesPerMinute: null,
        swapUsedBytesPerMinute: null,
        direction: "stable",
        windowSeconds: 0,
      };
    }
    const newest = this.hostSamples.at(-1)!;
    const cutoff = sample.at - TREND_WINDOW_MS;
    const earliest = this.hostSamples.find((point) => point.at >= cutoff) ?? this.hostSamples[0]!;
    const spanMs = newest.at - earliest.at;
    if (spanMs < MIN_TREND_SPAN_MS) {
      return {
        availableBytesPerMinute: null,
        swapUsedBytesPerMinute: null,
        direction: "stable",
        windowSeconds: Math.round(spanMs / 1000),
      };
    }
    const availableBytesPerMinute = Math.round(
      ((newest.availableBytes - earliest.availableBytes) * 60_000) / spanMs,
    );
    const swapUsedBytesPerMinute =
      newest.swapUsedBytes !== null && earliest.swapUsedBytes !== null
        ? Math.round(((newest.swapUsedBytes - earliest.swapUsedBytes) * 60_000) / spanMs)
        : null;
    const direction =
      availableBytesPerMinute <= -HOST_TREND_THRESHOLD_BYTES_PER_MIN
        ? "falling"
        : availableBytesPerMinute >= HOST_TREND_THRESHOLD_BYTES_PER_MIN
          ? "rising"
          : "stable";
    return {
      availableBytesPerMinute,
      swapUsedBytesPerMinute,
      direction,
      windowSeconds: Math.round(spanMs / 1000),
    };
  }

  recordThreads(
    threads: ReadonlyArray<BuiltThreadMemory>,
    host: { readonly totalBytes: number; readonly pressure: HostPressureLevel },
    now: number,
  ): ReadonlyMap<
    string,
    {
      readonly growthBytesPerMinute: number | null;
      readonly since: number | null;
      readonly warned: boolean;
      readonly lastAction: string | undefined;
      readonly runGrowth: ReadonlyMap<string, number | null>;
    }
  > {
    const activeThreadKeys = new Set<string>();
    const activeRunIds = new Set<string>();
    const warnBytes = Math.max(
      THREAD_EARLY_WARN_MIN_BYTES,
      Math.round(host.totalBytes * THREAD_EARLY_WARN_HOST_SHARE),
    );
    const result = new Map<
      string,
      {
        readonly growthBytesPerMinute: number | null;
        readonly since: number | null;
        readonly warned: boolean;
        readonly lastAction: string | undefined;
        readonly runGrowth: ReadonlyMap<string, number | null>;
      }
    >();

    for (const thread of threads) {
      activeThreadKeys.add(thread.key);
      const tPoints = this.threadSamples.get(thread.key) ?? [];
      tPoints.push({ at: now, bytes: thread.memoryBytes });
      if (tPoints.length > ENTITY_HISTORY_LIMIT) tPoints.shift();
      this.threadSamples.set(thread.key, tPoints);
      const threadGrowth = growthPerMinute(tPoints, now);

      const runGrowth = new Map<string, number | null>();
      for (const run of thread.runs) {
        activeRunIds.add(run.runId);
        const rPoints = this.runSamples.get(run.runId) ?? [];
        rPoints.push({ at: now, bytes: run.memoryBytes });
        if (rPoints.length > ENTITY_HISTORY_LIMIT) rPoints.shift();
        this.runSamples.set(run.runId, rPoints);
        runGrowth.set(run.runId, growthPerMinute(rPoints, now));
      }

      const standsOut =
        thread.memoryBytes >= warnBytes ||
        (thread.memoryBytes >= THREAD_FAST_GROWTH_MIN_BYTES &&
          (threadGrowth ?? 0) >= THREAD_FAST_GROWTH_BYTES_PER_MIN) ||
        (host.pressure !== "none" && thread.memoryBytes >= PRESSURE_THREAD_WARN_BYTES);
      const existingSince = this.standoutSince.get(thread.key);
      let since: number | null;
      if (standsOut) {
        since = existingSince ?? now;
        this.standoutSince.set(thread.key, since);
      } else if (
        existingSince !== undefined &&
        (host.pressure !== "none" || thread.memoryBytes >= warnBytes * STANDOUT_EXIT_RATIO)
      ) {
        since = existingSince;
      } else {
        this.standoutSince.delete(thread.key);
        this.warnedThreads.delete(thread.key);
        since = null;
      }

      result.set(thread.key, {
        growthBytesPerMinute: threadGrowth,
        since,
        warned: this.warnedThreads.has(thread.key),
        lastAction: this.lastActions.get(thread.key),
        runGrowth,
      });
    }

    for (const key of this.threadSamples.keys()) {
      if (!activeThreadKeys.has(key)) {
        this.threadSamples.delete(key);
        this.standoutSince.delete(key);
        this.warnedThreads.delete(key);
        this.lastActions.delete(key);
      }
    }
    for (const runId of this.runSamples.keys()) {
      if (!activeRunIds.has(runId)) this.runSamples.delete(runId);
    }

    return result;
  }

  markWarned(threadKey: string, action: string): void {
    this.warnedThreads.add(threadKey);
    this.lastActions.set(threadKey, action);
  }

  recordAction(threadKey: string, action: string): void {
    this.lastActions.set(threadKey, action);
  }
}

export interface ThreadAlertCandidate {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly memoryBytes: number;
  readonly growthBytesPerMinute: number | null;
  readonly topRun: BuiltRun | undefined;
  readonly heaviestStoppable: BuiltRun | undefined;
  readonly heaviestAutoStoppable: BuiltRun | undefined;
}

export interface AlertCooldownState {
  readonly lastWarnByThread: ReadonlyMap<string, { readonly at: number; readonly bytes: number }>;
  readonly lastPillAt: number;
  readonly lastAutoStopAt: number;
}

export interface MemoryAlertDecision {
  readonly warnThreads: ReadonlyArray<ThreadAlertCandidate>;
  readonly escalateToPill: boolean;
  readonly autoStop: {
    readonly threadKey: string;
    readonly threadId: ThreadId;
    readonly run: BuiltRun;
  } | null;
}

function isSeriousHostPressure(host: MemoryHostSummary): boolean {
  if (host.pressure === "severe") return true;
  const availableShare = host.totalBytes > 0 ? host.availableBytes / host.totalBytes : 1;
  const swapShare =
    host.swapTotalBytes !== null && host.swapTotalBytes > 0 && host.swapUsedBytes !== null
      ? host.swapUsedBytes / host.swapTotalBytes
      : 0;
  return availableShare < 0.1 && swapShare >= 0.7;
}

/** Pure policy for early thread warnings, serious Tandem pill escalation, and emergency auto-stop. */
export function evaluateMemoryAlerts(input: {
  readonly mode: MemoryMonitorMode;
  readonly now: number;
  readonly host: MemoryHostSummary;
  readonly threads: ReadonlyArray<ThreadAlertCandidate>;
  readonly cooldowns: AlertCooldownState;
}): MemoryAlertDecision {
  if (input.mode === "off") {
    return { warnThreads: [], escalateToPill: false, autoStop: null };
  }
  const { now, host, cooldowns } = input;
  const availableShare = host.totalBytes > 0 ? host.availableBytes / host.totalBytes : 1;
  const warnBytes = Math.max(
    THREAD_EARLY_WARN_MIN_BYTES,
    Math.round(host.totalBytes * THREAD_EARLY_WARN_HOST_SHARE),
  );
  const hostStrained = host.pressure !== "none" || availableShare < 0.15;

  const warnThreads: Array<ThreadAlertCandidate> = [];
  for (const thread of input.threads) {
    const overThreshold =
      thread.memoryBytes >= warnBytes ||
      (thread.memoryBytes >= THREAD_FAST_GROWTH_MIN_BYTES &&
        (thread.growthBytesPerMinute ?? 0) >= THREAD_FAST_GROWTH_BYTES_PER_MIN) ||
      (hostStrained && thread.memoryBytes >= PRESSURE_THREAD_WARN_BYTES);
    if (!overThreshold) continue;
    const prior = cooldowns.lastWarnByThread.get(thread.key);
    if (
      prior !== undefined &&
      now - prior.at < WARN_COOLDOWN_MS &&
      thread.memoryBytes - prior.bytes < WARN_RETRIGGER_GROWTH_BYTES
    ) {
      continue;
    }
    warnThreads.push(thread);
  }

  const serious = isSeriousHostPressure(host);
  const escalateToPill =
    serious &&
    input.threads.length > 0 &&
    (cooldowns.lastPillAt === 0 || now - cooldowns.lastPillAt >= PILL_COOLDOWN_MS);

  let autoStop: MemoryAlertDecision["autoStop"] = null;
  if (
    input.mode === "limit" &&
    host.pressure === "severe" &&
    availableShare < 0.1 &&
    (cooldowns.lastAutoStopAt === 0 || now - cooldowns.lastAutoStopAt >= AUTO_STOP_COOLDOWN_MS)
  ) {
    let best: {
      readonly threadKey: string;
      readonly threadId: ThreadId;
      readonly run: BuiltRun;
    } | null = null;
    for (const thread of input.threads) {
      const candidate = thread.heaviestAutoStoppable;
      if (candidate === undefined || candidate.memoryBytes < AUTO_STOP_MIN_RUN_BYTES) continue;
      if (best === null || candidate.memoryBytes > best.run.memoryBytes) {
        best = { threadKey: thread.key, threadId: thread.threadId, run: candidate };
      }
    }
    autoStop = best;
  }

  return { warnThreads, escalateToPill, autoStop };
}

export function formatGiB(bytes: number): string {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / MiB))} MB`;
}

export function buildRecommendations(input: {
  readonly host: MemoryHostSummary;
  readonly topCommands: ReadonlyArray<MemoryInspectRun>;
  readonly heavyRunQueueEnabled?: boolean;
}): ReadonlyArray<string> {
  const tips: Array<string> = [];
  const stoppable = input.topCommands.find((run) => run.stoppable && run.memoryBytes >= 1 * GiB);
  if (stoppable !== undefined) {
    tips.push(
      `Stop runaway ${stoppable.kind} \`${stoppable.label}\` (${formatGiB(stoppable.memoryBytes)}) with memory_stop_run(runId: "${stoppable.runId}").`,
    );
  }
  if (input.topCommands.some((run) => run.kind === "test")) {
    tips.push(
      "Limit test parallelism (for example `--maxWorkers=2` or running only changed test files).",
    );
  }
  if (input.topCommands.some((run) => run.kind === "build" || run.kind === "test")) {
    tips.push("Cap Node heap per run with `NODE_OPTIONS=--max-old-space-size=4096`.");
  }
  const concurrentHeavy = input.topCommands.filter(
    (run) => run.kind === "test" || run.kind === "build",
  ).length;
  if (concurrentHeavy >= 2 && input.heavyRunQueueEnabled === false) {
    tips.push(
      "Multiple heavy runs are active at once; turn on Settings → Maintenance → Queue heavy runs so builds and tests take turns.",
    );
  }
  if (tips.length === 0 && input.host.pressure !== "none") {
    tips.push(
      "Memory pressure is mostly outside The Hub's threads; avoid starting new heavy builds or tests until free memory recovers.",
    );
  }
  return tips;
}

export function toHostPressureAgentMemory(input: {
  readonly since: number;
  readonly growthBytesPerMinute: number | null;
  readonly runs: ReadonlyArray<BuiltRun>;
  readonly runGrowth: ReadonlyMap<string, number | null>;
  readonly lastAction: string | undefined;
}): HostPressureAgentMemory {
  const runs: Array<MemoryRun> = input.runs.slice(0, 6).map((run) => ({
    runId: run.runId,
    kind: run.kind,
    label: run.label,
    memoryBytes: run.memoryBytes,
    growthBytesPerMinute: input.runGrowth.get(run.runId) ?? null,
    startedAt: run.startedAt,
  }));
  return {
    since: input.since,
    growthBytesPerMinute: input.growthBytesPerMinute,
    runs,
    ...(input.lastAction === undefined ? {} : { lastAction: input.lastAction }),
  };
}

function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

/** Merges per-thread memory run breakdown and early warnings into `HostPressure.heaviestAgents`. */
export function mergeHostPressureMemory(
  pressure: HostPressure,
  overlay: ReadonlyMap<
    ThreadId,
    {
      readonly agent: string;
      readonly memoryBytes: number;
      readonly memory: HostPressureAgentMemory;
      readonly memoryWarned: boolean;
    }
  >,
): HostPressure {
  if (overlay.size === 0) return pressure;
  const seen = new Set<ThreadId>();
  const enriched: Array<HostPressureAgent> = pressure.heaviestAgents.map((agent) => {
    if (agent.threadId === null) return agent;
    const item = overlay.get(agent.threadId);
    if (item === undefined) return agent;
    seen.add(agent.threadId);
    return {
      ...agent,
      memory: item.memory,
      ...(item.memoryWarned ? { memoryWarned: true } : {}),
    };
  });
  for (const [threadId, item] of overlay) {
    if (!item.memoryWarned || seen.has(threadId)) continue;
    enriched.push({
      threadId,
      agent: item.agent,
      memoryBytes: roundCoarsely(item.memoryBytes),
      cpuCores: null,
      memory: item.memory,
      memoryWarned: true,
    });
  }
  return { ...pressure, heaviestAgents: enriched };
}
