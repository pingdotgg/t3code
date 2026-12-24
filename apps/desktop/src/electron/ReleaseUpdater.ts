// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- The native host runs the DMG download and installer outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { desktopFork } from "@t3tools/shared/desktopDistribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Electron from "electron";

import {
  findGitHubReleaseUpdate,
  type GitHubReleaseOffer,
  usesGitHubReleaseFeed,
} from "../updates/githubReleaseUpdate.ts";
import * as DesktopUpdatePolicy from "../updates/DesktopUpdatePolicy.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";
import * as SourceUpdater from "./SourceUpdater.ts";

/** Reported as the updater channel in errors; the fork ships stable only. */
const RELEASE_UPDATE_CHANNEL = "stable";

export class ReleaseUpdateError extends Schema.TaggedError<ReleaseUpdateError>()(
  "ReleaseUpdateError",
  {
    step: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `release update ${this.step} failed: ${this.detail}`;
  }
}

/** Replaces the app bundle once the app has exited; restores the old one if the swap fails. */
export const INSTALL_SCRIPT = [
  'pid="$1"; current="$2"; staged="$3"; backup="$4"; stage_dir="$5"; relaunch="$6"',
  "n=0",
  'while kill -0 "$pid" 2>/dev/null; do',
  "  n=$((n + 1))",
  '  if [ "$n" -gt 600 ]; then exit 1; fi',
  "  sleep 0.2",
  "done",
  'rm -rf "$backup"',
  "ok=0",
  'if mv "$current" "$backup"; then',
  '  if mv "$staged" "$current"; then ok=1; else mv "$backup" "$current"; fi',
  "fi",
  'if [ "$ok" = 1 ]; then rm -rf "$backup"; fi',
  'rm -rf "$stage_dir"',
  'if [ "$relaunch" = 1 ]; then open "$current"; fi',
  '[ "$ok" = 1 ]',
].join("\n");

/** What the updater needs from the app and the machine; tests fake it. */
export interface ReleaseUpdateHost {
  readonly currentVersion: string;
  /** The installed bundle the staged copy replaces. */
  readonly appBundle: string;
  readonly pid: number;
  readonly findUpdate: Effect.Effect<Option.Option<GitHubReleaseOffer>, ReleaseUpdateError>;
  /** Fails with a clear message unless the app can replace its own bundle in this directory. */
  readonly assertWritable: (directory: string) => Effect.Effect<void, ReleaseUpdateError>;
  readonly makeTempDirectory: Effect.Effect<string, ReleaseUpdateError>;
  /** Creates the directory, emptying it first when it exists. */
  readonly resetDirectory: (directory: string) => Effect.Effect<void, ReleaseUpdateError>;
  readonly removeDirectory: (directory: string) => Effect.Effect<void>;
  /** Streams the url into the file and resolves with the file's lowercase hex sha256. */
  readonly download: (
    url: string,
    file: string,
    onProgress: (percent: number) => void,
  ) => Effect.Effect<string, ReleaseUpdateError>;
  /** Mounts the image read-only and resolves with its mount point. */
  readonly attach: (image: string) => Effect.Effect<string, ReleaseUpdateError>;
  readonly detach: (mountPoint: string) => Effect.Effect<void>;
  /** The single top-level .app in the mounted image. */
  readonly findApp: (mountPoint: string) => Effect.Effect<string, ReleaseUpdateError>;
  readonly copyBundle: (
    source: string,
    destination: string,
  ) => Effect.Effect<void, ReleaseUpdateError>;
  readonly readBundleId: (bundle: string) => Effect.Effect<string, ReleaseUpdateError>;
  /** Starts the installer script detached, so it outlives the app it replaces. */
  readonly spawnInstaller: (args: ReadonlyArray<string>) => Effect.Effect<void, ReleaseUpdateError>;
  readonly quit: Effect.Effect<void>;
}

const ignored = (name: string) =>
  Effect.fn(`ReleaseUpdater.${name}`)(function () {
    return Effect.void;
  });

type Listener = (...args: Array<unknown>) => void;

const siblingOf = (bundle: string, suffix: string) =>
  NodePath.join(NodePath.dirname(bundle), `.${NodePath.basename(bundle)}.${suffix}`);

/** @public */
export const make = (host: ReleaseUpdateHost): ElectronUpdater.ElectronUpdater["Service"] => {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (eventName: string, ...args: Array<unknown>) => {
    for (const listener of listeners.get(eventName) ?? []) {
      try {
        listener(...args);
      } catch {
        // A listener's failure must not fail the update step that emitted it.
      }
    }
  };
  let offer = Option.none<GitHubReleaseOffer>();
  let staged = Option.none<{ readonly app: string; readonly version: string }>();
  const stagingDirectory = siblingOf(host.appBundle, "update");
  const backupBundle = siblingOf(host.appBundle, "backup");

  const check = Effect.gen(function* () {
    emit("checking-for-update");
    const found = yield* host.findUpdate;
    offer = found;
    if (Option.isNone(found)) {
      emit("update-not-available");
      return;
    }
    emit("update-available", {
      version: found.value.version,
      releaseNotes: found.value.notes,
      releaseDate: found.value.releaseDate,
    });
  });

  const stage = Effect.fn("ReleaseUpdater.stage")(function* (target: GitHubReleaseOffer) {
    yield* host.assertWritable(NodePath.dirname(host.appBundle));
    yield* host.resetDirectory(stagingDirectory);
    const temp = yield* host.makeTempDirectory;
    const image = NodePath.join(temp, "update.dmg");
    const copy = Effect.gen(function* () {
      emit("download-progress", { percent: 0 });
      const sha256 = yield* host.download(target.downloadUrl, image, (percent) => {
        emit("download-progress", { percent });
      });
      if (sha256 !== target.sha256) {
        return yield* new ReleaseUpdateError({
          step: "verify",
          detail: "the downloaded disk image does not match the release's sha256 digest",
        });
      }
      return yield* Effect.acquireUseRelease(
        host.attach(image),
        (mountPoint) =>
          Effect.gen(function* () {
            const app = yield* host.findApp(mountPoint);
            const destination = NodePath.join(stagingDirectory, NodePath.basename(app));
            yield* host.copyBundle(app, destination);
            return destination;
          }),
        (mountPoint) => host.detach(mountPoint),
      );
    }).pipe(Effect.ensuring(host.removeDirectory(temp)));

    const app = yield* copy.pipe(Effect.tapError(() => host.removeDirectory(stagingDirectory)));
    const [stagedId, runningId] = yield* Effect.all([
      host.readBundleId(app),
      host.readBundleId(host.appBundle),
    ]).pipe(Effect.tapError(() => host.removeDirectory(stagingDirectory)));
    if (stagedId !== runningId) {
      yield* host.removeDirectory(stagingDirectory);
      return yield* new ReleaseUpdateError({
        step: "verify",
        detail: `the update's bundle identifier ${stagedId} does not match ${runningId}`,
      });
    }
    return app;
  });

  const download = Effect.gen(function* () {
    const target = Option.getOrUndefined(offer);
    if (target === undefined) {
      return yield* new ReleaseUpdateError({
        step: "download",
        detail: "no update was found to download",
      });
    }
    staged = Option.none();
    const app = yield* stage(target);
    staged = Option.some({ app, version: target.version });
    emit("update-downloaded", { version: target.version, downloadedFile: app });
  });

  const installStaged = Effect.fn("ReleaseUpdater.installStaged")(function* (relaunch: boolean) {
    const ready = Option.getOrUndefined(staged);
    if (ready === undefined) {
      return yield* new ReleaseUpdateError({
        step: "install",
        detail: "no downloaded update is staged",
      });
    }
    yield* host.assertWritable(NodePath.dirname(host.appBundle));
    yield* host.spawnInstaller([
      String(host.pid),
      host.appBundle,
      ready.app,
      backupBundle,
      stagingDirectory,
      relaunch ? "1" : "0",
    ]);
    // The ordinary quit runs the shutdown; the installer waits for the process to end.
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
    checkForUpdates: Effect.fn("ReleaseUpdater.checkForUpdates")(function () {
      return check.pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: RELEASE_UPDATE_CHANNEL,
              cause,
            }),
          ),
        ),
      );
    }),
    downloadUpdate: download.pipe(
      Effect.catchCause((cause) =>
        Effect.fail(
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel: RELEASE_UPDATE_CHANNEL,
            cause,
          }),
        ),
      ),
    ),
    prepareInstall: Effect.gen(function* () {
      if (Option.isNone(staged)) {
        return yield* new ReleaseUpdateError({ step: "install", detail: "no update is staged" });
      }
      yield* host.assertWritable(NodePath.dirname(host.appBundle));
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: RELEASE_UPDATE_CHANNEL,
            isSilent: true,
            isForceRunAfter: true,
            cause,
          }),
      ),
    ),
    quitAndInstall: Effect.fn("ReleaseUpdater.quitAndInstall")(function ({
      isSilent,
      isForceRunAfter,
    }) {
      return installStaged(isForceRunAfter).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
              channel: RELEASE_UPDATE_CHANNEL,
              isSilent,
              isForceRunAfter,
              cause,
            }),
          ),
        ),
      );
    }),
    on: Effect.fn("ReleaseUpdater.on")(function (eventName, listener) {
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

const detail = (error: unknown) => (error instanceof Error ? error.message : String(error));

const tryStep = <A>(step: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) => new ReleaseUpdateError({ step, detail: detail(error) }),
  });

/** Runs a command and resolves with its stdout; a nonzero exit fails with the stderr tail. */
const runCommand = (step: string, command: string, args: ReadonlyArray<string>) =>
  Effect.callback<string, ReleaseUpdateError>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resume(Effect.fail(new ReleaseUpdateError({ step, detail: detail(error) })));
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${String(chunk)}`.slice(-2000);
    });
    child.once("error", (error) => {
      resume(Effect.fail(new ReleaseUpdateError({ step, detail: detail(error) })));
    });
    child.once("close", (code) => {
      resume(
        code === 0
          ? Effect.succeed(stdout)
          : Effect.fail(
              new ReleaseUpdateError({
                step,
                detail: `${command} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
              }),
            ),
      );
    });
    return Effect.sync(() => {
      child.kill();
    });
  });

const STALL_TIMEOUT_MS = 60_000;

const downloadFile = async (
  url: string,
  file: string,
  onProgress: (percent: number) => void,
  cancel: AbortSignal,
): Promise<string> => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (cancel.aborted) abort();
  cancel.addEventListener("abort", abort, { once: true });
  let stall: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(stall);
    stall = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
  };
  arm();
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok || response.body === null) {
      throw new Error(`the download failed with status ${response.status}`);
    }
    const total = Number(response.headers.get("content-length") ?? 0);
    const hash = NodeCrypto.createHash("sha256");
    const output = NodeFS.createWriteStream(file);
    const finished = new Promise<void>((resolve, reject) => {
      output.once("finish", resolve);
      output.once("error", reject);
    });
    // Observed here so an early write error is never an unhandled rejection; awaited below.
    finished.catch(() => undefined);
    let received = 0;
    let lastPercent = -1;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm();
        hash.update(value);
        received += value.byteLength;
        if (!output.write(value)) {
          await Promise.race([
            new Promise<void>((resolve) => output.once("drain", resolve)),
            finished,
          ]);
        }
        const percent = total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0;
        if (percent !== lastPercent && !cancel.aborted) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
      output.end();
      await finished;
    } catch (error) {
      output.destroy();
      throw error;
    }
    if (cancel.aborted) throw new Error("the download was cancelled");
    onProgress(100);
    return hash.digest("hex");
  } finally {
    clearTimeout(stall);
    cancel.removeEventListener("abort", abort);
  }
};

const makeNodeHost = (client: HttpClient.HttpClient): ReleaseUpdateHost => {
  const appBundle = NodePath.resolve(process.resourcesPath, "..", "..");
  return {
    currentVersion: Electron.app.getVersion(),
    appBundle,
    pid: process.pid,
    findUpdate: findGitHubReleaseUpdate(Electron.app.getVersion(), client).pipe(
      Effect.mapError((error) => new ReleaseUpdateError({ step: "check", detail: detail(error) })),
    ),
    assertWritable: (directory) =>
      tryStep("writable", () => {
        try {
          NodeFS.accessSync(directory, NodeFS.constants.W_OK);
        } catch {
          throw new Error(
            `${directory} is not writable by this user, so the app cannot replace itself. Move it to a folder you own, such as ~/Applications, and try again.`,
          );
        }
      }),
    makeTempDirectory: tryStep("stage", () =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "trogonai-update-")),
    ),
    resetDirectory: (directory) =>
      tryStep("stage", () => {
        NodeFS.rmSync(directory, { recursive: true, force: true });
        NodeFS.mkdirSync(directory, { recursive: true });
      }),
    removeDirectory: (directory) =>
      Effect.sync(() => {
        try {
          NodeFS.rmSync(directory, { recursive: true, force: true });
        } catch {
          // Leftovers are replaced by the next attempt.
        }
      }),
    download: (url, file, onProgress) =>
      Effect.tryPromise({
        try: (signal) => downloadFile(url, file, onProgress, signal),
        catch: (error) => new ReleaseUpdateError({ step: "download", detail: detail(error) }),
      }),
    attach: (image) =>
      runCommand("attach", "/usr/bin/hdiutil", [
        "attach",
        "-nobrowse",
        "-readonly",
        "-noautoopen",
        "-plist",
        image,
      ]).pipe(
        Effect.flatMap((plist) => {
          const mountPoint = [
            ...plist.matchAll(/<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/g),
          ]
            .map((match) => match[1])
            .find((candidate): candidate is string => candidate !== undefined);
          return mountPoint === undefined
            ? Effect.fail(
                new ReleaseUpdateError({ step: "attach", detail: "the image has no mount point" }),
              )
            : Effect.succeed(mountPoint);
        }),
      ),
    detach: (mountPoint) =>
      runCommand("detach", "/usr/bin/hdiutil", ["detach", mountPoint]).pipe(
        Effect.catch(() =>
          runCommand("detach", "/usr/bin/hdiutil", ["detach", "-force", mountPoint]),
        ),
        Effect.ignore,
      ),
    findApp: (mountPoint) =>
      tryStep("stage", () => {
        const apps = NodeFS.readdirSync(mountPoint).filter((name) => name.endsWith(".app"));
        const [first] = apps;
        if (apps.length !== 1 || first === undefined) {
          throw new Error(`expected one app in the disk image, found ${apps.length}`);
        }
        return NodePath.join(mountPoint, first);
      }),
    copyBundle: (source, destination) =>
      runCommand("stage", "/usr/bin/ditto", [source, destination]).pipe(Effect.asVoid),
    readBundleId: (bundle) =>
      runCommand("verify", "/usr/bin/plutil", [
        "-extract",
        "CFBundleIdentifier",
        "raw",
        "-o",
        "-",
        NodePath.join(bundle, "Contents", "Info.plist"),
      ]).pipe(Effect.map((output) => output.trim())),
    spawnInstaller: (args) =>
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const child = NodeChildProcess.spawn("/bin/sh", ["-c", INSTALL_SCRIPT, "sh", ...args], {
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
        catch: (error) => new ReleaseUpdateError({ step: "install", detail: detail(error) }),
      }),
    quit: Effect.sync(() => {
      Electron.app.quit();
    }),
  };
};

const hasAppUpdateYml = () => {
  try {
    return NodeFS.existsSync(NodePath.join(process.resourcesPath, "app-update.yml"));
  } catch {
    return false;
  }
};

/** The source updater for a local checkout build, the release updater for an unsigned fork DMG install with no feed, electron-updater otherwise. */
export const layer = Layer.effect(
  ElectronUpdater.ElectronUpdater,
  Effect.gen(function* () {
    const source = SourceUpdater.makeForSourceBuild();
    if (Option.isSome(source)) return source.value;
    const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
    const usesReleaseFeed = usesGitHubReleaseFeed({
      isFork: desktopFork !== undefined,
      platform: yield* HostProcess.Platform,
      arch: yield* HostProcess.Architecture,
      isPackaged: Electron.app.isPackaged,
      hasAppUpdateYml: hasAppUpdateYml(),
      hasManagedFeed: policy.feedUrl !== undefined,
    });
    if (!usesReleaseFeed) return ElectronUpdater.make;
    return make(makeNodeHost(yield* HttpClient.HttpClient));
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
