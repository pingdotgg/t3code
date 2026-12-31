import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";

const LOOKUP_TIMEOUT = Duration.seconds(3);
const MAX_OUTPUT_BYTES = 64 * 1024;

/** The outermost app bundle in a macOS executable path: `/Applications/Helium.app/…` is "Helium". */
const appNameOfPath = (path: string): string | undefined => /\/([^/]+)\.app\//.exec(path)?.[1];

// Linux names a process after its binary, which for these is not the product's name.
const LINUX_BINARY_NAMES: Readonly<Record<string, string>> = {
  chrome: "Google Chrome",
  "google-chrome": "Google Chrome",
  msedge: "Microsoft Edge",
  "chromium-browser": "Chromium",
  "firefox-bin": "Firefox",
  "vivaldi-bin": "Vivaldi",
};

/** A Linux process name as the product it most likely is: `helium` is "Helium". */
const appNameOfLinuxProcess = (processName: string): string | undefined => {
  const name = processName.trim();
  if (name === "") return undefined;
  const known = LINUX_BINARY_NAMES[name];
  if (known !== undefined) return known;
  return name.charAt(0).toUpperCase() + name.slice(1);
};

/** The process names in `ss -p` output: `users:(("helium",pid=4242,fd=55))`. */
const processNamesInSs = (output: string): ReadonlyArray<string> =>
  [...output.matchAll(/users:\(\("([^"]+)",pid=(\d+)/g)].flatMap((match) =>
    Number(match[2]) === process.pid ? [] : [match[1]!],
  );

const single = (names: Iterable<string>) => {
  const distinct = new Set(names);
  return distinct.size === 1 ? [...distinct][0] : undefined;
};

/** Names the app on this machine behind a browser's socket. */
export class LocalBrowserApp extends Context.Service<
  LocalBrowserApp,
  {
    /**
     * The name of the app on this machine whose TCP socket starts at the loopback `peerPort`.
     *
     * A browser extension cannot name a fork that presents itself as Chrome (Helium, Arc), but the
     * process holding the socket can: macOS by its app bundle, Windows by its executable's
     * description, Linux by its process name. Anything unclear leaves the browser's own guess.
     */
    readonly owningLoopbackPeer: (peerPort: number) => Effect.Effect<string | undefined>;
  }
>()("t3/preview/LocalBrowserApp") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: LOOKUP_TIMEOUT, maxOutputBytes: MAX_OUTPUT_BYTES });

  const owningLoopbackPeer: LocalBrowserApp["Service"]["owningLoopbackPeer"] = Effect.fn(
    "LocalBrowserApp.owningLoopbackPeer",
  )(
    function* (peerPort: number) {
      const platform = yield* HostProcess.Platform;

      if (platform === "darwin") {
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
        return single(paths.stdout.split("\n").flatMap((path) => appNameOfPath(path.trim()) ?? []));
      }

      if (platform === "linux") {
        const sockets = yield* run("ss", [
          "-Htnp",
          "state",
          "established",
          `( sport = :${peerPort} )`,
        ]);
        return single(
          processNamesInSs(sockets.stdout).flatMap((name) => appNameOfLinuxProcess(name) ?? []),
        );
      }

      if (platform === "win32") {
        const pipeline = [
          `Get-NetTCPConnection -State Established -LocalPort ${peerPort} -ErrorAction SilentlyContinue`,
          `Where-Object { $_.OwningProcess -ne ${process.pid} }`,
          "ForEach-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).Path }",
          "Where-Object { $_ }",
          "ForEach-Object { (Get-Item -LiteralPath $_).VersionInfo.FileDescription }",
        ].join(" | ");
        const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${pipeline}`;
        const described = yield* run(windowsPowerShellPath(yield* HostProcess.Environment), [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          script,
        ]);
        return single(described.stdout.split(/\r?\n/).flatMap((line) => line.trim() || []));
      }

      return undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  return LocalBrowserApp.of({ owningLoopbackPeer });
});

export const layer = Layer.effect(LocalBrowserApp, make);
