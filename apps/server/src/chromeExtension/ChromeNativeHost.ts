// @effect-diagnostics nodeBuiltinImport:off - Server-owned private Unix socket, never a network listener.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import type { ChromeExtensionSetupStatus, ChromeNativeHostStatus } from "@t3tools/contracts";
import {
  CHROME_EXTENSION_DISABLED_MARKER,
  CHROME_EXTENSION_HOST_LAUNCHER_NAME,
  CHROME_EXTENSION_ORIGIN,
  CHROME_EXTENSION_SOCKET_NAME,
  CHROME_EXTENSION_STATE_DIR,
  CHROME_NATIVE_HOST_NAME,
} from "@t3tools/shared/chromeExtension";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ChromeExtensionBroker from "./ChromeExtensionBroker.ts";

// Stay below macOS's 104-byte and Linux's 108-byte sockaddr_un limits, including NUL.
const UNIX_SOCKET_PATH_BYTES = 100;
// One per connected browser profile, plus a reconnecting one replacing its old port.
const MAX_CONNECTIONS = 16;
const MAX_FRAME_CHARS = 64 * 1024 * 1024;
const MAX_QUEUED_FRAMES = 64;
const MANIFEST_FILE = `${CHROME_NATIVE_HOST_NAME}.json`;

/** User data directories of Chromium browsers that read Chrome-style native host manifests. */
const BROWSERS = {
  darwin: [
    ["Google Chrome", "Library/Application Support/Google/Chrome"],
    ["Google Chrome Beta", "Library/Application Support/Google/Chrome Beta"],
    ["Google Chrome Dev", "Library/Application Support/Google/Chrome Dev"],
    ["Google Chrome Canary", "Library/Application Support/Google/Chrome Canary"],
    ["Chromium", "Library/Application Support/Chromium"],
    ["Brave", "Library/Application Support/BraveSoftware/Brave-Browser"],
    ["Microsoft Edge", "Library/Application Support/Microsoft Edge"],
    ["Microsoft Edge Beta", "Library/Application Support/Microsoft Edge Beta"],
    ["Microsoft Edge Dev", "Library/Application Support/Microsoft Edge Dev"],
    ["Microsoft Edge Canary", "Library/Application Support/Microsoft Edge Canary"],
    ["Vivaldi", "Library/Application Support/Vivaldi"],
    ["Arc", "Library/Application Support/Arc/User Data"],
  ],
  linux: [
    ["Google Chrome", ".config/google-chrome"],
    ["Google Chrome Beta", ".config/google-chrome-beta"],
    ["Google Chrome Dev", ".config/google-chrome-unstable"],
    ["Chromium", ".config/chromium"],
    ["Brave", ".config/BraveSoftware/Brave-Browser"],
    ["Microsoft Edge", ".config/microsoft-edge"],
    ["Vivaldi", ".config/vivaldi"],
  ],
} as const;

class ChromeExtensionDirectoryUntrustedError extends Schema.TaggedError<ChromeExtensionDirectoryUntrustedError>()(
  "ChromeExtensionDirectoryUntrustedError",
  { directory: Schema.String },
) {
  override get message() {
    return `${this.directory} is not a private directory owned by this user.`;
  }
}

class ChromeExtensionSocketPathTakenError extends Schema.TaggedError<ChromeExtensionSocketPathTakenError>()(
  "ChromeExtensionSocketPathTakenError",
  { socketPath: Schema.String },
) {
  override get message() {
    return `${this.socketPath} exists and is not a socket.`;
  }
}

class ChromeExtensionListenerError extends Schema.TaggedError<ChromeExtensionListenerError>()(
  "ChromeExtensionListenerError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not prepare the private Chrome extension socket.";
  }
}

export class ChromeNativeHost extends Context.Service<
  ChromeNativeHost,
  {
    readonly status: Effect.Effect<ChromeExtensionSetupStatus>;
    /** Registers the host in every installed browser and clears a previous removal. */
    readonly repair: Effect.Effect<ChromeExtensionSetupStatus>;
    /** Removes this install's registrations and keeps startup from adding them back. */
    readonly remove: Effect.Effect<ChromeExtensionSetupStatus>;
  }
>()("t3/chromeExtension/ChromeNativeHost") {}

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ path: Schema.String })),
);

const readManifestPath = (fileSystem: FileSystem.FileSystem, manifestPath: string) =>
  fileSystem.readFileString(manifestPath).pipe(
    Effect.flatMap(decodeManifest),
    Effect.map((manifest) => manifest.path),
    Effect.orElseSucceed(() => undefined),
  );

const hostManifest = (launcherPath: string) =>
  `${JSON.stringify(
    {
      name: CHROME_NATIVE_HOST_NAME,
      description: "T3 Code",
      path: launcherPath,
      type: "stdio",
      allowed_origins: [CHROME_EXTENSION_ORIGIN],
    },
    null,
    2,
  )}\n`;

/** One NDJSON connection from the native host. */
const makeChannel = (socket: NodeNet.Socket): ChromeExtensionBroker.ChromeExtensionChannel => {
  const frames: string[] = [];
  let waiting: ((frame: Option.Option<string>) => void) | undefined;
  let ended = false;
  let buffer = "";
  const deliver = () => {
    if (waiting === undefined) return;
    const next = frames.shift();
    if (next !== undefined) {
      const resume = waiting;
      waiting = undefined;
      resume(Option.some(next));
      if (frames.length < MAX_QUEUED_FRAMES) socket.resume();
    } else if (ended) {
      const resume = waiting;
      waiting = undefined;
      resume(Option.none());
    }
  };
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      frames.push(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_FRAME_CHARS) socket.destroy();
    if (frames.length >= MAX_QUEUED_FRAMES) socket.pause();
    deliver();
  });
  socket.on("close", () => {
    ended = true;
    deliver();
  });
  return {
    receive: Effect.callback<Option.Option<string>>((resume) => {
      waiting = (frame) => resume(Effect.succeed(frame));
      deliver();
      return Effect.sync(() => {
        waiting = undefined;
      });
    }),
    send: (frame) =>
      Effect.sync(() => {
        if (!socket.destroyed && socket.writable) socket.write(`${frame}\n`);
      }),
    close: Effect.sync(() => socket.end()),
  };
};

const listen = Effect.fn("ChromeNativeHost.listen")(function* (
  directory: string,
  socketPath: string,
) {
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  const uid = yield* HostProcess.UserId;
  const prepared = yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      await NodeFSP.chmod(directory, 0o700);
      const stat = await NodeFSP.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
        throw new ChromeExtensionDirectoryUntrustedError({ directory });
      }
      const existing = await NodeFSP.lstat(socketPath).catch(() => undefined);
      // One server owns a T3 home, so a socket left here is a crashed predecessor's.
      if (existing?.isSocket()) await NodeFSP.unlink(socketPath);
      else if (existing !== undefined)
        throw new ChromeExtensionSocketPathTakenError({ socketPath });
    },
    catch: (cause) => new ChromeExtensionListenerError({ cause }),
  }).pipe(Effect.result);
  if (prepared._tag === "Failure") {
    return yield* Effect.logWarning("Chrome extension listener unavailable", {
      cause: prepared.failure,
    });
  }

  const connections = yield* FiberSet.make<void>();
  const runConnection = yield* FiberSet.runtime(connections)();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    runConnection(
      broker.serve(makeChannel(socket)).pipe(Effect.ensuring(Effect.sync(() => socket.destroy()))),
    );
  });
  server.on("error", () => {});
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    ),
  );
  const listening = yield* Effect.callback<void, Error>((resume) => {
    const onError = (cause: Error) => resume(Effect.fail(cause));
    server.once("error", onError);
    server.listen(socketPath, () => resume(Effect.void));
    return Effect.sync(() => server.off("error", onError));
  }).pipe(Effect.andThen(Effect.promise(() => NodeFSP.chmod(socketPath, 0o600))), Effect.result);
  if (listening._tag === "Failure") {
    yield* Effect.logWarning("Chrome extension listener failed", { cause: listening.failure });
  }
});

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const executable = yield* HostProcess.ExecutablePath;

  const directory = path.join(config.stateDir, CHROME_EXTENSION_STATE_DIR);
  const socketPath = path.join(directory, CHROME_EXTENSION_SOCKET_NAME);
  const launcherPath = path.join(directory, CHROME_EXTENSION_HOST_LAUNCHER_NAME);
  const disabledPath = path.join(directory, CHROME_EXTENSION_DISABLED_MARKER);
  const browsers =
    platform === "darwin" || platform === "linux"
      ? BROWSERS[platform].map(([name, relative]) => ({
          name,
          userDataDir: path.join(home, relative),
          manifestPath: path.join(home, relative, "NativeMessagingHosts", MANIFEST_FILE),
        }))
      : [];
  const hostEntry = yield* Effect.findFirst(
    [
      path.join(import.meta.dirname, "chrome-native-host.mjs"),
      path.join(import.meta.dirname, "..", "chrome-native-host.ts"),
    ],
    (candidate) => fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
  );
  const supported =
    browsers.length > 0 &&
    Option.isSome(hostEntry) &&
    Buffer.byteLength(socketPath) <= UNIX_SOCKET_PATH_BYTES;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

  const hostStatus = Effect.gen(function* () {
    const registered = yield* Effect.filter(browsers, (browser) =>
      readManifestPath(fileSystem, browser.manifestPath).pipe(
        Effect.map((target) => target === launcherPath),
      ),
    );
    return {
      supported,
      disabled: yield* exists(disabledPath),
      browsers: registered.map((browser) => browser.name),
    } satisfies ChromeNativeHostStatus;
  });

  const register = Effect.gen(function* () {
    if (!supported || Option.isNone(hostEntry)) return;
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* fileSystem.writeFileString(
      launcherPath,
      [
        "#!/bin/sh",
        "export ELECTRON_RUN_AS_NODE=1",
        `exec ${shellWord(executable)} ${shellWord(hostEntry.value)} --state-dir ${shellWord(config.stateDir)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fileSystem.chmod(launcherPath, 0o700);
    const manifest = hostManifest(launcherPath);
    yield* Effect.forEach(
      browsers,
      (browser) =>
        Effect.gen(function* () {
          if (!(yield* exists(browser.userDataDir))) return;
          yield* fileSystem.makeDirectory(path.dirname(browser.manifestPath), { recursive: true });
          yield* fileSystem.writeFileString(browser.manifestPath, manifest);
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not register the Chrome native host", {
              browser: browser.name,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const status = Effect.gen(function* () {
    const connection = yield* broker.status;
    return { ...connection, nativeHost: yield* hostStatus } satisfies ChromeExtensionSetupStatus;
  });

  const repair = Effect.gen(function* () {
    yield* fileSystem.remove(disabledPath, { force: true });
    yield* register;
    return yield* status;
  }).pipe(Effect.orDie, Effect.withSpan("ChromeNativeHost.repair"));

  const remove = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* fileSystem.writeFileString(disabledPath, "");
    // Another T3 home may own a browser's registration; leave it to that install.
    yield* Effect.forEach(
      browsers,
      (browser) =>
        readManifestPath(fileSystem, browser.manifestPath).pipe(
          Effect.flatMap((target) =>
            target === launcherPath
              ? fileSystem.remove(browser.manifestPath, { force: true })
              : Effect.void,
          ),
        ),
      { discard: true },
    );
    yield* fileSystem.remove(launcherPath, { force: true });
    return yield* status;
  }).pipe(Effect.orDie, Effect.withSpan("ChromeNativeHost.remove"));

  if (platform !== "win32" && Buffer.byteLength(socketPath) <= UNIX_SOCKET_PATH_BYTES) {
    yield* listen(directory, socketPath);
  }
  // Only the installed desktop app registers itself; dev servers never replace its registration.
  if (config.mode === "desktop" && config.devUrl === undefined && !(yield* exists(disabledPath))) {
    yield* register.pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
  }

  return ChromeNativeHost.of({ status: status.pipe(Effect.orDie), repair, remove });
});

export const layer = Layer.effect(ChromeNativeHost, make);
