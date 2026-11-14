import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as NetService from "@t2code/shared/Net";
import * as Effect from "effect/Effect";
import * as CliError from "effect/cli/CliError";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import * as AutomaticPort from "./automaticPort.ts";

const WSL_KERNEL = "6.6.87.2-microsoft-standard-WSL2\n";
const NETSTAT_PATH = "/windows/c/Windows/System32/netstat.exe";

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

const listening = (ports: ReadonlyArray<number>) =>
  ports.map((port) => `  TCP    127.0.0.1:${port}    0.0.0.0:0    ABHÖREN    4242`).join("\r\n");

interface Scenario {
  readonly kernelRelease?: string;
  readonly windowsPorts?: ReadonlyArray<number>;
  readonly host?: string;
}

const select = (scenario: Scenario) => {
  const commands: string[] = [];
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
    return { port, commands };
  }).pipe(Effect.provide(layer));
};

describe("automatic port selection", () => {
  it.effect("moves off the default port only when Windows already listens on it", () =>
    Effect.gen(function* () {
      const free = yield* select({ kernelRelease: WSL_KERNEL, windowsPorts: [8080] });
      expect(free.port).toBe(3772);
      expect(free.commands).toEqual(["wslpath", NETSTAT_PATH, NETSTAT_PATH]);

      const owned = yield* select({ kernelRelease: WSL_KERNEL, windowsPorts: [3772] });
      expect(owned.port).toBe(50_001);
    }),
  );

  it.effect("retries a fallback port that Windows already listens on", () =>
    Effect.gen(function* () {
      const result = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPorts: [3772],
        windowsPortsV6: [50_001],
        reservedPorts: [50_001, 50_002],
      });
      expect(result.port).toBe(50_002);
    }),
  );

  it.effect("uses the wildcard bind when Windows listener discovery succeeds", () =>
    Effect.gen(function* () {
      const result = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPortsV6: [50_001],
        reservedPorts: [50_001, 50_002],
        host: "0.0.0.0",
        preferredOccupiedOnLan: true,
      });
      expect(result.port).toBe(50_002);
    }),
  );

  it.effect("fails with an actionable error when every fallback belongs to Windows", () =>
    Effect.gen(function* () {
      const ports = Array.from({ length: 8 }, (_, index) => 50_001 + index);
      const error = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPorts: [3772],
        windowsPortsV6: ports,
        reservedPorts: ports,
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(CliError.UserError);
      expect(error.cause).toContain("--port");
    }),
  );

  it.effect("keeps the local choice when the Windows snapshot is unavailable", () =>
    Effect.gen(function* () {
      const partial = yield* select({
        kernelRelease: WSL_KERNEL,
        windowsPorts: [3772],
        tcpv6ExitCode: 1,
      });
      expect(partial.port).toBe(3772);

      const noInterop = yield* select({ kernelRelease: WSL_KERNEL, wslpathMissing: true });
      expect(noInterop.port).toBe(3772);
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
        expect(result.port).toBe(3772);
        expect(result.commands).toEqual([]);
      }
    }),
  );
});
