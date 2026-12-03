import type {
  DesktopLiveBuildInfo,
  DesktopLiveBuildResult,
  DesktopLiveBuildState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopLiveBuild from "./DesktopLiveBuild.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-live-build");

const BUILD_TIMEOUT = Duration.minutes(15);
const COPY_TIMEOUT = Duration.minutes(2);
const GIT_TIMEOUT = Duration.seconds(15);
// A fetch waits on the network, and a fast-forward rewrites the working tree.
const SYNC_TIMEOUT = Duration.minutes(2);
const INSTALL_TIMEOUT = Duration.minutes(15);
// The app looks for new commits by itself, so the upgrade button can say how many there are.
const CHECK_START_DELAY = Duration.seconds(30);
const CHECK_INTERVAL = Duration.minutes(30);
// A fetch runs with no terminal; a remote that wants a password fails instead of waiting for one.
const GIT_NO_PROMPT = { GIT_TERMINAL_PROMPT: "0" };
const LOCKFILE = "pnpm-lock.yaml";
// In the checkout's node_modules: the hash of the lockfile they were last installed from.
const INSTALLED_LOCKFILE_MARKER = ".t3code-live-build-lockfile";
// The backend manager gives a start 3 minutes before it reports failure; this outlasts that.
const BACKEND_READY_TIMEOUT = Duration.minutes(4);
const OUTPUT_TAIL_CHARS = 4_000;
// A failure is shown in a toast or a dialog, so it carries the end of the output and not all of it.
const FAILURE_OUTPUT_LINES = 12;
// The shell loads these from its own bundle, so a staged build cannot replace them.
const SHELL_SOURCE_PATHS = ["apps/desktop", "packages/contracts/src/ipc.ts"];
// Packaging swaps these icons into the built client after the build (WEB_ICON_TARGET_FILENAMES in
// scripts/lib/brand-assets.ts). A staged build takes the bundle's, so an unchanged checkout
// builds a client that matches the bundle.
const BRANDED_CLIENT_FILES = [
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "icon-192x192.png",
  "icon-512x512.png",
];

class DesktopLiveBuildError extends Schema.TaggedError<DesktopLiveBuildError>()(
  "DesktopLiveBuildError",
  { message: Schema.String },
) {}

interface Phase {
  readonly status: DesktopLiveBuildState["status"];
  readonly pending: Option.Option<DesktopLiveBuild.LiveBuildRecord>;
  readonly shellOutdated: boolean;
  readonly message: Option.Option<string>;
  readonly upstream: Option.Option<string>;
  readonly behind: Option.Option<number>;
  readonly pullSkipped: Option.Option<string>;
}

/** Why new commits of the upstream branch stay out of the checkout. */
type PullSkip = "fetch-failed" | "diverged" | "dirty" | "not-fast-forward";

interface Upstream {
  /** `remote/branch`, the way git shortens it. */
  readonly name: string;
  readonly remote: string;
  /** The branch's full ref on the remote. */
  readonly remoteRef: string;
}

const pullSkippedMessage = (skip: PullSkip, upstream: string) => {
  switch (skip) {
    case "fetch-failed":
      return m(msg("The latest commits of {upstream} could not be fetched."), { upstream });
    case "diverged":
      return m(msg("The checkout has commits that {upstream} lacks, so it is not pulled."), {
        upstream,
      });
    case "dirty":
      return m(msg("The checkout has uncommitted changes, so new commits are not pulled."));
    case "not-fast-forward":
      return m(msg("The checkout could not fast-forward to {upstream}."), { upstream });
  }
};

const outputTail = (output: string) =>
  output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "")
    .slice(-FAILURE_OUTPUT_LINES)
    .join("\n");

const toInfo = (build: DesktopLiveBuild.LiveBuildRecord): DesktopLiveBuildInfo => ({
  id: build.id,
  createdAt: build.createdAt,
  sourceCommit: build.sourceCommit,
  sourceDirty: build.sourceDirty,
});

export class DesktopLiveBuildUpgrade extends Context.Service<
  DesktopLiveBuildUpgrade,
  {
    readonly getState: Effect.Effect<DesktopLiveBuildState>;
    /**
     * Pulls the branch the source checkout follows, installs changed dependencies, builds and
     * applies the result; a server change waits for `restart`.
     */
    readonly upgrade: Effect.Effect<DesktopLiveBuildResult>;
    /** Fetches the branch the source checkout follows and counts its new commits. Changes no file. */
    readonly checkForUpdates: Effect.Effect<DesktopLiveBuildState>;
    /** Restarts the backend onto the pending build. */
    readonly restart: Effect.Effect<DesktopLiveBuildResult>;
    /** Returns to the copy bundled in the app. */
    readonly useBundled: Effect.Effect<DesktopLiveBuildResult>;
  }
>()("@t3tools/desktop/liveBuild/DesktopLiveBuildUpgrade") {}

/** @public */
export const make = Effect.gen(function* () {
  const liveBuild = yield* DesktopLiveBuild.DesktopLiveBuild;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const path = environment.path;

  const phaseRef = yield* Ref.make<Phase>({
    status: "idle",
    pending: Option.none(),
    shellOutdated: false,
    message: Option.none(),
    upstream: Option.none(),
    behind: Option.none(),
    pullSkipped: Option.none(),
  });
  const busyRef = yield* Ref.make(false);
  // Two fetches of one branch at once fight over its ref lock.
  const fetchPermit = yield* Semaphore.make(1);

  const getState = Effect.gen(function* () {
    const phase = yield* Ref.get(phaseRef);
    const active = yield* liveBuild.active;
    const rejection = yield* liveBuild.rejection;
    return {
      available: Option.isSome(liveBuild.sourceRoot),
      sourceRoot: Option.getOrNull(liveBuild.sourceRoot),
      status: phase.status,
      active: Option.getOrNull(Option.map(active, toInfo)),
      pending: Option.getOrNull(Option.map(phase.pending, toInfo)),
      shellOutdated: phase.shellOutdated,
      message: Option.getOrNull(
        Option.orElse(phase.message, () =>
          Option.map(rejection, (reason) =>
            [
              m(
                msg(
                  "The new backend did not start, so the app went back to the build it ran before.",
                ),
              ),
              reason,
            ].join("\n"),
          ),
        ),
      ),
      upstream: Option.getOrNull(phase.upstream),
      behind: Option.getOrNull(phase.behind),
      pullSkipped: Option.getOrNull(phase.pullSkipped),
    } satisfies DesktopLiveBuildState;
  });

  const setPhase = (patch: Partial<Phase>) =>
    Ref.update(phaseRef, (phase) => ({ ...phase, ...patch })).pipe(
      Effect.andThen(getState),
      Effect.flatMap((state) =>
        electronWindow.sendAll(IpcChannels.LIVE_BUILD_STATE_CHANNEL, state),
      ),
    );

  const result = (outcome: DesktopLiveBuildResult["outcome"]) =>
    getState.pipe(Effect.map((state) => ({ outcome, state }) satisfies DesktopLiveBuildResult));

  /** Runs a command to its end; none when it outlives `timeout`. Keeps the tail of its output. */
  const run = (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env?: Record<string, string>;
    readonly timeout: Duration.Duration;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, input.args, {
            cwd: input.cwd,
            stdin: "ignore",
            env: input.env ?? {},
            extendEnv: true,
          }),
        );
        const output = yield* Ref.make("");
        const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
          stream.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Ref.update(output, (tail) => (tail + chunk).slice(-OUTPUT_TAIL_CHARS)),
            ),
          );
        const [exitCode] = yield* Effect.all(
          [handle.exitCode, collect(handle.stdout), collect(handle.stderr)],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), output: (yield* Ref.get(output)).toWellFormed() };
      }),
    ).pipe(Effect.timeoutOption(input.timeout));

  const git = (
    sourceRoot: string,
    args: ReadonlyArray<string>,
    options: { readonly timeout?: Duration.Duration; readonly env?: Record<string, string> } = {},
  ) =>
    run({
      command: "git",
      args: ["-C", sourceRoot, ...args],
      cwd: sourceRoot,
      timeout: options.timeout ?? GIT_TIMEOUT,
      ...(options.env === undefined ? {} : { env: options.env }),
    }).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const describeSource = Effect.fn("desktop.liveBuildUpgrade.describeSource")(function* (
    sourceRoot: string,
  ) {
    const head = yield* git(sourceRoot, ["rev-parse", "--short=12", "HEAD"]);
    const status = yield* git(sourceRoot, ["status", "--porcelain"]);
    // Exit 1 is "differs"; anything else (no git, an unknown commit) leaves the answer unknown.
    const shellDiff = Option.isSome(liveBuild.shellCommit)
      ? yield* git(sourceRoot, [
          "diff",
          "--quiet",
          liveBuild.shellCommit.value,
          "--",
          ...SHELL_SOURCE_PATHS,
        ])
      : undefined;
    return {
      sourceCommit: head?.exitCode === 0 ? head.output.trim() || null : null,
      sourceDirty: status?.exitCode === 0 && status.output.trim() !== "",
      shellOutdated: shellDiff?.exitCode === 1,
    };
  });

  /** None for a detached HEAD, and for a branch that follows nothing on a remote. */
  const upstreamOf = Effect.fn("desktop.liveBuildUpgrade.upstreamOf")(function* (
    sourceRoot: string,
  ) {
    const branch = yield* git(sourceRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch?.exitCode !== 0) return Option.none<Upstream>();
    const tracking = yield* git(sourceRoot, [
      "for-each-ref",
      "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:short)",
      `refs/heads/${branch.output.trim()}`,
    ]);
    const [remote = "", remoteRef = "", name = ""] =
      tracking?.exitCode === 0 ? tracking.output.trim().split("\t") : [];
    // A branch that follows another local branch names "." as its remote.
    return remote === "" || remote === "." || remoteRef === "" || name === ""
      ? Option.none<Upstream>()
      : Option.some<Upstream>({ name, remote, remoteRef });
  });

  /**
   * Fetches the branch the checkout follows and counts the commits the checkout lacks. With
   * `pull`, a clean checkout that is only behind fast-forwards to it; nothing else is ever
   * rewritten, so work in the checkout is safe.
   */
  const followUpstream = Effect.fn("desktop.liveBuildUpgrade.followUpstream")(function* (
    sourceRoot: string,
    options: { readonly pull: boolean },
  ) {
    const upstream = yield* upstreamOf(sourceRoot);
    if (Option.isNone(upstream)) {
      return {
        upstream: Option.none<string>(),
        fetched: false,
        behind: Option.none<number>(),
        skipped: Option.none<PullSkip>(),
      };
    }
    const { name, remote, remoteRef } = upstream.value;
    const fetched = yield* git(sourceRoot, ["fetch", "--quiet", remote, remoteRef], {
      timeout: SYNC_TIMEOUT,
      env: GIT_NO_PROMPT,
    }).pipe(
      fetchPermit.withPermits(1),
      Effect.map((fetch) => fetch?.exitCode === 0),
    );
    const counted = yield* git(sourceRoot, [
      "rev-list",
      "--left-right",
      "--count",
      "HEAD...@{upstream}",
    ]);
    const counts = counted?.exitCode === 0 ? /^(\d+)\s+(\d+)$/.exec(counted.output.trim()) : null;
    const ahead = counts === null ? 0 : Number(counts[1]);
    const behind = counts === null ? Option.none<number>() : Option.some(Number(counts[2]));
    const at = (left: Option.Option<number>, skipped?: PullSkip) => ({
      upstream: Option.some(name),
      fetched,
      behind: left,
      skipped: Option.fromUndefinedOr(skipped),
    });
    // What an earlier fetch left behind still tells how far the checkout was then.
    if (!fetched) return at(behind, "fetch-failed");
    if (!Option.exists(behind, (count) => count > 0)) return at(behind);
    if (ahead > 0) return at(behind, "diverged");
    // Untracked files do not stop a fast-forward; git refuses by itself to overwrite one.
    const status = yield* git(sourceRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (status?.exitCode !== 0 || status.output.trim() !== "") return at(behind, "dirty");
    if (!options.pull) return at(behind);
    const merged = yield* git(sourceRoot, ["merge", "--ff-only", "--quiet", "@{upstream}"], {
      timeout: SYNC_TIMEOUT,
    });
    if (merged?.exitCode !== 0) return at(behind, "not-fast-forward");
    yield* logInfo("live build pulled the source checkout", {
      upstream: name,
      commits: Option.getOrElse(behind, () => 0),
    });
    return at(Option.some(0));
  });

  const followingPhase = (following: {
    readonly upstream: Option.Option<string>;
    readonly behind: Option.Option<number>;
    readonly skipped: Option.Option<PullSkip>;
  }) => ({
    upstream: following.upstream,
    behind: following.behind,
    pullSkipped: Option.flatMap(following.skipped, (skip) =>
      Option.map(following.upstream, (upstream) => pullSkippedMessage(skip, upstream)),
    ),
  });

  const lockfileHash = (sourceRoot: string) =>
    fileSystem
      .readFile(path.join(sourceRoot, LOCKFILE))
      .pipe(Effect.map(DesktopLiveBuild.hashBytes), Effect.option);

  const installDependencies = Effect.fn("desktop.liveBuildUpgrade.installDependencies")(function* (
    sourceRoot: string,
  ) {
    const installed = yield* run({
      command: path.join(sourceRoot, "node_modules", ".bin", "vp"),
      // Frozen: an install that rewrote the lockfile would leave the checkout changed, and a
      // changed checkout is no longer pulled.
      args: ["install", "--frozen-lockfile"],
      cwd: sourceRoot,
      env: { NO_COLOR: "1", FORCE_COLOR: "0" },
      timeout: INSTALL_TIMEOUT,
    }).pipe(
      Effect.mapError(
        (error) =>
          new DesktopLiveBuildError({
            message: [m(msg("Installing dependencies could not start.")), error.message].join("\n"),
          }),
      ),
    );
    if (Option.isNone(installed)) {
      return yield* new DesktopLiveBuildError({
        message: m(msg("Installing dependencies did not finish in time.")),
      });
    }
    if (installed.value.exitCode !== 0) {
      return yield* new DesktopLiveBuildError({
        message: [
          m(msg("Installing dependencies failed (exit code {code})."), {
            code: String(installed.value.exitCode),
          }),
          outputTail(installed.value.output),
        ].join("\n"),
      });
    }
  });

  const stage = Effect.fn("desktop.liveBuildUpgrade.stage")(function* (
    sourceRoot: string,
    id: string,
  ) {
    const sourceDist = path.join(sourceRoot, "apps", "server", "dist");
    const targetDist = liveBuild.stagedServerDistDir(id);
    const serverDir = path.dirname(targetDist);
    yield* fileSystem.makeDirectory(serverDir, { recursive: true });
    if (environment.platform === "darwin") {
      // -c clones on APFS: the copy is instant and shares disk blocks with the checkout's output.
      const copied = yield* run({
        command: "/bin/cp",
        args: ["-cR", sourceDist, targetDist],
        cwd: sourceRoot,
        timeout: COPY_TIMEOUT,
      });
      if (Option.isNone(copied) || copied.value.exitCode !== 0) {
        return yield* new DesktopLiveBuildError({
          message: [
            m(msg("The build could not be copied out of the source checkout.")),
            Option.match(copied, { onNone: () => "", onSome: (value) => outputTail(value.output) }),
          ]
            .filter((line) => line !== "")
            .join("\n"),
        });
      }
    } else {
      yield* fileSystem.copy(sourceDist, targetDist);
    }
    // The server bundle leaves its native dependencies external; they resolve from the checkout.
    yield* fileSystem.symlink(
      path.join(sourceRoot, "apps", "server", "node_modules"),
      path.join(serverDir, "node_modules"),
    );
    const bundledClient = path.join(liveBuild.bundledServerDistDir, "client");
    const stagedClient = path.join(targetDist, "client");
    yield* Effect.forEach(
      BRANDED_CLIENT_FILES,
      (name) =>
        fileSystem.readFile(path.join(bundledClient, name)).pipe(
          // A bundle without the icon keeps the build's.
          Effect.option,
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (data) => fileSystem.writeFile(path.join(stagedClient, name), data),
            }),
          ),
        ),
      { discard: true },
    );
  });

  const hashDist = (distDir: string) =>
    Effect.all({
      serverHash: DesktopLiveBuild.hashServerDist(distDir),
      clientHash: DesktopLiveBuild.hashClientDist(path.join(distDir, "client")),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // The bundle never changes while the app runs. A bundle that cannot be read matches nothing.
  const bundledHashes = yield* Effect.cached(
    hashDist(liveBuild.bundledServerDistDir).pipe(
      Effect.orElseSucceed(() => ({ serverHash: "", clientHash: "" })),
    ),
  );

  const runningHashes = liveBuild.active.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => bundledHashes,
        onSome: (build) =>
          Effect.succeed({ serverHash: build.serverHash, clientHash: build.clientHash }),
      }),
    ),
  );

  const buildAndStage = Effect.fn("desktop.liveBuildUpgrade.buildAndStage")(function* (
    sourceRoot: string,
  ) {
    const built = yield* run({
      command: path.join(sourceRoot, "node_modules", ".bin", "vp"),
      args: ["run", "--filter", "t3", "build"],
      cwd: sourceRoot,
      // The staged build stands in for this shell's bundle, so it carries the shell's version.
      // No colors: the end of the output is shown as plain text when the build fails.
      env: { APP_VERSION: environment.appVersion, NO_COLOR: "1", FORCE_COLOR: "0" },
      timeout: BUILD_TIMEOUT,
    }).pipe(
      Effect.mapError(
        (error) =>
          new DesktopLiveBuildError({
            message: [m(msg("The build could not start.")), error.message].join("\n"),
          }),
      ),
    );
    if (Option.isNone(built)) {
      return yield* new DesktopLiveBuildError({
        message: m(msg("The build did not finish in time.")),
      });
    }
    if (built.value.exitCode !== 0) {
      return yield* new DesktopLiveBuildError({
        message: [
          m(msg("The build failed (exit code {code})."), { code: String(built.value.exitCode) }),
          outputTail(built.value.output),
        ].join("\n"),
      });
    }

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const id = createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const copyFailure = (error: PlatformError.PlatformError) =>
      new DesktopLiveBuildError({
        message: [
          m(msg("The build could not be copied out of the source checkout.")),
          error.message,
        ].join("\n"),
      });
    yield* stage(sourceRoot, id).pipe(Effect.catchTags({ PlatformError: (e) => copyFailure(e) }));
    const hashes = yield* hashDist(liveBuild.stagedServerDistDir(id)).pipe(
      Effect.mapError(copyFailure),
    );
    const source = yield* describeSource(sourceRoot);
    return {
      shellOutdated: source.shellOutdated,
      build: {
        id,
        createdAt,
        sourceCommit: source.sourceCommit,
        sourceDirty: source.sourceDirty,
        ...hashes,
      } satisfies DesktopLiveBuild.LiveBuildRecord,
    };
  });

  // Keeps the build the backend process still runs from: a client-only upgrade leaves it there.
  const pruneStale = Effect.gen(function* () {
    const active = yield* liveBuild.active;
    const previous = yield* liveBuild.previous;
    const { pending } = yield* Ref.get(phaseRef);
    const primary = yield* pool.primary;
    const running = Option.flatMap(yield* primary.currentConfig, (config) =>
      liveBuild.stagedBuildIdOf(config.entryPath),
    );
    yield* liveBuild.prune([
      ...Option.toArray(active).map((build) => build.id),
      ...Option.toArray(previous).map((build) => build.id),
      ...Option.toArray(pending).map((build) => build.id),
      ...Option.toArray(running),
    ]);
  });

  const reloadWindow = desktopWindow.runMainContentsCommand("reload");

  /** True when the backend runs again, or when the local backend is switched off anyway. */
  const restartPrimary = Effect.gen(function* () {
    const primary = yield* pool.primary;
    if (!(yield* primary.snapshot).desiredRunning) return true;
    yield* primary.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT });
    yield* primary.start;
    return yield* primary.waitForReady(BACKEND_READY_TIMEOUT);
  });

  // A failure leaves a staged build waiting for its restart where there was one.
  const failWith = (message: string) =>
    Ref.get(phaseRef).pipe(
      Effect.flatMap((phase) =>
        setPhase({
          status: Option.isSome(phase.pending) ? "restart-required" : "idle",
          message: Option.some(message),
        }),
      ),
      Effect.andThen(result("failed")),
    );

  /** One operation at a time; a second request while one runs answers "busy". */
  const guarded = Effect.fn("desktop.liveBuildUpgrade.guarded")(function* (
    operation: Effect.Effect<
      DesktopLiveBuildResult,
      DesktopLiveBuildError | PlatformError.PlatformError
    >,
  ) {
    if (Option.isNone(liveBuild.sourceRoot)) return yield* result("unavailable");
    const acquired = yield* Ref.modify(busyRef, (busy) => [!busy, true] as const);
    if (!acquired) return yield* result("busy");
    return yield* operation.pipe(
      Effect.catch((error) =>
        logWarning("live build operation failed", { message: error.message }).pipe(
          Effect.andThen(failWith(error.message)),
        ),
      ),
      Effect.catchCause((cause) => failWith(Cause.pretty(cause))),
      Effect.ensuring(Ref.set(busyRef, false)),
    );
  });

  const upgrade = guarded(
    Effect.gen(function* () {
      const sourceRoot = Option.getOrThrow(liveBuild.sourceRoot);
      const hasSource = yield* fileSystem
        .exists(path.join(sourceRoot, "package.json"))
        .pipe(Effect.orElseSucceed(() => false));
      if (!hasSource) {
        return yield* new DesktopLiveBuildError({
          message: m(msg("The source checkout at {path} was not found."), { path: sourceRoot }),
        });
      }
      yield* setPhase({ status: "pulling", message: Option.none() });
      // An app opened from the Finder has no Node on its PATH until the login shell's is installed.
      yield* shellEnvironment.installIntoProcess;

      // The first upgrade takes the packages as installed from the lockfile it finds. It records
      // that before it pulls, so an install that fails is tried again by the next upgrade.
      const marker = path.join(sourceRoot, "node_modules", INSTALLED_LOCKFILE_MARKER);
      const recorded = yield* fileSystem.readFileString(marker).pipe(
        Effect.map((hash) => hash.trim()),
        Effect.option,
      );
      const lockfileBefore = yield* lockfileHash(sourceRoot);
      if (Option.isNone(recorded) && Option.isSome(lockfileBefore)) {
        yield* fileSystem.writeFileString(marker, lockfileBefore.value).pipe(Effect.ignore);
      }
      const installedFrom = Option.orElse(recorded, () => lockfileBefore);

      const following = followingPhase(yield* followUpstream(sourceRoot, { pull: true }));
      const lockfile = yield* lockfileHash(sourceRoot);
      const dependenciesChanged =
        Option.isSome(lockfile) &&
        Option.isSome(installedFrom) &&
        lockfile.value !== installedFrom.value;
      if (dependenciesChanged) {
        yield* setPhase({ status: "installing", ...following });
        yield* installDependencies(sourceRoot);
        yield* fileSystem.writeFileString(marker, lockfile.value).pipe(Effect.ignore);
        yield* logInfo("live build installed the checkout's dependencies");
      }
      yield* setPhase({ status: "building", ...following });
      const { build, shellOutdated } = yield* buildAndStage(sourceRoot);
      const running = yield* runningHashes;
      if (build.serverHash !== running.serverHash) {
        yield* setPhase({ status: "restart-required", pending: Option.some(build), shellOutdated });
        yield* pruneStale;
        yield* logInfo("live build staged; the server changed", { buildId: build.id });
        return yield* result("restart-required");
      }
      if (build.clientHash === running.clientHash) {
        // The checkout matches what runs now, so an earlier pending build is out of date too.
        yield* setPhase({ status: "idle", pending: Option.none(), shellOutdated });
        yield* pruneStale;
        return yield* result("unchanged");
      }
      yield* liveBuild.activate(build);
      yield* setPhase({ status: "idle", pending: Option.none(), shellOutdated });
      yield* pruneStale;
      yield* reloadWindow;
      return yield* result("applied");
    }),
  );

  const restart = guarded(
    Effect.gen(function* () {
      const { pending } = yield* Ref.get(phaseRef);
      if (Option.isNone(pending)) return yield* result("unchanged");
      yield* setPhase({ status: "restarting", message: Option.none() });
      yield* liveBuild.activate(pending.value);
      const ready = yield* restartPrimary;
      const stillActive = Option.exists(
        yield* liveBuild.active,
        (build) => build.id === pending.value.id,
      );
      yield* setPhase({ status: "idle", pending: Option.none() });
      if (ready && stillActive) {
        yield* pruneStale;
        yield* reloadWindow;
        return yield* result("applied");
      }
      // The backend pool rejected the build after repeated failed starts. It is already
      // restarting onto the build that ran before, and reloads the window once that is up.
      return yield* result("failed");
    }),
  );

  const useBundled = guarded(
    Effect.gen(function* () {
      const active = yield* liveBuild.active;
      const { pending } = yield* Ref.get(phaseRef);
      if (Option.isNone(active) && Option.isNone(pending)) return yield* result("unchanged");
      yield* setPhase({ status: "restarting", pending: Option.none(), message: Option.none() });
      yield* liveBuild.deactivate;
      const serverChanged =
        Option.isSome(active) && active.value.serverHash !== (yield* bundledHashes).serverHash;
      if (serverChanged) yield* restartPrimary;
      yield* setPhase({ status: "idle" });
      yield* pruneStale;
      if (Option.isSome(active)) yield* reloadWindow;
      return yield* result("applied");
    }),
  );

  // Skipped while an operation runs: an upgrade fetches by itself and reports what it finds.
  const checkForUpdates = Effect.gen(function* () {
    if (Option.isNone(liveBuild.sourceRoot) || (yield* Ref.get(busyRef))) return yield* getState;
    yield* shellEnvironment.installIntoProcess;
    const following = yield* followUpstream(liveBuild.sourceRoot.value, { pull: false });
    // A fetch that failed, as it does offline, keeps the last count and says nothing.
    if (Option.isSome(following.upstream) && !following.fetched) return yield* getState;
    if (yield* Ref.get(busyRef)) return yield* getState;
    const before = yield* getState;
    const next = followingPhase(following);
    const unchanged =
      before.upstream === Option.getOrNull(next.upstream) &&
      before.behind === Option.getOrNull(next.behind) &&
      before.pullSkipped === Option.getOrNull(next.pullSkipped);
    if (!unchanged) yield* setPhase(next);
    return yield* getState;
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not look for new commits", { cause: Cause.pretty(cause) }).pipe(
        Effect.andThen(getState),
      ),
    ),
    Effect.withSpan("desktop.liveBuildUpgrade.checkForUpdates"),
  );

  return DesktopLiveBuildUpgrade.of({ getState, upgrade, checkForUpdates, restart, useBundled });
});

export const layer = Layer.effect(
  DesktopLiveBuildUpgrade,
  Effect.gen(function* () {
    const upgrade = yield* make;
    if ((yield* upgrade.getState).available) {
      yield* Effect.sleep(CHECK_START_DELAY).pipe(
        Effect.andThen(Effect.repeat(upgrade.checkForUpdates, Schedule.spaced(CHECK_INTERVAL))),
        Effect.forkScoped,
      );
    }
    return upgrade;
  }),
);

const unavailableState: DesktopLiveBuildState = {
  available: false,
  sourceRoot: null,
  status: "idle",
  active: null,
  pending: null,
  shellOutdated: false,
  message: null,
  upstream: null,
  behind: null,
  pullSkipped: null,
};

/** An app with no source checkout, where every request answers "unavailable". */
export const layerTest = (overrides: Partial<DesktopLiveBuildUpgrade["Service"]> = {}) => {
  const unavailable = Effect.succeed({
    outcome: "unavailable",
    state: unavailableState,
  } satisfies DesktopLiveBuildResult);
  return Layer.succeed(
    DesktopLiveBuildUpgrade,
    DesktopLiveBuildUpgrade.of({
      getState: Effect.succeed(unavailableState),
      upgrade: unavailable,
      checkForUpdates: Effect.succeed(unavailableState),
      restart: unavailable,
      useBundled: unavailable,
      ...overrides,
    }),
  );
};
