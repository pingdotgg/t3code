import { listensOnLoopback } from "@t3tools/shared/hostClassification";
import * as NetService from "@t3tools/shared/Net";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as CliError from "effect/cli/CliError";

import { queryWindowsTcpListeners } from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";

const KERNEL_RELEASE_PATH = "/proc/sys/kernel/osrelease";
const WINDOWS_NETSTAT_PATH = String.raw`C:\Windows\System32\netstat.exe`;
const WSL_RELAY_IMAGE_NAME = "wslrelay.exe";
const FALLBACK_ATTEMPTS = 8;

const siblingTasklistPath = (netstatPath: string): string => {
  const slash = netstatPath.lastIndexOf("/");
  return slash >= 0 ? `${netstatPath.slice(0, slash + 1)}tasklist.exe` : "tasklist.exe";
};

const parseWslRelayPids = (raw: string): ReadonlySet<number> => {
  const pids = new Set<number>();
  for (const line of raw.split(/\r?\n/g)) {
    const match = /^"wslrelay\.exe","(\d+)"/i.exec(line.trim());
    if (match === null) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
};

/**
 * Picks the startup port when none was configured. Under WSL's default NAT networking, Windows
 * reaches the server through localhost forwarding, which fails for a port a Windows process
 * already listens on even though WSL can bind it.
 */
export const make = Effect.gen(function* () {
  const net = yield* NetService.NetService;
  const fs = yield* FileSystem.FileSystem;
  const processRunner = yield* ProcessRunner.ProcessRunner;

  // Services started by systemd lack WSL_DISTRO_NAME and WSL_INTEROP; the kernel release does not.
  // Hosts without this file (macOS, Windows) are not WSL.
  const isWsl = fs.readFileString(KERNEL_RELEASE_PATH).pipe(
    Effect.map((release) => release.toLowerCase().includes("microsoft")),
    Effect.orElseSucceed(() => false),
  );

  const readWslRelayPids = Effect.fn("automaticPort.readWslRelayPids")(
    function* (tasklistPath: string) {
      const result = yield* processRunner.run({
        command: tasklistPath,
        args: ["/fi", `IMAGENAME eq ${WSL_RELAY_IMAGE_NAME}`, "/fo", "csv", "/nh"],
        timeout: Duration.seconds(5),
      });
      if (result.code !== null && result.code !== 0) {
        return new Set<number>();
      }
      return parseWslRelayPids(result.stdout);
    },
    Effect.orElseSucceed((): ReadonlySet<number> => new Set()),
  );

  const readWindowsHostListeners = Effect.gen(function* () {
    // The automount root is configurable, so `/mnt/c` is not guaranteed.
    const netstat = yield* processRunner.run({
      command: "wslpath",
      args: ["-u", WINDOWS_NETSTAT_PATH],
      timeout: Duration.seconds(5),
    });
    const netstatPath = netstat.stdout.trim();
    if ((netstat.code !== null && netstat.code !== 0) || netstatPath.length === 0) {
      return null;
    }
    const listeners = yield* queryWindowsTcpListeners(processRunner, netstatPath);
    if (listeners === null) return null;
    return {
      listeners,
      tasklistPath: siblingTasklistPath(netstatPath),
    };
  }).pipe(Effect.orElseSucceed(() => null));

  return Effect.fn("automaticPort.select")(function* (preferred: number, host: string | undefined) {
    // Windows localhost forwarding reaches only WSL listeners on loopback or a wildcard address.
    if (!listensOnLoopback(host) || !(yield* isWsl)) {
      return yield* net.findAvailablePort(preferred, host);
    }
    const windows = yield* readWindowsHostListeners;
    if (windows === null) {
      yield* Effect.logWarning(
        "Could not list Windows TCP listeners from WSL; Windows may be unable to reach the selected port. Pass --port to choose one.",
      );
      return yield* net.findAvailablePort(preferred, host);
    }
    // WSL restarts can overlap wslrelay.exe tearing down the previous forwarding socket; Linux's
    // own bind check still rejects ports held by another live WSL process.
    let wslRelayPids: ReadonlySet<number> | undefined;
    // Untraced: per-candidate check inside the enclosing automaticPort.select span.
    const isOwnedByWindows = Effect.fnUntraced(function* (port: number) {
      const matching = windows.listeners.filter((listener) => listener.port === port);
      if (matching.length === 0) return false;
      if (matching.some((listener) => listener.pid === null)) return true;
      let relayPids = wslRelayPids;
      if (relayPids === undefined) {
        relayPids = yield* readWslRelayPids(windows.tasklistPath);
        wslRelayPids = relayPids;
      }
      return matching.some((listener) => listener.pid === null || !relayPids.has(listener.pid));
    });
    // Linux and Windows ephemeral ranges overlap, so fallback ports can collide too.
    for (let attempt = 0; attempt < FALLBACK_ATTEMPTS; attempt += 1) {
      const candidate = attempt === 0 && !(yield* isOwnedByWindows(preferred)) ? preferred : 0;
      const port = yield* net.findAvailablePort(candidate, host);
      if (!(yield* isOwnedByWindows(port))) return port;
    }
    return yield* new CliError.UserError({
      cause:
        "Windows is already using every port T3 Code tried. Pass --port or set T3CODE_PORT to a port Windows is not using.",
    });
  });
});
