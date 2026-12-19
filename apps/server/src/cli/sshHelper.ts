// oxlint-disable effecttsgo/node-builtin-import -- port probes are Promise helpers over raw node:net sockets and a node:http request
// oxlint-disable effecttsgo/global-timers -- wait-ready polls in a plain async loop that sleeps between probes
// oxlint-disable effecttsgo/global-date-in-effect -- the wait-ready deadline is tracked inside a plain async loop wrapped in Effect.promise
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import * as HostProcess from "@t3tools/shared/HostProcess";

import packageJson from "../../package.json" with { type: "json" };
import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { serviceLauncherIsServing, stateDirOwned } from "../serviceLauncher.ts";

const canBind = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });

// macOS permits this bind over a wildcard listener, so also check loopback connectivity.
const answersOnLoopback = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const pickPort = Command.make("pick-port", {
  portFile: Argument.String("port-file"),
  defaultPort: Argument.Int("default-port"),
  scanWindow: Argument.Int("scan-window"),
}).pipe(
  Command.withHandler(({ portFile, defaultPort, scanWindow }) =>
    Effect.promise(async () => {
      const raw = NodeFS.existsSync(portFile) ? NodeFS.readFileSync(portFile, "utf8").trim() : "";
      const preferred = Number.parseInt(raw, 10);
      const start = Number.isInteger(preferred) ? preferred : defaultPort;
      for (let port = start; port < start + scanWindow; port += 1) {
        if ((await canBind(port)) && !(await answersOnLoopback(port))) {
          process.stdout.write(String(port));
          return;
        }
      }
      process.exitCode = 1;
    }),
  ),
);

export const probe = (port: number, probeTimeoutMs: number, host = "127.0.0.1") =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
    const request = NodeHttp.get(
      { hostname: host, port, path: "/", timeout: probeTimeoutMs },
      (response) => {
        response.resume();
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" ? "refused" : "not-ready"),
    );
  });

const waitReady = Command.make("wait-ready", {
  port: Argument.Int("port"),
  timeoutMs: Argument.Int("timeout-ms"),
  probeTimeoutMs: Argument.Int("probe-timeout-ms"),
  host: Argument.Literals("host", ["127.0.0.1", "::1"]).pipe(Argument.withDefault("127.0.0.1")),
}).pipe(
  Command.withHandler(({ port, timeoutMs, probeTimeoutMs, host }) =>
    Effect.promise(async () => {
      const deadline = Date.now() + timeoutMs;
      let refusedOnly = true;
      while (Date.now() < deadline) {
        const result = await probe(port, probeTimeoutMs, host);
        if (result === "ready") return;
        refusedOnly &&= result === "refused";
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The launcher reads 2 as "nothing listens on this port".
      process.exitCode = refusedOnly ? 2 : 1;
    }),
  ),
);

/** Prints `<pid> <port> <loopback host>` for a live default-home server, or exits 1. */
const runtimePort = Command.make("runtime-port", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.flatMap(HostProcess.Hostname, (localHostname) =>
      Effect.sync(() => {
        try {
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- mirrors the shell snippet's loose parse.
          const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
            pid?: unknown;
            port?: unknown;
            origin?: unknown;
            hostname?: unknown;
          };
          // Another machine's PID and loopback port mean nothing here.
          if (
            typeof runtime.hostname === "string" &&
            runtime.hostname &&
            runtime.hostname !== localHostname
          ) {
            process.exitCode = 1;
            return;
          }
          const pid = Number(runtime.pid);
          const port = Number(runtime.port);
          if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
            process.exitCode = 1;
            return;
          }
          const origin = new URL(String(runtime.origin ?? ""));
          const host =
            origin.hostname === "[::1]"
              ? "::1"
              : ["127.0.0.1", "localhost"].includes(origin.hostname)
                ? "127.0.0.1"
                : "";
          if (origin.protocol !== "http:" || !host) {
            process.exitCode = 1;
            return;
          }
          process.kill(pid, 0);
          process.stdout.write(`${pid} ${port} ${host}`);
        } catch {
          process.exitCode = 1;
        }
      }),
    ),
  ),
);

const decodeRunningServer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, serverVersion: Schema.String })),
);

/** True when the runtime file names `pid` and a server version at or above `ownVersion`. */
export const keepsRunningServer = (runtimeJson: string, pid: number, ownVersion: string) =>
  Option.match(decodeRunningServer(runtimeJson), {
    onNone: () => false,
    onSome: (runtime) =>
      runtime.pid === pid &&
      isExactServiceVersion(runtime.serverVersion) &&
      compareExactServiceVersions(runtime.serverVersion, ownVersion) >= 0,
  });

/** Exits 0 when the managed server `pid` runs this version or a newer one, else 1. */
const keepServer = Command.make("keep-server", {
  runtimeFile: Argument.String("runtime-file"),
  pid: Argument.Int("pid"),
}).pipe(
  Command.withHandler(({ runtimeFile, pid }) =>
    Effect.sync(() => {
      const runtimeJson = NodeFS.existsSync(runtimeFile)
        ? NodeFS.readFileSync(runtimeFile, "utf8")
        : "";
      if (!keepsRunningServer(runtimeJson, pid, packageJson.version)) process.exitCode = 1;
    }),
  ),
);

const updateRemaining = Command.make("update-remaining", {
  markerFile: Argument.String("marker-file"),
}).pipe(
  Command.withHandler(({ markerFile }) =>
    DesktopUpdateMarker.DesktopUpdateMarker.use((marker) => marker.remainingWait(markerFile)).pipe(
      Effect.flatMap((remaining) =>
        Effect.sync(() => {
          process.stdout.write(Option.match(remaining, { onNone: () => "", onSome: String }));
        }),
      ),
    ),
  ),
  Command.provide(DesktopUpdateMarker.layer),
);

const decodeRecordedHostname = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ hostname: Schema.String })),
);

/** Prints the other machine whose server wrote this runtime record, or nothing. */
const ownerHost = Command.make("owner-host", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.gen(function* () {
      const runtimeJson = NodeFS.existsSync(runtimeFile)
        ? NodeFS.readFileSync(runtimeFile, "utf8")
        : "";
      const localHostname = yield* HostProcess.Hostname;
      const recorded = decodeRecordedHostname(runtimeJson);
      if (
        Option.isSome(recorded) &&
        recorded.value.hostname &&
        recorded.value.hostname !== localHostname
      ) {
        process.stdout.write(recorded.value.hostname);
      }
    }),
  ),
);

/** Exits 0 while a server holds this home or a boot service is about to start one. */
const homeOwned = Command.make("home-owned", {
  baseDir: Argument.String("base-dir"),
}).pipe(
  Command.withHandler(({ baseDir }) =>
    Effect.promise(async () => {
      if (!((await serviceLauncherIsServing(baseDir)) || (await stateDirOwned(baseDir)))) {
        process.exitCode = 1;
      }
    }),
  ),
);

export const sshHelperCommand = Command.make("__ssh-helper").pipe(
  Command.unlisted,
  Command.withSubcommands([
    pickPort,
    waitReady,
    runtimePort,
    updateRemaining,
    homeOwned,
    keepServer,
    ownerHost,
  ]),
);
