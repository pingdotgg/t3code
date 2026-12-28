import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import * as AutomaticPort from "./automaticPort.ts";

const WSL_KERNEL = "6.6.87.2-microsoft-standard-WSL2\n";
const NETSTAT_PATH = "/windows/c/Windows/System32/netstat.exe";
const TASKLIST_PATH = "/windows/c/Windows/System32/tasklist.exe";

const output = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: null,
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface WindowsListenerEntry {
  readonly port: number;
  readonly pid?: number;
}

const listening = (entries: ReadonlyArray<number | WindowsListenerEntry>) =>
  entries
    .map((entry) => {
      const { port, pid } = typeof entry === "number" ? { port: entry, pid: 4242 } : entry;
      return `  TCP    127.0.0.1:${port}    0.0.0.0:0    ABHÖREN    ${pid ?? 4242}`;
    })
    .join("\r\n");

const wslRelayTasklist = (pids: ReadonlyArray<number>) =>
  pids.length === 0
    ? "INFO: No tasks are running which match the specified criteria.\r\n"
    : pids.map((pid) => `"wslrelay.exe","${pid}","Console","2","11,000 K"`).join("\r\n");

interface Scenario {
  readonly kernelRelease?: string;
  readonly windowsPorts?: ReadonlyArray<number | WindowsListenerEntry>;
  readonly wslRelayPids?: ReadonlyArray<number>;
  readonly host?: string;
}

const select = (scenario: Scenario) => {
  const commands: string[] = [];
  const tasklistArgs: Array<ReadonlyArray<string>> = [];
  const net: NetService.NetServiceShape = {
    canListenOnHost: () => Effect.succeed(true),
    probeListenOnHost: () => Effect.succeed(true),
    hasListenerOnHost: () => Effect.succeed(false),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    reserveLoopbackPort: () => Effect.succeed(50_001),
    findAvailablePort: (preferred) => Effect.succeed(preferred === 0 ? 50_001 : preferred),
  };
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
    commands.push(input.command);
    if (input.command === "wslpath") return Effect.succeed(output(`${NETSTAT_PATH}\n`));
    if (input.command === TASKLIST_PATH) {
      tasklistArgs.push(input.args);
      return Effect.succeed(output(wslRelayTasklist(scenario.wslRelayPids ?? [])));
    }
    if (input.args.includes("tcpv6")) return Effect.succeed(output(""));
    return Effect.succeed(output(listening(scenario.windowsPorts ?? [])));
  };
  const layer = Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(NetService.NetService, net),
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    FileSystem.layerNoop({
      readFileString: (path) =>
        path === "/proc/sys/kernel/osrelease" && scenario.kernelRelease !== undefined
          ? Effect.succeed(scenario.kernelRelease)
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFileString",
              }),
            ),
    }),
  );
  return Effect.gen(function* () {
    const selectAutomaticPort = yield* AutomaticPort.make;
    const port = yield* selectAutomaticPort(3773, scenario.host);
    return { port, commands, tasklistArgs };
  }).pipe(Effect.provide(layer));
};

describe("automatic port selection", () => {
  it.effect("moves off the default port only when Windows already listens on it", () =>
    Effect.gen(function* () {
      const free = yield* select({ kernelRelease: WSL_KERNEL, windowsPorts: [8080] });
      expect(free.port).toBe(3773);
      expect(free.commands).toEqual(["wslpath", NETSTAT_PATH, NETSTAT_PATH]);

      const owned = yield* select({ kernelRelease: WSL_KERNEL, windowsPorts: [3773] });
      expect(owned.port).toBe(50_001);
    }),
  );

  it.effect("ignores stale wslrelay.exe listeners but still avoids other Windows listeners", () =>
    Effect.gen(function* () {
      const staleRelay = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPorts: [{ port: 3773, pid: 11_608 }],
        wslRelayPids: [11_608],
      });
      expect(staleRelay.port).toBe(3773);
      expect(staleRelay.commands).toEqual(["wslpath", NETSTAT_PATH, NETSTAT_PATH, TASKLIST_PATH]);
      expect(staleRelay.tasklistArgs).toEqual([
        ["/fi", "IMAGENAME eq wslrelay.exe", "/fo", "csv", "/nh"],
      ]);

      const relayAndWindows = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPorts: [
          { port: 3773, pid: 11_608 },
          { port: 3773, pid: 4242 },
        ],
        wslRelayPids: [11_608],
      });
      expect(relayAndWindows.port).toBe(50_001);
    }),
  );

  it.effect("never queries Windows outside WSL or for a specific bind address", () =>
    Effect.gen(function* () {
      for (const scenario of [
        { kernelRelease: "6.8.0-45-generic\n" },
        // macOS and Windows have no kernel release file.
        {},
        { kernelRelease: WSL_KERNEL, windowsPorts: [3773], host: "100.64.0.7" },
      ] satisfies ReadonlyArray<Scenario>) {
        const result = yield* select(scenario);
        expect(result.port).toBe(3773);
        expect(result.commands).toEqual([]);
      }
    }),
  );
});
