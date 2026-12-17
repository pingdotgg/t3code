// oxlint-disable effecttsgo/node-builtin-import -- the stop test drives real server processes.
import * as NodeChildProcess from "node:child_process";

import { it as effectIt } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId, type DiscoveredLocalServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import { FetchHttpClient } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PortScanner from "./PortScanner.ts";

const makeBackgroundPolicy = (shouldRunOpportunisticWork: Effect.Effect<boolean>) =>
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: () => Effect.void,
      removeRpcClient: () => Effect.void,
      snapshot: Effect.die("unused in PortScanner tests"),
      shouldRunScopeWork: () => shouldRunOpportunisticWork,
      shouldRunOpportunisticWork,
      shouldRunHostWork: shouldRunOpportunisticWork,
    }),
  );

const makeMissingSignal = () =>
  vi.fn((_pgid: number, _signal: "SIGTERM" | "SIGKILL") => {
    throw Object.assign(new Error("No such process"), { code: "ESRCH" });
  });

const processProbeFailure: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cwd: input.cwd,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
        description: "lsof is not installed in the test environment",
      }),
    }),
  );

const layerNoProc = FileSystem.layerNoop({});

const layerForeground = makeBackgroundPolicy(Effect.succeed(true));

const layerScanner = (backgroundPolicy = layerForeground) =>
  Layer.effect(PortScanner.PortDiscovery, PortScanner.make("scanner-state")).pipe(
    Layer.provide(backgroundPolicy),
  );

const layerProbeFailure = (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  fetch: typeof globalThis.fetch = globalThis.fetch,
  fileSystem: Layer.Layer<FileSystem.FileSystem> = layerNoProc,
) =>
  layerScanner().pipe(
    Layer.provide(
      Layer.mergeAll(
        fileSystem,
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
      ),
    ),
  );

const LSOF_TEST_PORT = 43_123;

const processOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const ownedScanner = (processIds: ReadonlyArray<number> = [1234]) =>
  Effect.tap(PortScanner.PortDiscovery, (scanner) =>
    scanner.registerTerminalProcesses({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
      processIds,
    }),
  );

const layerLsofScanner = (input: {
  readonly pid: () => number;
  readonly fetch: typeof globalThis.fetch;
  readonly stdout?: () => string;
  readonly backgroundPolicy?: Layer.Layer<BackgroundPolicy.BackgroundPolicy>;
}) =>
  layerScanner(input.backgroundPolicy ?? layerForeground).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed({
              stdout: input.stdout?.() ?? `p${input.pid()}\ncnode\nn*:${LSOF_TEST_PORT}\n`,
              stderr: "",
              code: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, input.fetch)),
        ),
      ),
    ),
  );

effectIt.effect("projects configured paths independently for simultaneous subscribers", () => {
  const docsUrl = `http://localhost:${LSOF_TEST_PORT}/docs`;
  const adminUrl = `http://localhost:${LSOF_TEST_PORT}/admin`;
  let ready = true;
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = String(input);
    return Promise.resolve(
      ready && (url === docsUrl || url === adminUrl)
        ? new Response("app", { headers: { "content-type": "text/html" } })
        : new Response("not found", { status: 404 }),
    );
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    const docsSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    const adminSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    yield* scanner.subscribe({ configuredUrls: [docsUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => docsSnapshots.push(servers)),
    );
    yield* scanner.subscribe({ configuredUrls: [adminUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => adminSnapshots.push(servers)),
    );
    yield* scanner.retain;

    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);

    ready = false;
    yield* TestClock.adjust(Duration.seconds(15));
    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

effectIt.effect("skips scheduled scans while no client is in the foreground", () => {
  let lsofRuns = 0;
  let foreground = true;
  const layer = layerLsofScanner({
    pid: () => 1234,
    fetch: (() => Promise.resolve(new Response("not found", { status: 404 }))) as typeof fetch,
    stdout: () => {
      lsofRuns += 1;
      return `p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`;
    },
    backgroundPolicy: makeBackgroundPolicy(Effect.sync(() => foreground)),
  });

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    yield* scanner.subscribe(
      { configuredUrls: [`http://localhost:${LSOF_TEST_PORT}/`], initialSnapshot: [] },
      () => Effect.void,
    );
    yield* scanner.retain;
    const afterInitialScan = lsofRuns;
    expect(afterInitialScan).toBeGreaterThan(0);

    foreground = false;
    yield* TestClock.adjust(Duration.seconds(15));
    expect(lsofRuns).toBe(afterInitialScan);

    foreground = true;
    yield* TestClock.adjust(Duration.seconds(3));
    expect(lsofRuns).toBeGreaterThan(afterInitialScan);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

effectIt.effect(
  "backs off steady-state background polling up to 15s and resets on process or listener changes",
  () => {
    let lsofRuns = 0;
    let stdout = `p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`;
    const layer = layerLsofScanner({
      pid: () => 1234,
      fetch: (() => Promise.resolve(new Response("not found", { status: 404 }))) as typeof fetch,
      stdout: () => {
        lsofRuns += 1;
        return stdout;
      },
    });

    return Effect.gen(function* () {
      const scanner = yield* ownedScanner([1234]);
      yield* scanner.subscribe({ configuredUrls: [], initialSnapshot: [] }, () => Effect.void);
      yield* scanner.retain;
      expect(lsofRuns).toBe(1);

      // Unchanged polls back off: 3s -> 6s -> 12s -> 15s cap.
      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(2);

      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(2);
      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(3);

      yield* TestClock.adjust(Duration.seconds(11));
      expect(lsofRuns).toBe(3);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(lsofRuns).toBe(4);

      yield* TestClock.adjust(Duration.seconds(14));
      expect(lsofRuns).toBe(4);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(lsofRuns).toBe(5);

      // Background agent-recovery scans keep the backed-off poll schedule intact.
      yield* scanner.scan([], { refreshAgents: "backoff" });
      expect(lsofRuns).toBe(6);
      yield* TestClock.adjust(Duration.seconds(14));
      expect(lsofRuns).toBe(6);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(lsofRuns).toBe(7);

      // Re-registering identical terminal PIDs keeps the idle backoff intact.
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [1234],
      });
      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(7);

      // A real terminal process change resets the idle sleep back to 3s without bursting immediately.
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [1234, 5678],
      });
      yield* Effect.yieldNow;
      expect(lsofRuns).toBe(7);
      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(8);

      // Back off to 6s again, then verify a listener change resets the next poll back to 3s.
      stdout = `p1234\ncnode\nn*:${LSOF_TEST_PORT}\np5678\ncnode\nn*:${LSOF_TEST_PORT + 1}\n`;
      yield* TestClock.adjust(Duration.seconds(6));
      expect(lsofRuns).toBe(9);
      yield* TestClock.adjust(Duration.seconds(3));
      expect(lsofRuns).toBe(10);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

effectIt.effect("discovers owned listeners without sending HTTP or TLS probes", () => {
  const owned = `p1234\ncnode\nn[::1]:${LSOF_TEST_PORT}\n`;
  const unowned = `p5678\ncrpc\nn127.0.0.1:${LSOF_TEST_PORT}\n`;
  let stdout = unowned;
  const requests: string[] = [];
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    requests.push(String(input));
    return Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } }));
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn, stdout: () => stdout });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect(yield* scanner.scan()).toHaveLength(0);
    stdout = `${owned}${unowned}`;
    expect(yield* scanner.scan()).toHaveLength(0);
    expect(requests).toEqual([]);

    stdout = owned;
    expect(yield* scanner.scan()).toHaveLength(1);
    expect(requests).toEqual([]);

    yield* scanner.unregisterTerminal({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
    });
    expect(yield* scanner.scan()).toHaveLength(0);
    expect(requests).toEqual([]);
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "excludes configured URLs answering with HTTP errors, non-navigation responses, or non-documents",
  () => {
    let pid = 1;
    let makeResponse = () =>
      new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    const fetchFn = ((_input: Parameters<typeof globalThis.fetch>[0]) =>
      Promise.resolve(makeResponse())) as typeof globalThis.fetch;
    const layer = layerLsofScanner({ pid: () => pid, fetch: fetchFn });
    const configuredUrl = `http://localhost:${LSOF_TEST_PORT}/`;

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const scan = () => scanner.scan([configuredUrl]);
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("ready", { status: 200, headers: { "content-type": "text/plain" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 304, headers: { location: "/cached" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response(null, { status: 204, headers: { "content-type": "text/html" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 302 });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("<html />", {
          status: 200,
          headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
        });
      expect(yield* scan()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  },
);

const PROC_NET_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:223D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001 1 0000000000000000 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5002 1 0000000000000000 100 0 0 10 0
   2: 0100007F:223D 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 5003 1 0000000000000000 20 4 30 10 -1
   3: 0A00000F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005 1 0000000000000000 100 0 0 10 0
`;
const PROC_NET_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004 1 0000000000000000 100 0 0 10 0
`;

effectIt.effect(
  "prefers Linux /proc over installed lsof, and bounds repeated socket owner lookups",
  () => {
    let lsofSpawns = 0;
    const fdWalks: string[] = [];
    const procFiles: Record<string, string> = {
      "/proc/net/tcp":
        PROC_NET_TCP +
        PROC_NET_TCP.split("\n")[1]!
          .replace("0100007F:223D", "0101007F:1388")
          .replace("5001", "5007"),
      "/proc/net/tcp6": PROC_NET_TCP6,
      "/proc/4242/comm": "python3\n",
    };
    const procFds: Record<string, Record<string, string>> = {
      "4242": {
        "0": "/dev/null",
        "3": "socket:[5001]",
        "4": "socket:[5004]",
        "5": "socket:[5007]",
      },
      "77": { "5": "socket:[9999]" },
    };
    const missing = FileSystem.makeNoop({});
    const fileSystem = FileSystem.layerNoop({
      readFileString: (path) => {
        const content = procFiles[path];
        return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["self", "77", "4242"]);
        const pid = /^\/proc\/(\d+)\/fd$/.exec(path)?.[1];
        const fds = pid === undefined ? undefined : procFds[pid];
        if (pid === undefined || fds === undefined) return missing.readDirectory(path);
        fdWalks.push(pid);
        return Effect.succeed(Object.keys(fds));
      },
      readLink: (path) => {
        const [, pid, fd] = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path) ?? [];
        const target = pid && fd ? procFds[pid]?.[fd] : undefined;
        return target === undefined ? missing.readLink(path) : Effect.succeed(target);
      },
    });
    const requests: string[] = [];
    const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
      requests.push(String(input));
      return Promise.resolve(new Response("hello", { headers: { "content-type": "text/html" } }));
    }) as typeof globalThis.fetch;
    const layer = layerProbeFailure(
      () => {
        lsofSpawns += 1;
        return Effect.succeed(processOutput("p4242\ncpython3\nn*:3001\nn*:8765\n"));
      },
      fetchFn,
      fileSystem,
    );

    return Effect.gen(function* () {
      const scanner = yield* ownedScanner([4242]);
      const first = yield* scanner.scan();
      expect(
        first.map(({ port, pid, processName, url }) => ({ port, pid, processName, url })),
      ).toEqual([
        { port: 3001, pid: 4242, processName: "python3", url: "http://localhost:3001" },
        { port: 8765, pid: 4242, processName: "python3", url: "http://localhost:8765" },
      ]);
      yield* scanner.scan();
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toEqual(["77", "4242", "77", "4242"]);
      yield* scanner.scan();
      yield* scanner.scan();
      expect(fdWalks).toEqual(["77", "4242", "77", "4242", "77", "4242"]);
      procFds["77"]!["6"] = "socket:[5006]";
      procFiles["/proc/net/tcp6"] =
        PROC_NET_TCP6 + PROC_NET_TCP.split("\n")[1]!.replace("5001", "5006");
      expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([3001]);
      const walksAfterCollision = fdWalks.length;
      procFiles["/proc/net/tcp"] = PROC_NET_TCP.split("\n")[0]!;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6.split("\n")[0]!;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toHaveLength(walksAfterCollision);
      expect(requests).toEqual([]);

      procFiles["/proc/net/tcp"] = PROC_NET_TCP;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6;
      expect((yield* scanner.scan()).map(({ pid }) => pid)).toEqual([4242, 4242]);
      yield* scanner.retain.pipe(Effect.scoped);
      procFds["77"] = procFds["4242"]!;
      delete procFds["4242"];
      procFiles["/proc/77/comm"] = "python3\n";
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [77],
      });
      expect((yield* scanner.scan()).map(({ port, pid }) => ({ port, pid }))).toEqual([
        { port: 3001, pid: 77 },
        { port: 8765, pid: 77 },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.each([
  { mode: "missing", fallback: true },
  { mode: "denied", fallback: true },
  { mode: "invalid", fallback: true },
  { mode: "fd-unavailable", fallback: true },
  { mode: "fd-budget", fallback: true },
  { mode: "fd-budget-no-lsof", fallback: true },
  { mode: "ipv6-denied", fallback: true },
  { mode: "ipv6-absent", fallback: false },
  { mode: "empty", fallback: false },
  { mode: "darwin", fallback: true },
] as const)("uses lsof only if Linux /proc is unusable: $mode", ({ mode, fallback }) => {
  let lsofSpawns = 0;
  let procWalks = 0;
  const missing = FileSystem.makeNoop({});
  const layer = layerScanner().pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            if (!path.startsWith("/proc/net/tcp") || mode === "missing") {
              return missing.readFileString(path);
            }
            if (mode === "denied" || (mode === "ipv6-denied" && path.endsWith("tcp6"))) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                }),
              );
            }
            if (mode === "ipv6-absent" && path.endsWith("tcp6")) {
              return missing.readFileString(path);
            }
            if (mode === "invalid") return Effect.succeed("unusable table");
            return Effect.succeed(
              mode === "fd-unavailable" || mode.startsWith("fd-budget")
                ? PROC_NET_TCP
                : PROC_NET_TCP.split("\n")[0]!,
            );
          },
          readDirectory: (path) => {
            if (!mode.startsWith("fd-budget")) return missing.readDirectory(path);
            if (path === "/proc") procWalks += 1;
            if (mode === "fd-budget-no-lsof") {
              if (path === "/proc") return Effect.succeed(["1234", "9999"]);
              if (path === "/proc/1234/fd") return Effect.succeed(["3"]);
            }
            return Effect.succeed(
              path === "/proc"
                ? ["1", "1234"]
                : Array.from({ length: 50_000 }, (_, i) => String(i)),
            );
          },
          readLink: (path) =>
            mode === "fd-budget-no-lsof" && path === "/proc/1234/fd/3"
              ? Effect.succeed("socket:[5001]")
              : mode.startsWith("fd-budget")
                ? Effect.succeed("/dev/null")
                : missing.readLink(path),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            lsofSpawns += 1;
            if (mode === "fd-budget-no-lsof") return processProbeFailure(input);
            return Effect.succeed(processOutput(`p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`));
          },
        }),
        Layer.succeed(HostProcess.Platform, mode === "darwin" ? "darwin" : "linux"),
        FetchHttpClient.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect((yield* scanner.scan()).map(({ port }) => port)).toEqual(
      mode === "fd-budget-no-lsof" ? [8765] : fallback ? [LSOF_TEST_PORT] : [],
    );
    if (mode === "fd-budget-no-lsof") {
      for (let i = 0; i < 3; i += 1) {
        expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([8765]);
      }
      expect(procWalks).toBe(4);
    }
    expect(lsofSpawns).toBe(fallback ? 1 : 0);
  }).pipe(Effect.provide(layer));
});

effectIt.effect("rechecks the socket owner before stopping a Linux server without lsof", () => {
  let holder = "4242";
  const missing = FileSystem.makeNoop({});
  const layer = layerProbeFailure(
    (input) =>
      input.command === "lsof"
        ? processProbeFailure(input)
        : Effect.succeed(processOutput("4242 1 4300\n5000 1 5300\n")),
    () => Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } })),
    FileSystem.layerNoop({
      readFileString: (path) => {
        if (path === "/proc/net/tcp") {
          return Effect.succeed(PROC_NET_TCP.split("\n").slice(0, 2).join("\n"));
        }
        if (/^\/proc\/(4242|5000)\/comm$/.test(path)) return Effect.succeed("node\n");
        if (/^\/proc\/(4242|5000)\/environ$/.test(path)) {
          return Effect.succeed(
            `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
          );
        }
        return missing.readFileString(path);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["4242", "5000"]);
        if (/^\/proc\/(4242|5000)\/fd$/.test(path)) {
          return Effect.succeed(path === `/proc/${holder}/fd` ? ["3"] : []);
        }
        return missing.readDirectory(path);
      },
      readLink: (path) =>
        path === `/proc/${holder}/fd/3` ? Effect.succeed("socket:[5001]") : missing.readLink(path),
    }),
  );

  const signal = makeMissingSignal();
  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, port: 8765 }]);

    // The socket outlives its original holder. Its old pid now belongs to another agent job.
    holder = "5000";
    const result = yield* scanner
      .stopServer({ pid: 4242, port: 8765 })
      .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => null }));
    expect(signal).not.toHaveBeenCalled();
    expect(result).toBe("not-found");
    expect(yield* scanner.scan()).toMatchObject([{ pid: 5000, port: 8765 }]);
    yield* scanner.stopServer({ pid: 5000, port: 8765 });
    expect(signal).toHaveBeenCalledExactlyOnceWith(5300, "SIGTERM");
  }).pipe(Effect.provide(layer), Effect.provideService(PortScanner.ProcessGroupSignaler, signal));
});

effectIt.effect.each(["linux", "darwin"] as const)(
  "reads no listeners on %s while T3CODE_PORT_DISCOVERY=0, and still probes configured URLs",
  (platform) => {
    const configuredUrl = `http://localhost:${LSOF_TEST_PORT}/docs`;
    const commands: string[] = [];
    const fileReads: string[] = [];
    const requests: string[] = [];
    const missing = FileSystem.makeNoop({});
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              fileReads.push(path);
              return missing.readFileString(path);
            },
            readDirectory: (path) => {
              fileReads.push(path);
              return missing.readDirectory(path);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              commands.push(input.command);
              return Effect.succeed(processOutput(`p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`));
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, { T3CODE_PORT_DISCOVERY: "0" }),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (input) => {
                requests.push(String(input));
                return Promise.resolve(
                  new Response("docs", { headers: { "content-type": "text/html" } }),
                );
              }),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* ownedScanner();
      scanner.trackAgent();
      expect(yield* scanner.scan()).toEqual([]);
      expect(yield* scanner.scan([configuredUrl])).toMatchObject([
        { port: LSOF_TEST_PORT, pid: null, terminal: null, url: configuredUrl },
      ]);
      expect(requests).toEqual([configuredUrl]);
      expect(commands).toEqual([]);
      expect(fileReads).toEqual([]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.each(["linux", "darwin"] as const)(
  "skips the DevTools port of a browser an agent's tool launched on %s",
  (platform) => {
    const appPort = 43_126;
    const devToolsPort = 43_127;
    const agentEnvironment = `PATH=/usr/bin\0T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`;
    const procFiles: Record<string, string> = {
      "/proc/4242/environ": agentEnvironment,
      "/proc/4242/cmdline": "node\0server.js\0",
      "/proc/6000/environ": agentEnvironment,
      "/proc/6000/cmdline": "/opt/google/chrome/chrome\0--remote-debugging-port=0\0about:blank\0",
    };
    const missing = FileSystem.makeNoop({});
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const content = procFiles[path];
              return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.succeed(
                processOutput(
                  input.command === "lsof"
                    ? `p4242\ncnode\nn127.0.0.1:${appPort}\np6000\ncchrome\nn127.0.0.1:${devToolsPort}\n`
                    : `  4242 1 4242 node server.js PATH=/usr/bin T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                        `  6000 1 6000 /opt/google/chrome/chrome --remote-debugging-port=0 about:blank PATH=/usr/bin T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n`,
                ),
              ),
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.Fetch, () => Promise.reject(new Error()))),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      expect(yield* scanner.scan()).toMatchObject([
        { port: appPort, pid: 4242, agent: { threadId: "thread-agent" } },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.each(["linux", "darwin"] as const)(
  "attributes listeners to the agent thread in their environment on %s, after the agent exits",
  (platform) => {
    const agentPort = 43_124;
    const otherPort = 43_125;
    // The agent CLI has the thread in its environment too; its own port is not a server.
    const agentListener = `p4242\ncnode\nn127.0.0.1:${agentPort}\np4300\ncagy\nn127.0.0.1:43126\n`;
    const otherListener = `p5000\ncpostgres\nn127.0.0.1:${otherPort}\n`;
    let lsofStdout = otherListener;
    let lsofFails = false;
    let environmentFails = false;
    let lsofCalls = 0;
    let environmentReads = 0;
    const requests: string[] = [];
    const missing = FileSystem.makeNoop({});
    const procEnviron: Record<string, string> = {
      "/proc/4242/environ": `PATH=/usr/bin\0T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/5000/environ": "PATH=/usr/bin\0",
    };
    const procAgent: Record<string, string> = {
      "/proc/4242/stat": "4242 (node) S 4300 4242 4242 0",
      "/proc/4300/environ": `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4300/stat": `4300 (agy acp) S ${process.pid} 4300 4300 0`,
    };
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const agent = procAgent[path];
              if (agent !== undefined) return Effect.succeed(agent);
              const content = procEnviron[path];
              if (content === undefined) return missing.readFileString(path);
              environmentReads += 1;
              return Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "lsof") {
                lsofCalls += 1;
                return lsofFails
                  ? Effect.fail(
                      new ProcessRunner.ProcessTimeoutError({
                        command: input.command,
                        argumentCount: input.args.length,
                        cwd: input.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed(processOutput(lsofStdout));
              }
              if (input.args[0] === "-A") {
                return Effect.succeed(processOutput(`4242 4300 4242\n4300 ${process.pid} 4300\n`));
              }
              if (environmentFails) {
                return Effect.fail(
                  new ProcessRunner.ProcessTimeoutError({
                    command: input.command,
                    argumentCount: input.args.length,
                    timeoutMs: 5_000,
                  }),
                );
              }
              environmentReads += 1;
              return Effect.succeed(
                processOutput(
                  `  4242 4300 4242 node server.js PATH=/usr/bin T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent HOME=/Users/dev\n` +
                    `  4300 ${process.pid} 4300 agy acp T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                    "  5000     1 5000 postgres -D /data PATH=/usr/bin\n",
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (input) => {
                requests.push(String(input));
                return Promise.resolve(
                  new Response("app", { headers: { "content-type": "text/html" } }),
                );
              }),
            ),
          ),
        ),
      ),
    );

    const signal = makeMissingSignal();
    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      // Startup reads listeners once. With none marked, later scans stay idle.
      expect(yield* scanner.scan()).toEqual([]);
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(1);

      // The agent exits before any client looks, and the first read fails; its server is still
      // found.
      lsofStdout = `${agentListener}${otherListener}`;
      scanner.trackAgent()();
      lsofFails = true;
      expect(yield* scanner.scan()).toEqual([]);
      lsofFails = false;
      if (platform === "darwin") {
        environmentFails = true;
        expect(yield* scanner.scan()).toEqual([]);
        environmentFails = false;
      }
      expect(yield* scanner.scan()).toMatchObject([
        { port: agentPort, pid: 4242, terminal: null, agent: { threadId: "thread-agent" } },
      ]);
      expect(requests).toEqual([]);

      expect(yield* scanner.scan()).toHaveLength(1);
      expect(environmentReads).toBe(2);

      // Stop reads its target's environment again rather than trust the cache, and still finds it.
      yield* scanner.stopServer({ pid: 4242, port: agentPort });
      expect(signal).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
      expect(environmentReads).toBe(3);

      lsofStdout = otherListener;
      expect(yield* scanner.scan()).toEqual([]);
      const lsofCallsAfterExit = lsofCalls;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(lsofCallsAfterExit);
    }).pipe(Effect.provide(layer), Effect.provideService(PortScanner.ProcessGroupSignaler, signal));
  },
);

// https://github.com/pingdotgg/t3code/issues/51779
effectIt.effect.each(["linux", "darwin"] as const)(
  "does not list loopback ports of stdio MCP servers the agent CLI runs on %s",
  (platform) => {
    // colab-mcp under agy, as the report's `ps`: one copy spawned directly, one through `uv`. Both
    // stay in the agent CLI's process group, inherit its thread id, and open a loopback socket
    // as soon as the MCP server initializes.
    const missing = FileSystem.makeNoop({});
    const procFiles: Record<string, string> = {
      "/proc/4300/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4300/stat": `4300 (agy) S ${process.pid} 4300 4300 0`,
      "/proc/4400/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4400/stat": "4400 (uv) S 4300 4300 4300 0",
      "/proc/4500/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4500/stat": "4500 (python3) S 4300 4300 4300 0",
      "/proc/4600/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4600/stat": "4600 (python) S 4400 4300 4300 0",
    };
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const content = procFiles[path];
              return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.succeed(
                processOutput(
                  input.command === "lsof"
                    ? "p4500\ncpython3\nn[::1]:52749\nn127.0.0.1:52750\n" +
                        "p4600\ncpython\nn[::1]:52756\nn127.0.0.1:52757\n"
                    : input.args.includes("-E")
                      ? `4500 4300 4300 python3 colab-mcp T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                        `4600 4400 4300 python colab-mcp T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n`
                      : input.args.includes("pid=,ppid=")
                        ? `4300 ${process.pid}\n`
                        : `4300 ${process.pid} 4300\n4400 4300 4300\n4500 4300 4300\n4600 4400 4300\n`,
                ),
              ),
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, () =>
                Promise.reject(new Error("not an HTTP server")),
              ),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      expect(yield* scanner.scan()).toEqual([]);
    }).pipe(Effect.provide(layer));
  },
);

// https://github.com/pingdotgg/t3code/issues/57211
effectIt.effect.each(
  (["linux", "darwin"] as const).flatMap((platform) =>
    (["binary", "npm launcher"] as const).map((cli) => ({ platform, cli })),
  ),
)(
  "does not pin a session on a stdio MCP server Codex starts outside its group ($platform, $cli)",
  ({ platform, cli }) => {
    // `codex app-server` starts each stdio MCP server as the leader of a new process group, with
    // the thread id T3 Code passes in its env. The server opens a loopback port for itself.
    const thread = ThreadId.make("thread-agent");
    const missing = FileSystem.makeNoop({});
    // From npm, `codex` is a Node launcher that runs the binary in its own group.
    const codexParent = cli === "binary" ? process.pid : 4200;
    // A dev server an MCP tool starts detached inherits the MCP server's whole environment.
    const processes = new Map([
      [4200, { parent: process.pid, group: 4200, command: "node codex.js", marked: false }],
      [4300, { parent: codexParent, group: codexParent, command: "codex", marked: false }],
      [4500, { parent: 4300, group: 4500, command: "node firecrawl-local mcp", marked: true }],
      [4600, { parent: 4500, group: 4600, command: "node vite", marked: true }],
      // Default spawn options leave a dev server in the MCP server's group.
      [4700, { parent: 4500, group: 4500, command: "node server.js", marked: true }],
    ]);
    const environment = (pid: number) =>
      processes.get(pid)?.marked
        ? [
            `${PortScanner.AGENT_THREAD_ENV}=${thread}`,
            `${PortScanner.AGENT_MCP_SERVER_ENV}=1`,
            "T3CODE_RESOURCE_OWNER=scanner-state",
          ]
        : ["PATH=/usr/bin"];
    const requestedRows = (
      pids: string | undefined,
      row: (pid: number, found: NonNullable<ReturnType<typeof processes.get>>) => string,
    ) =>
      (pids ?? "")
        .split(",")
        .map(Number)
        .flatMap((pid) => {
          const found = processes.get(pid);
          return found === undefined ? [] : [row(pid, found)];
        })
        .join("\n");
    let listeners = [4500];
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const [, pid, file] = /^\/proc\/(\d+)\/(environ|stat)$/.exec(path) ?? [];
              const found = processes.get(Number(pid));
              if (found === undefined) return missing.readFileString(path);
              return Effect.succeed(
                file === "environ"
                  ? `${environment(Number(pid)).join("\0")}\0`
                  : `${pid} (${found.command}) S ${found.parent} ${found.group} ${found.group} 0`,
              );
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "lsof") {
                return Effect.succeed(
                  processOutput(
                    listeners.map((pid) => `p${pid}\ncnode\nn127.0.0.1:${pid}\n`).join(""),
                  ),
                );
              }
              const columns = input.args[input.args.indexOf("-o") + 1];
              return Effect.succeed(
                processOutput(
                  requestedRows(input.args.at(-1), (pid, found) =>
                    input.args.includes("-E")
                      ? `${pid} ${found.parent} ${found.group} ${found.command} ${environment(pid).join(" ")}`
                      : columns === "pid=,ppid="
                        ? `${pid} ${found.parent}`
                        : `${pid} ${found.parent} ${found.group}`,
                  ),
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, () =>
                Promise.reject(new Error("not an HTTP server")),
              ),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      scanner.trackAgent();
      // A pinned session is never closed, so a pending provider update waits on it forever.
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(false);
      expect(yield* scanner.scan()).toEqual([]);

      listeners = [4500, 4600];
      expect(yield* scanner.scan()).toMatchObject([{ pid: 4600, agent: { threadId: thread } }]);
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);

      listeners = [4500, 4700];
      expect(yield* scanner.scan()).toMatchObject([{ pid: 4700, agent: { threadId: thread } }]);
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);

      // The MCP server exits. Unix reparents its dev server, here to a user service manager.
      listeners = [4600];
      processes.delete(4500);
      processes.set(4600, { ...processes.get(4600)!, parent: 900 });
      processes.set(900, { parent: 1, group: 900, command: "systemd", marked: false });
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect("stops only a job's own process group", () =>
  Effect.sync(() => {
    const serverPid = 100;
    const launcherPid = 150;
    const rows = [
      { pid: 10, ppid: 1, pgid: 10 }, // `vp run dev`, whose job holds this server
      { pid: 20, ppid: 10, pgid: 10 }, // the web dev server in the same job
      { pid: serverPid, ppid: 10, pgid: 10 },
      { pid: launcherPid, ppid: serverPid, pgid: 10 }, // Linux ProcessLauncher worker
      { pid: 200, ppid: serverPid, pgid: 200 }, // direct agent CLI
      { pid: 210, ppid: 200, pgid: 200 }, // a server it spawned without a group of its own
      { pid: 250, ppid: launcherPid, pgid: 250 }, // launcher-spawned agent CLI (e.g. agy acp)
      { pid: 260, ppid: 250, pgid: 250 }, // a server in the launcher-spawned agent CLI's group
      { pid: 270, ppid: 250, pgid: 270 }, // a job started by the launcher-spawned agent CLI
      { pid: 300, ppid: 200, pgid: 300 }, // agent tool shell
      { pid: 400, ppid: 300, pgid: 400 }, // `npm run dev &`
      { pid: 401, ppid: 400, pgid: 400 },
      { pid: 500, ppid: serverPid, pgid: 500 }, // terminal shell
      { pid: 600, ppid: 500, pgid: 600 }, // terminal job
    ];
    const table = new Map(rows.map((row) => [row.pid, row]));
    expect(PortScanner.stoppableProcessGroup(table, 401, serverPid, launcherPid)).toBe(400);
    expect(PortScanner.stoppableProcessGroup(table, 600, serverPid, launcherPid)).toBe(600);
    expect(PortScanner.stoppableProcessGroup(table, 270, serverPid, launcherPid)).toBe(270);
    for (const pid of [20, 150, 210, 250, 260, 500, 999]) {
      expect(PortScanner.stoppableProcessGroup(table, pid, serverPid, launcherPid)).toBeNull();
    }
    expect(
      PortScanner.stoppableProcessGroup(table, 260, serverPid, new Set([151, launcherPid])),
    ).toBeNull();
    // The tool shell is the command; its `npm run dev &` job only inherited the name.
    const variables = new Map([
      [200, new Map<string, string>()],
      [300, new Map([["COMMAND", "a"]])],
      [400, new Map([["COMMAND", "a"]])],
    ]);
    expect([...PortScanner.agentCommandsInGroup(variables, table.get(300)!)]).toEqual([
      ["COMMAND", "a"],
    ]);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(400)!).size).toBe(0);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(600)!).size).toBe(0);
  }),
);

effectIt.effect(
  "excludes Linux agent CLIs from active and retired launchers while keeping their dev servers",
  () => {
    const firstLauncherPid = 9_000;
    let launcherPid = firstLauncherPid;
    const firstDevPort = 43_201;
    const secondDevPort = 43_202;
    let lsofStdout =
      `p4300\ncagy\nn127.0.0.1:43200\n` +
      `p4301\ncclaude\nn127.0.0.1:43199\n` +
      `p4242\ncnode\nn127.0.0.1:${firstDevPort}\n`;
    const procFiles: Record<string, string> = {
      "/proc/4300/environ": `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agy\0`,
      "/proc/4300/stat": `4300 (agy) S ${launcherPid} 4300 4300 0`,
      "/proc/4301/environ": `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-claude\0`,
      "/proc/4301/stat": `4301 (claude) S ${process.pid} 4301 4301 0`,
      "/proc/4242/environ": `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agy\0`,
      "/proc/4242/stat": "4242 (node) S 4300 4242 4242 0",
    };
    const missing = FileSystem.makeNoop({});
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const content = procFiles[path];
              return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              input.command === "lsof"
                ? Effect.succeed(processOutput(lsofStdout))
                : Effect.succeed(
                    processOutput(
                      `${launcherPid} ${process.pid} ${process.pid}\n` +
                        `4300 ${launcherPid} 4300\n` +
                        "4242 4300 4300\n",
                    ),
                  ),
          }),
          Layer.succeed(ProcessLauncher.ProcessLauncher, {
            currentPid: Effect.sync(() => launcherPid),
            pids: Effect.sync(() => new Set([firstLauncherPid, launcherPid])),
          }),
          Layer.succeed(HostProcess.Platform, "linux"),
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.Fetch, () => Promise.reject(new Error()))),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      expect(yield* scanner.scan()).toMatchObject([
        { port: firstDevPort, pid: 4242, agent: { threadId: "thread-agy" } },
      ]);

      // Refuses to stop a server sharing the ProcessLauncher-spawned agent CLI's process group.
      const stop = yield* Effect.flip(scanner.stopServer({ pid: 4242, port: firstDevPort }));
      expect(stop.reason).toBe("shared-group");

      // An older agent CLI can open a port after the helper has already retired.
      launcherPid = 9_001;
      procFiles["/proc/4302/environ"] =
        `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agy\0`;
      procFiles["/proc/4302/stat"] = `4302 (agy) S ${firstLauncherPid} 4302 4302 0`;
      procFiles["/proc/4400/environ"] =
        `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agy-2\0`;
      procFiles["/proc/4400/stat"] = `4400 (agy) S ${launcherPid} 4400 4400 0`;
      procFiles["/proc/4401/environ"] =
        `T3CODE_RESOURCE_OWNER=scanner-state\0${PortScanner.AGENT_THREAD_ENV}=thread-agy-2\0`;
      procFiles["/proc/4401/stat"] = "4401 (node) S 4400 4401 4401 0";
      lsofStdout =
        "p4302\ncagy\nn127.0.0.1:43209\np4400\ncagy\nn127.0.0.1:43210\n" +
        `p4401\ncnode\nn127.0.0.1:${secondDevPort}\n`;

      expect(yield* scanner.scan()).toMatchObject([
        { port: secondDevPort, pid: 4401, agent: { threadId: "thread-agy-2" } },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.each([
  {
    case: "its parent's arguments",
    leader: { command: "node server.js", env: "COMMAND=cmd-a" },
    parent: { command: "/bin/bash -c set -m; COMMAND=cmd-a node server.js & wait", env: "" },
    stops: ["cmd-a"],
  },
])("on macOS, a stop names the command in the leader's environment, not $case", (scenario) => {
  const port = 43_127;
  // macOS `ps -E` prints the environment after the arguments; plain `ps` prints only the arguments.
  const command = (row: { command: string; env: string }, withEnvironment: boolean) =>
    withEnvironment
      ? `${row.command} PATH=/usr/bin T3CODE_RESOURCE_OWNER=scanner-state ${PortScanner.AGENT_THREAD_ENV}=thread-a ${row.env}`.trim()
      : row.command;
  const layer = layerScanner().pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.command === "lsof") {
              return Effect.succeed(processOutput(`p4242\ncnode\nn127.0.0.1:${port}\n`));
            }
            if (input.args[0] === "-A") {
              return Effect.succeed(
                processOutput(`4242 4300 4242\n4300 4200 4300\n4200 ${process.pid} 4200\n`),
              );
            }
            const withEnvironment = input.args.includes("-E");
            const withParent = input.args.includes("pid=,ppid=,pgid=,command=");
            return Effect.succeed(
              processOutput(
                `  4242${withParent ? " 4300 4242" : ""} ${command(scenario.leader, withEnvironment)}\n` +
                  `  4300${withParent ? " 4200 4300" : ""} ${command(scenario.parent, withEnvironment)}\n`,
              ),
            );
          },
        }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FetchHttpClient.layer,
      ),
    ),
  );

  const signal = makeMissingSignal();
  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    scanner.trackAgent();
    const stops: string[] = [];
    yield* scanner.watchAgentCommandStops({
      variable: "COMMAND",
      onStop: (stopped) => Effect.sync(() => stops.push(stopped)),
      onStopAbandoned: () => Effect.void,
    });
    expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, agent: { threadId: "thread-a" } }]);
    yield* scanner.stopServer({ pid: 4242, port });
    expect(signal).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
    expect(stops).toEqual(scenario.stops);
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(PortScanner.ProcessGroupSignaler, signal),
  );
});

const AGENT_SERVER_SCRIPT = `
const server = require("node:http").createServer((_, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<html></html>");
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(process.pid + " " + server.address().port + "\\n");
});
`;

const AGENT_COMMAND_ENV = "T3CODE_TEST_AGENT_COMMAND";

/**
 * A real HTML server with an agent's environment, started the way an agent's tool shell starts a
 * job: under a detached shell with job control, in a group of its own. Release kills only the pids
 * it started.
 */
const agentServer = (owner = "scanner-state", role = "interactive") =>
  Effect.acquireRelease(
    Effect.callback<{
      readonly child: NodeChildProcess.ChildProcess;
      readonly pid: number;
      readonly port: number;
      readonly exited: Promise<void>;
    }>((resume) => {
      const env = {
        ...process.env,
        [PortScanner.AGENT_THREAD_ENV]: "thread-live",
        T3CODE_RESOURCE_OWNER: owner,
        T3CODE_RESOURCE_ROLE: role,
      };
      // dash ignores `set -m` without a terminal; bash, like agent tool shells, honors it.
      const child = NodeChildProcess.spawn(
        "bash",
        [
          "-c",
          `set -m; env "$2=$3" "$0" -e "$1" & wait`,
          process.execPath,
          AGENT_SERVER_SCRIPT,
          AGENT_COMMAND_ENV,
          "command-live",
        ],
        { detached: true, env, stdio: ["ignore", "pipe", "ignore"] },
      );
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.once("error", (error) => resume(Effect.die(error)));
      child.stdout?.once("data", (chunk) => {
        const [pid, port] = String(chunk).trim().split(" ").map(Number);
        resume(Effect.succeed({ child, pid: pid!, port: port!, exited }));
      });
    }),
    ({ child, pid }) =>
      Effect.sync(() => {
        for (const target of [pid, child.pid]) {
          try {
            if (target !== undefined) process.kill(target, "SIGKILL");
          } catch {}
        }
      }),
  );

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

effectIt.live("stops an agent's server through its job's group, and only a listed server", () =>
  Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    yield* Effect.acquireRelease(Effect.sync(scanner.trackAgent), (release) =>
      Effect.sync(release),
    );
    const job = yield* agentServer();
    const foreign = yield* agentServer("other-state");
    const settlement = yield* agentServer("scanner-state", "settlement:cleanup-action");
    yield* scanner.registerTerminalProcesses({
      threadId: "thread-live",
      terminalId: "cleanup-action",
      processIds: [],
      keepOnSettle: true,
    });
    const stops: Array<readonly [string, boolean]> = [];
    yield* scanner.watchAgentCommandStops({
      variable: AGENT_COMMAND_ENV,
      onStop: (command) => Effect.sync(() => stops.push([command, isRunning(job.pid)])),
      onStopAbandoned: () => Effect.die("the signal reached the job"),
    });

    expect(yield* scanner.scan()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pid: job.pid,
          port: job.port,
          agent: { threadId: "thread-live" },
        }),
      ]),
    );

    const unlisted = yield* Effect.flip(scanner.stopServer({ pid: process.pid, port: job.port }));
    expect(unlisted.reason).toBe("not-found");
    expect(stops).toEqual([]);

    const wrongOwner = yield* Effect.flip(
      scanner.stopServer({
        pid: job.pid,
        port: job.port,
        threadId: ThreadId.make("other-thread"),
      }),
    );
    expect(wrongOwner.reason).toBe("not-found");
    expect(isRunning(job.pid)).toBe(true);
    yield* scanner.stopThreadServers({
      threadId: ThreadId.make("other-thread"),
      shouldStop: Effect.succeed(true),
      mode: "settled",
    });
    expect(isRunning(job.pid)).toBe(true);
    const checked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const staleCleanup = yield* scanner
      .stopThreadServers({
        threadId: ThreadId.make("thread-live"),
        mode: "settled",
        shouldStop: Deferred.succeed(checked, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(false),
        ),
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(checked);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(staleCleanup);
    expect(isRunning(job.pid)).toBe(true);
    yield* scanner.stopThreadServers({
      threadId: ThreadId.make("thread-live"),
      shouldStop: Effect.succeed(true),
      mode: "settled",
    });
    expect(stops).toEqual([["command-live", true]]);
    // The shell waits on its job, so it exits once the job has.
    yield* Effect.promise(() => job.exited);
    expect(isRunning(job.pid)).toBe(false);
    expect(isRunning(foreign.pid)).toBe(true);
    expect(isRunning(settlement.pid)).toBe(true);
    yield* scanner.unregisterTerminal({ threadId: "thread-live", terminalId: "cleanup-action" });
    yield* scanner.stopThreadServers({
      threadId: ThreadId.make("thread-live"),
      shouldStop: Effect.succeed(true),
      mode: "settled",
    });
    yield* Effect.promise(() => settlement.exited);
    expect(isRunning(settlement.pid)).toBe(false);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerScanner().pipe(
        Layer.provide(ProcessRunner.layer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
      ),
    ),
  ),
);
effectIt.effect.each(["linux-proc", "linux-lsof", "darwin", "win32"] as const)(
  "detects per-PID agent servers on %s even across shared ports and refreshes reused PIDs while retained",
  (mode) => {
    const platform = mode === "darwin" || mode === "win32" ? mode : "linux";
    const missing = FileSystem.makeNoop({});
    const threadA = ThreadId.make("thread-agent-a");
    const threadB = ThreadId.make("thread-agent-b");
    const cliThread = ThreadId.make("thread-cli");
    const terminalThread = ThreadId.make("thread-terminal");
    let reused = false;
    // Ports: 43130 = A87A (shared by threadA, threadB, and unowned PID 4500),
    // 43131 = A87B (agent CLI), 43132 = A87C (terminal).
    const procTcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001",
      "   1: 00000000:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5003",
      "   2: 0100007F:A87B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004",
      "   3: 0100007F:A87C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005",
    ].join("\n");
    const procTcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:A87A 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5002",
    ].join("\n");
    const procInodesByPid: Record<string, string> = {
      "4242": "5001",
      "4243": "5002",
      "4500": "5003",
      "4300": "5004",
      "4400": "5005",
    };
    // The scanner only trusts a thread id from a process it owns (stateDir = "scanner-state").
    const resourceOwnerEntry = "T3CODE_RESOURCE_OWNER=scanner-state";
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readDirectory: (path) => {
              if (mode !== "linux-proc") return missing.readDirectory(path);
              if (path === "/proc") return Effect.succeed(Object.keys(procInodesByPid));
              const match = /^\/proc\/(\d+)\/fd$/.exec(path);
              if (match && procInodesByPid[match[1]!]) return Effect.succeed(["3"]);
              return missing.readDirectory(path);
            },
            readLink: (path) => {
              if (mode !== "linux-proc") return missing.readLink(path);
              const match = /^\/proc\/(\d+)\/fd\/3$/.exec(path);
              const inode = match ? procInodesByPid[match[1]!] : undefined;
              return inode ? Effect.succeed(`socket:[${inode}]`) : missing.readLink(path);
            },
            readFileString: (path) => {
              if (mode === "linux-proc") {
                if (path === "/proc/net/tcp") return Effect.succeed(procTcp);
                if (path === "/proc/net/tcp6") return Effect.succeed(procTcp6);
                if (/^\/proc\/\d+\/comm$/.test(path)) return Effect.succeed("node\n");
              }
              if (path === "/proc/4242/environ") {
                return Effect.succeed(
                  reused
                    ? `PATH=/usr/bin\0${resourceOwnerEntry}\0`
                    : `${PortScanner.AGENT_THREAD_ENV}=${threadA}\0${resourceOwnerEntry}\0`,
                );
              }
              if (path === "/proc/4242/stat") return Effect.succeed("4242 (node) S 1 4242 4242 0");
              if (path === "/proc/4242/cmdline") return Effect.succeed("node\0dev-a.js\0");
              if (path === "/proc/4243/environ") {
                return Effect.succeed(
                  `${PortScanner.AGENT_THREAD_ENV}=${threadB}\0${resourceOwnerEntry}\0`,
                );
              }
              if (path === "/proc/4243/stat") return Effect.succeed("4243 (node) S 1 4243 4243 0");
              if (path === "/proc/4243/cmdline") return Effect.succeed("node\0dev-b.js\0");
              if (path === "/proc/4500/environ") return Effect.succeed("PATH=/usr/bin\0");
              if (path === "/proc/4500/stat") return Effect.succeed("4500 (nginx) S 1 4500 4500 0");
              if (path === "/proc/4500/cmdline") return Effect.succeed("nginx\0");
              if (path === "/proc/4300/environ") {
                return Effect.succeed(
                  `${PortScanner.AGENT_THREAD_ENV}=${cliThread}\0${resourceOwnerEntry}\0`,
                );
              }
              if (path === "/proc/4300/stat") {
                return Effect.succeed(`4300 (claude) S ${process.pid} 4300 4300 0`);
              }
              if (path === "/proc/4300/cmdline") return Effect.succeed("claude\0");
              if (path === "/proc/4400/environ") {
                return Effect.succeed(
                  `${PortScanner.AGENT_THREAD_ENV}=${terminalThread}\0${resourceOwnerEntry}\0`,
                );
              }
              if (path === "/proc/4400/stat") {
                return Effect.succeed("4400 (vite) S 4399 4400 4400 0");
              }
              if (path === "/proc/4400/cmdline") return Effect.succeed("vite\0");
              return missing.readFileString(path);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (mode === "linux-proc") {
                return processProbeFailure(input);
              }
              if (input.command === "netstat.exe") {
                return Effect.succeed(
                  processOutput(
                    input.args.includes("tcpv6")
                      ? "  TCP    [::1]:43130            [::]:0                 LISTENING       4243\r\n"
                      : "  TCP    127.0.0.1:43130        0.0.0.0:0              LISTENING       4242\r\n" +
                          "  TCP    0.0.0.0:43130          0.0.0.0:0              LISTENING       4500\r\n" +
                          "  TCP    127.0.0.1:43131        0.0.0.0:0              LISTENING       4300\r\n" +
                          "  TCP    127.0.0.1:43132        0.0.0.0:0              LISTENING       4400\r\n",
                  ),
                );
              }
              if (input.command.endsWith("powershell.exe")) {
                const rows: Record<string, string> = {
                  "4242": reused
                    ? "4242\t1\t0\t\tnode dev-a.js"
                    : `4242\t1\t1\t${threadA}\tnode dev-a.js`,
                  "4243": `4243\t1\t1\t${threadB}\tnode dev-b.js`,
                  "4500": "4500\t1\t0\t\tnginx",
                  "4300": `4300\t${process.pid}\t1\t${cliThread}\tclaude`,
                };
                const requested = (input.stdin ?? "").split(",");
                return Effect.succeed(
                  processOutput(
                    requested.flatMap((pid) => (rows[pid] ? [rows[pid]] : [])).join("\r\n"),
                  ),
                );
              }
              if (input.command === "lsof") {
                return Effect.succeed(
                  processOutput(
                    "p4242\ncnode\nn127.0.0.1:43130\n" +
                      "p4243\ncnode\nn[::1]:43130\n" +
                      "p4500\ncnginx\nn*:43130\n" +
                      "p4300\ncclaude\nn127.0.0.1:43131\n" +
                      "p4400\ncvite\nn127.0.0.1:43132\n",
                  ),
                );
              }
              return Effect.succeed(
                processOutput(
                  `  4242 1 4242 node dev-a.js ${reused ? "PATH=/usr/bin" : `${PortScanner.AGENT_THREAD_ENV}=${threadA}`} ${resourceOwnerEntry}\n` +
                    `  4243 1 4243 node dev-b.js ${PortScanner.AGENT_THREAD_ENV}=${threadB} ${resourceOwnerEntry}\n` +
                    `  4500 1 4500 nginx PATH=/usr/bin ${resourceOwnerEntry}\n` +
                    `  4300 ${process.pid} 4300 claude ${PortScanner.AGENT_THREAD_ENV}=${cliThread} ${resourceOwnerEntry}\n` +
                    `  4400 4399 4400 vite ${PortScanner.AGENT_THREAD_ENV}=${terminalThread} ${resourceOwnerEntry}\n`,
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      yield* scanner.registerTerminalProcesses({
        threadId: terminalThread,
        terminalId: "term-1",
        processIds: [4400],
      });

      // Both threads sharing port 43130 with an unowned listener are still detected.
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
      // Agent CLI and terminal-owned servers remain excluded.
      expect(yield* scanner.hasAgentServerForThreads(new Set([cliThread]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([terminalThread]))).toBe(false);

      // Even while retained, lifecycle checks re-read ownership so a reused PID cannot pin a session.
      yield* scanner.retain;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      reused = true;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

effectIt.effect("an lsof that survives SIGKILL does not hold agent server checks", () => {
  // macOS `U` state: the killed child never reports exit, so the spawner's release never ends.
  const spawner = ChildProcessSpawner.make(() =>
    Effect.acquireRelease(
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
      () => Effect.never,
    ),
  );
  const layer = layerScanner().pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const first = yield* scanner
      .hasAgentServerForThreads(new Set([ThreadId.make("idle-thread-a")]))
      .pipe(Effect.forkDetach);
    const second = yield* scanner
      .hasAgentServerForThreads(new Set([ThreadId.make("idle-thread-b")]))
      .pipe(Effect.forkDetach);
    yield* TestClock.adjust(Duration.minutes(1));

    expect(first.pollUnsafe(), "first check returned").toBeDefined();
    expect(second.pollUnsafe(), "queued check returned").toBeDefined();
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "coalesces concurrent hasAgentServerForThreads calls and prunes idle checks when no agent ran",
  () => {
    const idleThread = ThreadId.make("idle-thread");
    const launchedThread = ThreadId.make("launched-thread");
    let lsofRuns = 0;
    let hasLaunchedServer = false;
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                if (input.command === "lsof") {
                  lsofRuns += 1;
                  return processOutput(hasLaunchedServer ? "p5500\ncnode\nn127.0.0.1:43199\n" : "");
                }
                return processOutput(
                  hasLaunchedServer
                    ? `  5500 1 5500 node dev.js ${PortScanner.AGENT_THREAD_ENV}=${launchedThread} T3CODE_RESOURCE_OWNER=scanner-state\n`
                    : "",
                );
              }),
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;

      // Concurrent initial checks share one lsof scan.
      const [first, second] = yield* Effect.all(
        [
          scanner.hasAgentServerForThreads(new Set([idleThread])),
          scanner.hasAgentServerForThreads(new Set([launchedThread])),
        ],
        { concurrency: "unbounded" },
      );
      expect(first).toBe(false);
      expect(second).toBe(false);
      expect(lsofRuns).toBe(1);

      // Subsequent checks with no running or recently finished agents prune without spawning lsof.
      expect(yield* scanner.hasAgentServerForThreads(new Set([idleThread]))).toBe(false);
      expect(lsofRuns).toBe(1);

      // Starting and finishing an agent re-arms listener scanning.
      const releaseAgent = scanner.trackAgent();
      hasLaunchedServer = true;
      expect(yield* scanner.hasAgentServerForThreads(new Set([launchedThread]))).toBe(true);
      expect(lsofRuns).toBe(2);
      releaseAgent();
      expect(yield* scanner.hasAgentServerForThreads(new Set([launchedThread]))).toBe(true);
      expect(lsofRuns).toBe(3);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect(
  "unblocks single-flight waiters and future scans when an in-flight hasAgentServerForThreads fiber is interrupted",
  () => {
    const targetThread = ThreadId.make("interrupted-scan-thread");
    const firstScanStarted = Deferred.makeUnsafe<void>();
    const neverFinishFirstScan = Deferred.makeUnsafe<void>();
    let lsofRuns = 0;
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.gen(function* () {
                if (input.command === "lsof") {
                  lsofRuns += 1;
                  if (lsofRuns === 1) {
                    yield* Deferred.succeed(firstScanStarted, undefined);
                    yield* Deferred.await(neverFinishFirstScan);
                  }
                  return processOutput("p5501\ncnode\nn127.0.0.1:43200\n");
                }
                return processOutput(
                  `  5501 1 5501 node dev.js ${PortScanner.AGENT_THREAD_ENV}=${targetThread} T3CODE_RESOURCE_OWNER=scanner-state\n`,
                );
              }),
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const first = yield* scanner
        .hasAgentServerForThreads(new Set([targetThread]))
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstScanStarted);

      const waiter = yield* scanner
        .hasAgentServerForThreads(new Set([targetThread]))
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(first);
      expect(yield* Fiber.join(waiter)).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([targetThread]))).toBe(true);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect(
  "keeps agent rescan pending when an in-flight hasAgentServerForThreads fiber is interrupted during ps",
  () => {
    const targetThread = ThreadId.make("interrupted-ps-scan-thread");
    const firstPsStarted = Deferred.makeUnsafe<void>();
    const neverFinishFirstPs = Deferred.makeUnsafe<void>();
    let psRuns = 0;
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.gen(function* () {
                if (input.command === "lsof") {
                  return processOutput("p5501\ncnode\nn127.0.0.1:43200\n");
                }
                psRuns += 1;
                if (psRuns === 1) {
                  yield* Deferred.succeed(firstPsStarted, undefined);
                  yield* Deferred.await(neverFinishFirstPs);
                }
                return processOutput(
                  `  5501 1 5501 node dev.js ${PortScanner.AGENT_THREAD_ENV}=${targetThread} T3CODE_RESOURCE_OWNER=scanner-state\n`,
                );
              }),
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const first = yield* scanner
        .hasAgentServerForThreads(new Set([targetThread]))
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstPsStarted);

      const waiter = yield* scanner
        .hasAgentServerForThreads(new Set([targetThread]))
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(first);
      expect(yield* Fiber.join(waiter)).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([targetThread]))).toBe(true);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect(
  "backs off idle agent recovery scans up to 15m, discovers delayed listeners, and resets on activity or failure",
  () => {
    const delayedThread = ThreadId.make("delayed-agent-thread");
    const delayedPort = 43_205;
    let lsofStdout = "";
    let lsofFails = false;
    let lsofRuns = 0;
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "lsof") {
                lsofRuns += 1;
                return lsofFails
                  ? Effect.fail(
                      new ProcessRunner.ProcessTimeoutError({
                        command: input.command,
                        argumentCount: input.args.length,
                        cwd: input.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed(processOutput(lsofStdout));
              }
              return Effect.succeed(
                processOutput(
                  lsofStdout.length > 0
                    ? `  5600 1 5600 node dev.js ${PortScanner.AGENT_THREAD_ENV}=${delayedThread} T3CODE_RESOURCE_OWNER=scanner-state\n`
                    : "",
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;

      // Initial startup scan runs once, then backs off: 1m -> 2m -> 4m -> 8m -> 15m cap.
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(1);

      for (const [index, minutes] of [1, 2, 4, 8, 15].entries()) {
        yield* TestClock.adjust(Duration.seconds(minutes * 60 - 1));
        expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
        expect(lsofRuns).toBe(index + 1);

        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
        expect(lsofRuns).toBe(index + 2);
      }

      // Stays capped at 15m and discovers a delayed-binding agent listener once the window expires.
      lsofStdout = `p5600\ncnode\nn127.0.0.1:${delayedPort}\n`;
      yield* TestClock.adjust(Duration.seconds(15 * 60 - 1));
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(6);

      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toMatchObject([
        { port: delayedPort, pid: 5600, agent: { threadId: delayedThread } },
      ]);
      expect(lsofRuns).toBe(7);

      // Once the listener disappears, scanning goes idle again and resets on trackAgent, refreshAgents: true, or probe failure.
      lsofStdout = "";
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(8);

      const releaseAgent = scanner.trackAgent();
      releaseAgent();
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(9);

      expect(yield* scanner.scan([], { refreshAgents: true })).toEqual([]);
      expect(lsofRuns).toBe(10);

      yield* TestClock.adjust(Duration.seconds(59));
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(10);

      lsofFails = true;
      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(11);

      lsofFails = false;
      expect(yield* scanner.scan([], { refreshAgents: "backoff" })).toEqual([]);
      expect(lsofRuns).toBe(12);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect(
  "skips lsof during agent recovery backoff despite active terminals and excludes terminal pids from ps when backoff expires",
  () => {
    const terminalThread = ThreadId.make("active-terminal-thread");
    const delayedAgentThread = ThreadId.make("delayed-agent-thread");
    const terminalPid = 4100;
    const terminalPort = 43_204;
    const agentPid = 5700;
    const agentPort = 43_206;
    let lsofStdout = `p${terminalPid}\ncnode\nn127.0.0.1:${terminalPort}\n`;
    let lsofRuns = 0;
    const psQueriedPids: Array<ReadonlyArray<number>> = [];
    const layer = layerScanner().pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                if (input.command === "lsof") {
                  lsofRuns += 1;
                  return processOutput(lsofStdout);
                }
                const pids = (input.args.at(-1) ?? "")
                  .split(",")
                  .map(Number)
                  .filter((pid) => Number.isInteger(pid) && pid > 0);
                psQueriedPids.push(pids);
                return processOutput(
                  pids.includes(agentPid)
                    ? `  ${agentPid} 1 ${agentPid} node dev.js ${PortScanner.AGENT_THREAD_ENV}=${delayedAgentThread} T3CODE_RESOURCE_OWNER=scanner-state\n`
                    : "",
                );
              }),
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      yield* scanner.registerTerminalProcesses({
        threadId: terminalThread,
        terminalId: "term-1",
        processIds: [terminalPid],
      });
      yield* scanner.registerTerminalProcesses({
        threadId: terminalThread,
        terminalId: "term-empty",
        processIds: [],
        keepOnSettle: true,
      });

      expect(yield* scanner.terminalRegistrations).toEqual([
        { threadId: terminalThread, keepOnSettle: false, hasProcesses: true },
        { threadId: terminalThread, keepOnSettle: true, hasProcesses: false },
      ]);

      // Startup scan runs once for initial agent discovery without querying ps for the terminal PID.
      yield* scanner.scan([], { refreshAgents: "backoff", includeTerminals: false });
      expect(lsofRuns).toBe(1);
      expect(psQueriedPids).toEqual([]);

      // Inside the 1m backoff window, includeTerminals: false skips lsof despite active terminals.
      yield* TestClock.adjust(Duration.seconds(59));
      expect(
        yield* scanner.scan([], { refreshAgents: "backoff", includeTerminals: false }),
      ).toEqual([]);
      expect(lsofRuns).toBe(1);

      // Once backoff expires, delayed agent listeners are discovered without passing terminal PIDs to ps.
      lsofStdout =
        `p${terminalPid}\ncnode\nn127.0.0.1:${terminalPort}\n` +
        `p${agentPid}\ncnode\nn127.0.0.1:${agentPort}\n`;
      yield* TestClock.adjust(Duration.seconds(1));
      const discovered = yield* scanner.scan([], {
        refreshAgents: "backoff",
        includeTerminals: false,
      });
      expect(discovered).toContainEqual(
        expect.objectContaining({
          port: agentPort,
          pid: agentPid,
          agent: { threadId: delayedAgentThread },
        }),
      );
      expect(lsofRuns).toBe(2);
      expect(psQueriedPids.length).toBeGreaterThan(0);
      expect(psQueriedPids.every((pids) => !pids.includes(terminalPid))).toBe(true);
      expect(psQueriedPids.some((pids) => pids.includes(agentPid))).toBe(true);
    }).pipe(Effect.provide(layer));
  },
);
