// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries and runtime drop-ins live in a temp dir.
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
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { make } from "../process/agentScope.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";

interface FakeKernelFiles {
  readonly threadsMax?: string;
  readonly pidMax?: string;
  readonly proc1Cgroup?: string;
  readonly cgroupFiles?: Readonly<Record<string, string>>;
}

interface RunOptions {
  readonly kernel?: FakeKernelFiles;
  readonly staleDropIn?: boolean;
  readonly siblingDropIn?: boolean;
  readonly failRemove?: boolean;
}

const notFound = (path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "readFileString",
    pathOrDescriptor: path,
    description: "No such file or directory",
  });

const runAgentScopeInit = (options: RunOptions = {}) =>
  Effect.gen(function* () {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tasks-max-"));
    const bin = NodePath.join(tmp, "bin");
    const runtimeDir = NodePath.join(tmp, "runtime");
    const dropInDir = NodePath.join(runtimeDir, "systemd", "user.control", "app-t3code.slice.d");
    const staleDropInPath = NodePath.join(dropInDir, "50-TasksMaxScale.conf");
    const siblingDropInPath = NodePath.join(dropInDir, "50-CPUWeight.conf");

    NodeFS.mkdirSync(bin, { recursive: true });
    for (const name of ["systemd-run", "systemctl", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    if (options.staleDropIn === true || options.siblingDropIn === true) {
      NodeFS.mkdirSync(dropInDir, { recursive: true });
    }
    if (options.staleDropIn === true) {
      NodeFS.writeFileSync(staleDropInPath, "[Slice]\nTasksMax=2.6%\n");
    }
    if (options.siblingDropIn === true) {
      NodeFS.writeFileSync(siblingDropInPath, "[Slice]\nCPUWeight=10\n");
    }

    const calls: Array<ReadonlyArray<string>> = [];
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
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

    const kernel = options.kernel ?? {};
    const virtualFiles = new Map<string, string>();
    virtualFiles.set("/proc/meminfo", "MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n");
    if (kernel.threadsMax !== undefined) {
      virtualFiles.set("/proc/sys/kernel/threads-max", kernel.threadsMax);
    }
    if (kernel.pidMax !== undefined) {
      virtualFiles.set("/proc/sys/kernel/pid_max", kernel.pidMax);
    }
    if (kernel.proc1Cgroup !== undefined) {
      virtualFiles.set("/proc/1/cgroup", kernel.proc1Cgroup);
    }
    for (const [filePath, contents] of Object.entries(kernel.cgroupFiles ?? {})) {
      virtualFiles.set(filePath, contents);
    }

    const fileSystem = yield* FileSystem.FileSystem;

    return yield* Effect.gen(function* () {
      yield* make.pipe(
        Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          PATH: bin,
          XDG_RUNTIME_DIR: runtimeDir,
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (filePath, encoding) => {
            if (virtualFiles.has(filePath)) {
              return Effect.succeed(virtualFiles.get(filePath)!);
            }
            if (
              filePath === "/proc/sys/kernel/threads-max" ||
              filePath === "/proc/sys/kernel/pid_max" ||
              filePath === "/proc/1/cgroup" ||
              filePath.startsWith("/sys/fs/cgroup")
            ) {
              return Effect.fail(notFound(filePath));
            }
            return fileSystem.readFileString(filePath, encoding);
          },
          remove: (targetPath, removeOptions) =>
            options.failRemove === true && targetPath === staleDropInPath
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: targetPath,
                    description: "Permission denied",
                  }),
                )
              : fileSystem.remove(targetPath, removeOptions),
        }),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );

      const parentSetProperty = calls.find(
        ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code.slice",
      );
      return {
        parentProperties: parentSetProperty?.slice(4) ?? [],
        staleDropInExists: NodeFS.existsSync(staleDropInPath),
        siblingDropInExists: NodeFS.existsSync(siblingDropInPath),
        warnings: warnings.flat(),
      };
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-tasks-max-cfg-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

describe("fork/agentScopeTasksMax", () => {
  it.effect.each([
    {
      label: "host threads-max without root pids.max",
      kernel: { threadsMax: "187403\n", pidMax: "4194304\n", proc1Cgroup: "0::/init.scope\n" },
      expectedTasksMax: "TasksMax=46850",
    },
    {
      label: "container root cgroup pids.max",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids.max": "4096\n" },
      },
      expectedTasksMax: "TasksMax=1024",
    },
    {
      label: "container root cgroup pids.max set to max",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids.max": "max\n" },
      },
      expectedTasksMax: "TasksMax=46850",
    },
    {
      label: "pid_max minus one as tightest limit",
      kernel: { threadsMax: "100000\n", pidMax: "32768\n", proc1Cgroup: "0::/init.scope\n" },
      expectedTasksMax: "TasksMax=8191",
    },
    {
      label: "non-root PID 1 init.scope cgroup path",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/workload.slice/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/workload.slice/pids.max": "2000\n" },
      },
      expectedTasksMax: "TasksMax=500",
    },
    {
      label: "legacy system.slice PID 1 cgroup suffix",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/nested/system.slice\n",
        cgroupFiles: { "/sys/fs/cgroup/nested/pids.max": "1200\n" },
      },
      expectedTasksMax: "TasksMax=300",
    },
    {
      label: "legacy system PID 1 cgroup suffix",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/nested/system\n",
        cgroupFiles: { "/sys/fs/cgroup/nested/pids.max": "800\n" },
      },
      expectedTasksMax: "TasksMax=200",
    },
    {
      label: "hybrid cgroup v1/v2 container pids controller limit",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "11:pids:/\n1:name=systemd:/init.scope\n0::/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids/pids.max": "4096\n" },
      },
      expectedTasksMax: "TasksMax=1024",
    },
    {
      label: "legacy cgroup v1 container pids controller limit",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "11:pids:/container/app\n1:name=systemd:/container/app/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids/container/app/pids.max": "4096\n" },
      },
      expectedTasksMax: "TasksMax=1024",
    },
    {
      label: "all kernel and cgroup limits unreadable (fallback to systemd TASKS_MAX)",
      kernel: {},
      expectedTasksMax: "TasksMax=1048575",
    },
    {
      label: "tiny pids.max clamped to at least 1",
      kernel: {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids.max": "3\n" },
      },
      expectedTasksMax: "TasksMax=1",
    },
  ])(
    "sets explicit integer TasksMax matching systemd 25% calculation ($label)",
    ({ kernel, expectedTasksMax }) =>
      Effect.gen(function* () {
        const result = yield* runAgentScopeInit({ kernel });
        expect(result.parentProperties).toEqual(["CPUWeight=10", "IOWeight=10", expectedTasksMax]);
      }),
  );

  it.effect("removes stale runtime 50-TasksMaxScale.conf while preserving sibling drop-ins", () =>
    Effect.gen(function* () {
      const kernel: FakeKernelFiles = {
        threadsMax: "187403\n",
        pidMax: "4194304\n",
        proc1Cgroup: "0::/init.scope\n",
        cgroupFiles: { "/sys/fs/cgroup/pids.max": "4096\n" },
      };

      const first = yield* runAgentScopeInit({
        kernel,
        staleDropIn: true,
        siblingDropIn: true,
      });
      expect(first.staleDropInExists).toBe(false);
      expect(first.siblingDropInExists).toBe(true);
      expect(first.parentProperties).toEqual(["CPUWeight=10", "IOWeight=10", "TasksMax=1024"]);

      // Running again when 50-TasksMaxScale.conf is already gone succeeds cleanly.
      const second = yield* runAgentScopeInit({
        kernel,
        staleDropIn: false,
        siblingDropIn: true,
      });
      expect(second.staleDropInExists).toBe(false);
      expect(second.siblingDropInExists).toBe(true);
      expect(second.parentProperties).toEqual(["CPUWeight=10", "IOWeight=10", "TasksMax=1024"]);
    }),
  );

  it.effect("logs a warning and still sets integer TasksMax if drop-in removal fails", () =>
    Effect.gen(function* () {
      const result = yield* runAgentScopeInit({
        kernel: {
          threadsMax: "187403\n",
          pidMax: "4194304\n",
          proc1Cgroup: "0::/init.scope\n",
          cgroupFiles: { "/sys/fs/cgroup/pids.max": "4096\n" },
        },
        staleDropIn: true,
        failRemove: true,
      });
      expect(result.staleDropInExists).toBe(true);
      expect(result.parentProperties).toEqual(["CPUWeight=10", "IOWeight=10", "TasksMax=1024"]);
      expect(result.warnings).toContain("Could not remove stale TasksMaxScale runtime drop-in");
    }),
  );
});
