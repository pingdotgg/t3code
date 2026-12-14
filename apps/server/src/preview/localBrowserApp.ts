import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as ProcessRunner from "../processRunner.ts";

const LOOKUP_TIMEOUT = Duration.seconds(2);

/** The outermost app bundle in a macOS executable path: `/Applications/Helium.app/…` is "Helium". */
const appNameOfPath = (path: string): string | undefined => /\/([^/]+)\.app\//.exec(path)?.[1];

/**
 * The name of the app on this machine whose TCP socket ends at the loopback `peerPort`.
 *
 * A browser extension cannot name a fork that presents itself as Chrome (Helium, Arc), but the
 * process holding the socket can. macOS only: elsewhere an app has no bundle to read a name from,
 * and the browser's own guess stands.
 */
export const appOwningLoopbackPeer = Effect.fn("localBrowserApp.appOwningLoopbackPeer")(
  function* (peerPort: number) {
    if ((yield* HostProcess.Platform) !== "darwin") return undefined;
    const runner = yield* ProcessRunner.ProcessRunner;
    const run = (command: string, args: ReadonlyArray<string>) =>
      runner.run({ command, args, timeout: LOOKUP_TIMEOUT, maxOutputBytes: 64 * 1024 });
    // Both ends of the connection match: the browser's process and this server (or the dev proxy).
    const owners = yield* run("lsof", [
      "-nP",
      "-w",
      `-iTCP:${peerPort}`,
      "-sTCP:ESTABLISHED",
      "-Fp",
    ]);
    const pids = [
      ...new Set(
        owners.stdout
          .split("\n")
          .filter((line) => line.startsWith("p"))
          .map((line) => line.slice(1))
          .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid),
      ),
    ];
    if (pids.length === 0) return undefined;
    const paths = yield* run("ps", ["-o", "comm=", "-p", pids.join(",")]);
    const names = new Set(
      paths.stdout.split("\n").flatMap((path) => appNameOfPath(path.trim()) ?? []),
    );
    return names.size === 1 ? [...names][0] : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);
