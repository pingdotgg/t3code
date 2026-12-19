// oxlint-disable effecttsgo/node-builtin-import -- The host starts the checkout update script outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  SOURCE_UPDATE_CONFIG_FILE,
  type SourceUpdateConfig,
  SourceUpdateConfigJson,
  type SourceUpdateMessage,
  SourceUpdateMessageJson,
} from "@t3tools/shared/sourceUpdate";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronUpdater from "./ElectronUpdater.ts";

/** Reported as the updater channel in errors; the build itself stays on the stable channel. */
const SOURCE_UPDATE_CHANNEL = "source";

export class SourceUpdateScriptError extends Schema.TaggedError<SourceUpdateScriptError>()(
  "SourceUpdateScriptError",
  {
    step: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `source update ${this.step} failed: ${this.detail}`;
  }
}

export interface SourceUpdateScriptResult {
  readonly exitCode: number;
  readonly stderr: string;
}

/** What the updater needs from the app and the machine; tests fake it. */
export interface SourceUpdateHost {
  readonly config: SourceUpdateConfig;
  readonly configPath: string;
  /** The commit the running app was built from, as the build wrote it into package.json. */
  readonly buildCommit: Option.Option<string>;
  /** The installed bundle the rebuilt app replaces. */
  readonly appBundle: string;
  readonly arch: string;
  readonly pid: number;
  /** Runs `scripts/source-update.ts <args>` in the checkout; each stdout line goes to `onLine`. */
  readonly run: (
    args: ReadonlyArray<string>,
    onLine: (line: string) => void,
  ) => Effect.Effect<SourceUpdateScriptResult, SourceUpdateScriptError>;
  /** Starts the script detached, so it outlives the app it replaces. */
  readonly spawnDetached: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<void, SourceUpdateScriptError>;
  readonly quit: Effect.Effect<void>;
}

const decodeMessage = Schema.decodeUnknownEffect(SourceUpdateMessageJson);
const decodeConfig = Schema.decodeUnknownEffect(SourceUpdateConfigJson);
const decodeBuildPackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ t3codeCommitHash: Schema.optional(Schema.String) })),
);

const parseMessage = (line: string): Option.Option<SourceUpdateMessage> =>
  line.startsWith("{") ? Effect.runSync(decodeMessage(line).pipe(Effect.option)) : Option.none();

const ignored = (name: string) =>
  Effect.fn(`SourceUpdater.${name}`)(function () {
    return Effect.void;
  });

type Listener = (...args: Array<unknown>) => void;

/** @public */
export const make = (host: SourceUpdateHost): ElectronUpdater.ElectronUpdater["Service"] => {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (eventName: string, ...args: Array<unknown>) => {
    for (const listener of listeners.get(eventName) ?? []) listener(...args);
  };
  let offer = Option.none<{ readonly target: string; readonly version: string }>();
  let built = Option.none<{ readonly app: string; readonly version: string }>();

  // The last result line decides the outcome; progress lines feed the state as a download would.
  const runScript = Effect.fn("SourceUpdater.runScript")(function* (
    step: string,
    args: ReadonlyArray<string>,
  ) {
    let result = Option.none<SourceUpdateMessage>();
    let failure = Option.none<string>();
    const { exitCode, stderr } = yield* host.run([step, ...args], (line) => {
      Option.match(parseMessage(line), {
        onNone: () => {},
        onSome: (message) => {
          if (message.type === "progress") {
            emit("download-progress", { percent: message.percent });
          } else if (message.type === "error") {
            failure = Option.some(message.message);
          } else {
            result = Option.some(message);
          }
        },
      });
    });
    if (Option.isSome(failure)) {
      return yield* new SourceUpdateScriptError({ step, detail: failure.value });
    }
    if (exitCode !== 0) {
      const tail = stderr.trim();
      return yield* new SourceUpdateScriptError({
        step,
        detail: tail.length > 0 ? `exit code ${exitCode}: ${tail}` : `exit code ${exitCode}`,
      });
    }
    return yield* Option.match(result, {
      onNone: () => new SourceUpdateScriptError({ step, detail: "the script reported no result" }),
      onSome: Effect.succeed,
    });
  });

  const describe = Effect.gen(function* () {
    emit("checking-for-update");
    const from = yield* Option.match(host.buildCommit, {
      onNone: () =>
        new SourceUpdateScriptError({
          step: "describe",
          detail: "the running build records no commit hash",
        }),
      onSome: Effect.succeed,
    });
    const message = yield* runScript("describe", ["--config", host.configPath, "--from", from]);
    switch (message.type) {
      case "up-to-date":
        offer = Option.none();
        emit("update-not-available");
        return;
      case "update":
        offer = Option.some({ target: message.target, version: message.version });
        emit("update-available", {
          version: message.version,
          // With a forge URL the notes link to the commit instead of a release tag.
          releaseNotes:
            message.url === undefined
              ? message.releaseNotes
              : [{ version: message.version, note: message.releaseNotes, url: message.url }],
          // Naming the version keeps the notes through releaseNotesOfOfferedVersion.
          releaseName: `T3 Code ${message.version}`,
          releaseDate: message.releaseDate,
        });
        return;
      default:
        return yield* new SourceUpdateScriptError({
          step: "describe",
          detail: `unexpected result ${message.type}`,
        });
    }
  });

  const rebuild = Effect.gen(function* () {
    const from = Option.getOrUndefined(host.buildCommit);
    const target = Option.getOrUndefined(offer);
    if (from === undefined || target === undefined) {
      return yield* new SourceUpdateScriptError({
        step: "update",
        detail: "no update was found to build",
      });
    }
    const message = yield* runScript("update", [
      "--config",
      host.configPath,
      "--from",
      from,
      "--target",
      target.target,
      "--version",
      target.version,
      "--arch",
      host.arch,
    ]);
    if (message.type !== "built") {
      return yield* new SourceUpdateScriptError({
        step: "update",
        detail: `unexpected result ${message.type}`,
      });
    }
    built = Option.some({ app: message.app, version: message.version });
    emit("update-downloaded", { version: message.version, downloadedFile: message.app });
  });

  const installStaged = Effect.fn("SourceUpdater.installStaged")(function* (relaunch: boolean) {
    const staged = Option.getOrUndefined(built);
    if (staged === undefined) {
      return yield* new SourceUpdateScriptError({
        step: "install",
        detail: "no rebuilt app is staged",
      });
    }
    const now = yield* DateTime.now;
    const stamp = DateTime.formatIso(now).replaceAll(/[-:]/g, "").slice(0, 15);
    yield* host.spawnDetached([
      "install",
      "--pid",
      String(host.pid),
      "--current",
      host.appBundle,
      "--staged",
      staged.app,
      "--backup-dir",
      NodePath.join(host.config.outputDir, `backup-${stamp}`),
      ...(relaunch ? ["--relaunch"] : []),
    ]);
    // The ordinary quit runs the shutdown; the detached installer waits for the process to end.
    yield* host.quit;
  });

  return ElectronUpdater.ElectronUpdater.of({
    setFeedURL: ignored("setFeedURL"),
    setAutoDownload: ignored("setAutoDownload"),
    setAutoInstallOnAppQuit: ignored("setAutoInstallOnAppQuit"),
    setChannel: ignored("setChannel"),
    setAllowPrerelease: ignored("setAllowPrerelease"),
    allowDowngrade: Effect.succeed(false),
    setAllowDowngrade: ignored("setAllowDowngrade"),
    setFullChangelog: ignored("setFullChangelog"),
    setDisableDifferentialDownload: ignored("setDisableDifferentialDownload"),
    checkForUpdates: Effect.fn("SourceUpdater.checkForUpdates")(function () {
      return describe.pipe(
        Effect.mapError(
          (cause) =>
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: SOURCE_UPDATE_CHANNEL,
              cause,
            }),
        ),
      );
    }),
    downloadUpdate: rebuild.pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel: SOURCE_UPDATE_CHANNEL,
            cause,
          }),
      ),
    ),
    prepareInstall: Effect.gen(function* () {
      if (Option.isNone(built)) {
        return yield* new SourceUpdateScriptError({
          step: "install",
          detail: "no update is staged",
        });
      }
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: SOURCE_UPDATE_CHANNEL,
            isSilent: true,
            isForceRunAfter: true,
            cause,
          }),
      ),
    ),
    quitAndInstall: Effect.fn("SourceUpdater.quitAndInstall")(function ({
      isSilent,
      isForceRunAfter,
    }) {
      return installStaged(isForceRunAfter).pipe(
        Effect.mapError(
          (cause) =>
            new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
              channel: SOURCE_UPDATE_CHANNEL,
              isSilent,
              isForceRunAfter,
              cause,
            }),
        ),
      );
    }),
    on: Effect.fn("SourceUpdater.on")(function (eventName, listener) {
      const untyped = listener as unknown as Listener;
      return Effect.acquireRelease(
        Effect.sync(() => {
          const eventListeners = listeners.get(eventName) ?? new Set<Listener>();
          eventListeners.add(untyped);
          listeners.set(eventName, eventListeners);
        }),
        () =>
          Effect.sync(() => {
            listeners.get(eventName)?.delete(untyped);
          }),
      ).pipe(Effect.asVoid);
    }),
  });
};

const readBuildCommit = (appPath: string): Option.Option<string> => {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(appPath, "package.json"), "utf8");
    const parsed = Effect.runSync(decodeBuildPackage(raw).pipe(Effect.option));
    return Option.flatMap(parsed, (manifest) => Option.fromNullishOr(manifest.t3codeCommitHash));
  } catch {
    return Option.none();
  }
};

const makeNodeHost = (config: SourceUpdateConfig, configPath: string): SourceUpdateHost => {
  const shell = config.shell ?? process.env.SHELL ?? "/bin/sh";
  // A login shell gives the script the user's PATH, so their Node version manager applies.
  const shellArgs = (args: ReadonlyArray<string>) => [
    "-lc",
    'exec "$0" "$@"',
    "node",
    "scripts/source-update.ts",
    ...args,
  ];
  const scriptError = (args: ReadonlyArray<string>, error: unknown) =>
    new SourceUpdateScriptError({
      step: args[0] ?? "",
      detail: error instanceof Error ? error.message : String(error),
    });
  return {
    config,
    configPath,
    buildCommit: readBuildCommit(Electron.app.getAppPath()),
    appBundle: NodePath.resolve(process.resourcesPath, "..", ".."),
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The node host runs outside the Effect runtime, like ElectronUpdater's process spawns.
    arch: process.arch,
    pid: process.pid,
    run: (args, onLine) =>
      Effect.callback<SourceUpdateScriptResult, SourceUpdateScriptError>((resume) => {
        const child = NodeChildProcess.spawn(shell, shellArgs(args), {
          cwd: config.checkout,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let pending = "";
        child.stdout.on("data", (chunk: Buffer | string) => {
          pending += String(chunk);
          let newline = pending.indexOf("\n");
          while (newline >= 0) {
            onLine(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
            newline = pending.indexOf("\n");
          }
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer | string) => {
          stderr = `${stderr}${String(chunk)}`.slice(-4000);
        });
        child.once("error", (error) => {
          resume(Effect.fail(scriptError(args, error)));
        });
        child.once("close", (code) => {
          if (pending.length > 0) onLine(pending);
          resume(Effect.succeed({ exitCode: code ?? 1, stderr }));
        });
        return Effect.sync(() => {
          child.kill();
        });
      }),
    spawnDetached: (args) =>
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const child = NodeChildProcess.spawn(shell, shellArgs(args), {
              cwd: config.checkout,
              env: process.env,
              detached: true,
              stdio: "ignore",
            });
            // Spawn failures arrive asynchronously; quitting before they do loses the update.
            child.once("error", reject);
            child.once("spawn", () => {
              child.unref();
              resolve();
            });
          }),
        catch: (error) => scriptError(args, error),
      }),
    quit: Effect.sync(() => {
      Electron.app.quit();
    }),
  };
};

const readConfig = (configPath: string): Option.Option<SourceUpdateConfig> => {
  try {
    const raw = NodeFS.readFileSync(configPath, "utf8");
    return Effect.runSync(decodeConfig(raw).pipe(Effect.option));
  } catch {
    return Option.none();
  }
};

// Electron sets resourcesPath; tests and the server run this module without it.
const resourcesConfigPath = (): Option.Option<string> =>
  typeof process.resourcesPath === "string"
    ? Option.some(NodePath.join(process.resourcesPath, SOURCE_UPDATE_CONFIG_FILE))
    : Option.none();

/** The configured label for update copy, such as "Trogon fork"; none outside a source build. */
export const readSourceUpdateLabel = (): Option.Option<string> =>
  resourcesConfigPath().pipe(
    Option.flatMap(readConfig),
    Option.flatMap((config) => Option.fromNullishOr(config.label?.trim() || undefined)),
  );

/** The checkout's update script, for a build that carries source-update.json. */
export const makeForSourceBuild = (): Option.Option<ElectronUpdater.ElectronUpdater["Service"]> =>
  resourcesConfigPath().pipe(
    Option.flatMap((configPath) =>
      readConfig(configPath).pipe(Option.map((config) => make(makeNodeHost(config, configPath)))),
    ),
  );
