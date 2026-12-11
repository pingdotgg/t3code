// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDateInEffect:off
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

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

<<<<<<< HEAD
const probe = (port: number, probeTimeoutMs: number, path: string) =>
  new Promise<
    { readonly kind: "ok"; readonly body: string } | { readonly kind: "refused" | "not-ready" }
  >((resolve) => {
||||||| 163c174803
const probe = (port: number, probeTimeoutMs: number) =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
=======
export const probe = (port: number, probeTimeoutMs: number) =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
>>>>>>> 48308f146c
    const request = NodeHttp.get(
      { hostname: "127.0.0.1", port, path, timeout: probeTimeoutMs },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? { kind: "ok", body } : { kind: "not-ready" });
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve({ kind: "not-ready" });
    });
    request.once("error", (error: NodeJS.ErrnoException) =>
      resolve({ kind: error.code === "ECONNREFUSED" ? "refused" : "not-ready" }),
    );
  });

const readEnvironmentId = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

const answeringEnvironmentId = (body: string) => {
  try {
    const id: unknown = JSON.parse(body)?.environmentId;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
};

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Exits 0 once the port answers (as the environment named in `environment-id-file`, when given),
 * 1 on timeout, 2 when only refused, 3 when another environment answers, 4 when `pid` exited.
 */
const waitReady = Command.make("wait-ready", {
  port: Argument.Int("port"),
  timeoutMs: Argument.Int("timeout-ms"),
  probeTimeoutMs: Argument.Int("probe-timeout-ms"),
  environmentIdFile: Argument.String("environment-id-file").pipe(Argument.optional),
  pid: Argument.Int("pid").pipe(Argument.optional),
}).pipe(
  Command.withHandler(({ port, timeoutMs, probeTimeoutMs, environmentIdFile, pid }) =>
    Effect.promise(async () => {
      const idFile = Option.getOrUndefined(environmentIdFile);
      const path = idFile === undefined ? "/" : "/.well-known/t3/environment";
      const deadline = Date.now() + timeoutMs;
      let refusedOnly = true;
      while (Date.now() < deadline) {
        const result = await probe(port, probeTimeoutMs, path);
        if (result.kind === "ok") {
          if (idFile === undefined) return;
          // A missing or empty file cannot confirm the answer is ours, so keep polling.
          const expected = readEnvironmentId(idFile);
          if (expected !== "") {
            if (answeringEnvironmentId(result.body) === expected) return;
            process.exitCode = 3;
            return;
          }
        }
        refusedOnly &&= result.kind === "refused";
        if (Option.isSome(pid) && !processAlive(pid.value)) {
          process.exitCode = 4;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The launcher reads 2 as "nothing listens on this port".
      process.exitCode = refusedOnly ? 2 : 1;
    }),
  ),
);

/** Prints `<pid> <port>` for a live default-home server, or exits 1. */
const runtimePort = Command.make("runtime-port", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.sync(() => {
      try {
        // @effect-diagnostics-next-line globalJsonInEffect:off - mirrors the shell snippet's loose parse.
        const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
          pid?: unknown;
          port?: unknown;
          origin?: unknown;
        };
        const pid = Number(runtime.pid);
        const port = Number(runtime.port);
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
          process.exitCode = 1;
          return;
        }
        const origin = new URL(String(runtime.origin ?? ""));
        if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) {
          process.exitCode = 1;
          return;
        }
        process.kill(pid, 0);
        process.stdout.write(`${pid} ${port}`);
      } catch {
        process.exitCode = 1;
      }
    }),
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
  ]),
);
