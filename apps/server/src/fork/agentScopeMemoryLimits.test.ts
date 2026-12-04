// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { make } from "../process/agentScope.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));

interface LogEntry {
  readonly logLevel: string;
  readonly message: ReadonlyArray<unknown>;
}

const withMemoryEnv = <A, E>(
  env: Readonly<Record<string, string | undefined>>,
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly bin: string;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly logs: ReadonlyArray<LogEntry>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-memory-limits-"));
    const bin = NodePath.join(tmp, "bin");
    const runtimeDir = NodePath.join(tmp, "runtime");
    NodeFS.mkdirSync(bin, { recursive: true });
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }

    const calls: Array<ReadonlyArray<string>> = [];
    const logs: Array<LogEntry> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      logs.push({
        logLevel: String(logLevel),
        message: Array.isArray(message) ? message : [message],
      });
    });

    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          const [, verb] = args;
          if (verb === "show") {
            return output("LoadState=not-found\nActiveState=inactive\nResult=success\n");
          }
          return output("");
        }),
    });

    const fileSystem = yield* FileSystem.FileSystem;
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        XDG_RUNTIME_DIR: runtimeDir,
        ...env,
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (filePath, encoding) =>
          filePath === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(filePath, encoding),
      }),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );

    return yield* body({ scope, bin, calls, logs }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-limits-cfg-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const sliceMemoryCalls = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls
    .filter(([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice")
    .map((args) => args.slice(4));

describe("fork/agentScopeMemoryLimits", () => {
  it.effect(
    "keeps upstream slice defaults and omits scope MemoryMax when env vars are unset or blank",
    () => {
      memory.total = 16 * GiB;
      memory.swapKb = 2 * 1024 ** 2;
      return withMemoryEnv(
        {
          T3CODE_AGENT_SLICE_MEMORY_MAX: "   ",
          T3CODE_AGENT_SCOPE_MEMORY_MAX: "",
        },
        ({ scope, calls, logs }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            expect(sliceMemoryCalls(calls)).toEqual([
              [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
            ]);
            expect(launch.args.some((arg) => arg.startsWith("--property=MemoryMax="))).toBe(false);
            expect(logs.filter((entry) => entry.logLevel === "Warn")).toEqual([]);
            const startupLog = logs.find((entry) => entry.message.includes("Agent scopes are on"));
            expect(startupLog?.message).toContainEqual(
              expect.objectContaining({ high: 10 * GiB, max: 12 * GiB }),
            );
            expect(
              startupLog?.message.some(
                (part) => typeof part === "object" && part !== null && "scopeMemoryMax" in part,
              ),
            ).toBe(false);
          }),
      );
    },
  );

  it.effect.each([
    { raw: "8G", expectedMax: `${8 * GiB}`, expectedHigh: `${8 * GiB}` },
    { raw: " 10.5GiB ", expectedMax: `${Math.floor(10.5 * GiB)}`, expectedHigh: `${10 * GiB}` },
    { raw: "14gi", expectedMax: `${14 * GiB}`, expectedHigh: `${10 * GiB}` },
    { raw: "512M", expectedMax: `${512 * MiB}`, expectedHigh: `${512 * MiB}` },
    { raw: "256MiB", expectedMax: `${256 * MiB}`, expectedHigh: `${256 * MiB}` },
    { raw: "4096K", expectedMax: `${4096 * KiB}`, expectedHigh: `${4096 * KiB}` },
    { raw: "1T", expectedMax: `${TiB}`, expectedHigh: `${10 * GiB}` },
    { raw: "1073741824", expectedMax: `${GiB}`, expectedHigh: `${GiB}` },
    { raw: "1073741824B", expectedMax: `${GiB}`, expectedHigh: `${GiB}` },
    { raw: "50%", expectedMax: `${8 * GiB}`, expectedHigh: `${8 * GiB}` },
    { raw: "62.5%", expectedMax: `${10 * GiB}`, expectedHigh: `${10 * GiB}` },
    { raw: "100%", expectedMax: `${16 * GiB}`, expectedHigh: `${10 * GiB}` },
    { raw: "INFINITY", expectedMax: "infinity", expectedHigh: `${10 * GiB}` },
  ])(
    "applies T3CODE_AGENT_SLICE_MEMORY_MAX=$raw with MemoryHigh clamped to MemoryMax when swap is present",
    ({ raw, expectedMax, expectedHigh }) => {
      memory.total = 16 * GiB;
      memory.swapKb = 2 * 1024 ** 2;
      return withMemoryEnv({ T3CODE_AGENT_SLICE_MEMORY_MAX: raw }, ({ calls, logs }) =>
        Effect.sync(() => {
          expect(sliceMemoryCalls(calls)).toEqual([
            [`MemoryHigh=${expectedHigh}`, `MemoryMax=${expectedMax}`],
          ]);
          expect(logs.filter((entry) => entry.logLevel === "Warn")).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "keeps MemoryHigh=infinity on zero-swap hosts when slice MemoryMax is overridden",
    () => {
      memory.total = 20 * GiB;
      memory.swapKb = 0;
      return withMemoryEnv({ T3CODE_AGENT_SLICE_MEMORY_MAX: "12G" }, ({ calls }) =>
        Effect.sync(() => {
          expect(sliceMemoryCalls(calls)).toEqual([
            ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
          ]);
        }),
      );
    },
  );

  it.effect(
    "applies T3CODE_AGENT_SCOPE_MEMORY_MAX to every wrapped scope and ignores child env overrides",
    () => {
      memory.total = 16 * GiB;
      memory.swapKb = 0;
      return withMemoryEnv(
        {
          T3CODE_AGENT_SLICE_MEMORY_MAX: "10G",
          T3CODE_AGENT_SCOPE_MEMORY_MAX: "4G",
        },
        ({ scope, bin, logs }) =>
          Effect.gen(function* () {
            const startupLog = logs.find((entry) => entry.message.includes("Agent scopes are on"));
            expect(startupLog?.message).toContainEqual(
              expect.objectContaining({
                high: "infinity",
                max: 10 * GiB,
                scopeMemoryMax: 4 * GiB,
              }),
            );
            const owned = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
              env: {
                PATH: bin,
                T3CODE_AGENT_SCOPE_MEMORY_MAX: "infinity",
                T3CODE_AGENT_SLICE_MEMORY_MAX: "infinity",
              },
            });
            const shared = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              threadId: "b",
              shared: true,
            });
            const terminal = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "terminal",
              survivesRestart: true,
            });
            for (const launch of [owned, shared, terminal]) {
              expect(launch.args).toContain(`--property=MemoryMax=${4 * GiB}`);
            }
          }),
      );
    },
  );

  it.effect("recalculates percentage slice and scope overrides after a live RAM resize", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 0;
    return withMemoryEnv(
      {
        T3CODE_AGENT_SLICE_MEMORY_MAX: "75%",
        T3CODE_AGENT_SCOPE_MEMORY_MAX: "25%",
      },
      ({ scope, calls }) =>
        Effect.gen(function* () {
          const first = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "a",
          });
          expect(sliceMemoryCalls(calls)).toEqual([
            ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
          ]);
          expect(first.args).toContain(`--property=MemoryMax=${4 * GiB}`);

          memory.total = 32 * GiB;
          const second = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "a",
          });
          expect(sliceMemoryCalls(calls)).toEqual([
            ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
            ["MemoryHigh=infinity", `MemoryMax=${24 * GiB}`],
          ]);
          expect(second.args).toContain(`--property=MemoryMax=${8 * GiB}`);
        }),
    );
  });

  it.effect.each([
    "0",
    "0G",
    "0%",
    "-4G",
    "101%",
    "16GB",
    "1.5B",
    "0.0001K",
    "99999999999999999999",
    "abc",
    "8G --property=TasksMax=infinity",
  ])(
    "warns and falls back safely on invalid override %s while honoring the sibling var",
    (badValue) => {
      memory.total = 16 * GiB;
      memory.swapKb = 0;
      return withMemoryEnv(
        {
          T3CODE_AGENT_SLICE_MEMORY_MAX: badValue,
          T3CODE_AGENT_SCOPE_MEMORY_MAX: "infinity",
        },
        ({ scope, calls, logs }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            expect(sliceMemoryCalls(calls)).toEqual([
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
            ]);
            expect(launch.args).toContain("--property=MemoryMax=infinity");
            expect(logs.filter((entry) => entry.logLevel === "Warn")).toHaveLength(1);
          }),
      );
    },
  );
});
