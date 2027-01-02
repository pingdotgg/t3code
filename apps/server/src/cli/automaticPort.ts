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
const FALLBACK_ATTEMPTS = 8;

const parseWslRelayPids = (tasklistCsv: string): ReadonlySet<number> =>
  new Set(Array.from(tasklistCsv.matchAll(/^"wslrelay\.exe","(\d+)"/gim), (row) => Number(row[1])));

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

  // An unreadable process list names no relay, so the port still counts as taken by Windows.
  const readWslRelayPids = Effect.fn("automaticPort.readWslRelayPids")(
    function* (tasklistPath: string) {
      const tasklist = yield* processRunner.run({
        command: tasklistPath,
        args: ["/fi", "IMAGENAME eq wslrelay.exe", "/fo", "csv", "/nh"],
        timeout: Duration.seconds(5),
      });
      return parseWslRelayPids(tasklist.stdout);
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
    return { listeners, tasklistPath: netstatPath.replace(/netstat\.exe$/i, "tasklist.exe") };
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
    const windowsPorts = new Set(windows.listeners.map((listener) => listener.port));
    if (windowsPorts.has(preferred)) {
      // wslrelay.exe keeps forwarding a port for about a second after its WSL server exits, so a
      // restarting server finds its own port listed. Linux's bind check still rejects a port that
      // another live WSL process holds.
      const relayPids = yield* readWslRelayPids(windows.tasklistPath);
      const onlyRelayListens = windows.listeners.every(
        ({ port, pid }) => port !== preferred || (pid !== null && relayPids.has(pid)),
      );
      if (onlyRelayListens) windowsPorts.delete(preferred);
    }
    // Linux and Windows ephemeral ranges overlap, so fallback ports can collide too.
    for (let attempt = 0; attempt < FALLBACK_ATTEMPTS; attempt += 1) {
      const candidate = attempt === 0 && !windowsPorts.has(preferred) ? preferred : 0;
      const port = yield* net.findAvailablePort(candidate, host);
      if (!windowsPorts.has(port)) return port;
    }
    return yield* new CliError.UserError({
      cause:
        "Windows is already using every port T3 Code tried. Pass --port or set T3CODE_PORT to a port Windows is not using.",
    });
  });
});
