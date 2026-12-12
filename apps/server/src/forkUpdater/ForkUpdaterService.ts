import {
  ForkUpdaterError,
  NonNegativeInt,
  type ForkUpdaterPhase,
  type ForkUpdaterRestartInput,
  type ForkUpdaterState,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { forkParked } from "../serverActivation.ts";
import * as Stream from "effect/Stream";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { sameStaged, stagedController } from "./stagedForkUpdater.ts";
import { readForkUpdaterConfig, type ForkUpdaterConfig } from "./forkUpdaterConfig.ts";
import {
  cancellableRunId,
  forkUpdateStatusPath,
  type ForkUpdateStatus,
  forkUpdateProcessAlive,
  progressFor,
  readForkUpdateStatus,
} from "./forkUpdateStatus.ts";

function runGit(
  spawnerOpt: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  cwd: string,
  args: ReadonlyArray<string>,
  timeout: Duration.Duration = Duration.seconds(3),
): Effect.Effect<string | null> {
  if (Option.isNone(spawnerOpt)) return Effect.succeed(null);
  return spawnerOpt.value.string(ChildProcess.make("git", [...args], { cwd })).pipe(
    Effect.timeout(timeout),
    Effect.map((stdout) => {
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }),
    Effect.orElseSucceed(() => null),
  );
}

function parsePreviewOverride(): ForkUpdaterPhase | null {
  const raw = process.env.T3_FORK_UPDATE_PREVIEW;
  if (raw === "idle" || raw === "ready" || raw === "rebuilding" || raw === "error") {
    return raw;
  }
  return null;
}

function readConfiguredRepoDir(): string {
  return process.env.T3_FORK_REPO_DIR ?? process.cwd();
}

function readRebuildCommand(): string | undefined {
  return process.env.T3_FORK_REBUILD_CMD;
}

const detachedRebuildStartTimeoutMillis = Duration.toMillis(Duration.seconds(60));
const detachedRebuildStartTimeoutError =
  "Fork rebuild failed to start; check ~/dev/t3code-fork-update/logs";

export class ForkUpdaterService extends Context.Service<
  ForkUpdaterService,
  {
    readonly subscribe: () => Stream.Stream<ForkUpdaterState, ForkUpdaterError>;
    readonly check: () => Effect.Effect<ForkUpdaterState, ForkUpdaterError>;
    readonly cancel: (runId: string) => Effect.Effect<ForkUpdaterState, ForkUpdaterError>;
    readonly restart: (
      input?: ForkUpdaterRestartInput,
    ) => Effect.Effect<ForkUpdaterState, ForkUpdaterError>;
  }
>()("t3/forkUpdater/ForkUpdaterService") {}

const make = Effect.gen(function* () {
  const scheduler = yield* Scheduler.Scheduler;
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const fileSystem = yield* FileSystem.FileSystem;
  const updates = yield* PubSub.unbounded<ForkUpdaterState>();
  const staged = stagedController(fileSystem, spawnerOpt, (cwd, args) =>
    runGit(spawnerOpt, cwd, args),
  );
  const readConfig = () =>
    readForkUpdaterConfig().pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
  const readStatus = () =>
    readForkUpdateStatus().pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const stateForConfig = Effect.fnUntraced(function* (
    config: ForkUpdaterConfig,
  ): Effect.fn.Return<ForkUpdaterState> {
    const repoRoot = yield* runGit(spawnerOpt, config.repoDir, ["rev-parse", "--show-toplevel"]);
    if (!repoRoot) {
      return {
        enabled: false,
        phase: "idle",
        branch: "fork/live",
        runningSha: config.builtSha,
        headSha: config.builtSha,
        aheadCount: NonNegativeInt.make(0),
        upstreamCount: NonNegativeInt.make(0),
        error: null,
        progress: null,
      };
    }

    // The runner records main after installation, but moves the live ref before building.
    const installedMain = config.branches.main ?? "refs/heads/main";
    const upstreamCountRaw = yield* runGit(spawnerOpt, repoRoot, [
      "rev-list",
      "--count",
      `${installedMain}..refs/remotes/upstream/main`,
    ]);
    const upstreamCountParsed = upstreamCountRaw ? Number.parseInt(upstreamCountRaw, 10) : 0;
    const upstreamCount =
      Number.isFinite(upstreamCountParsed) && upstreamCountParsed > 0 ? upstreamCountParsed : 0;

    let aheadCount = 0;
    for (const [branch, builtSha] of Object.entries(config.branches)) {
      const currentSha = yield* runGit(spawnerOpt, repoRoot, ["rev-parse", `refs/heads/${branch}`]);
      if (!currentSha || currentSha === builtSha) continue;
      const excludeUpstream = branch === "main" && upstreamCount > 0;
      const countRaw = yield* runGit(spawnerOpt, repoRoot, [
        "rev-list",
        "--count",
        `${builtSha}..${currentSha}`,
        ...(excludeUpstream ? ["^refs/remotes/upstream/main"] : []),
      ]);
      const parsed = countRaw ? Number.parseInt(countRaw, 10) : Number.NaN;
      if (excludeUpstream && parsed === 0) continue;
      aheadCount += Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    }
    const headSha =
      (yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "fork/live"])) ?? config.builtSha;

    return {
      enabled: true,
      phase:
        config.stagedUpdaterVersion !== 1 && (aheadCount > 0 || upstreamCount > 0)
          ? "ready"
          : "idle",
      ...(config.stagedUpdaterVersion === 1 ? { repoDir: repoRoot } : {}),
      branch: "fork/live",
      runningSha: config.builtSha,
      headSha,
      aheadCount: NonNegativeInt.make(aheadCount),
      upstreamCount: NonNegativeInt.make(upstreamCount),
      error: null,
      progress: null,
    };
  });

  const configuredRepoDir = readConfiguredRepoDir();
  const repoRoot = yield* runGit(spawnerOpt, configuredRepoDir, ["rev-parse", "--show-toplevel"]);
  const initialBranch = repoRoot
    ? yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
    : null;
  const runningSha = repoRoot ? yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "HEAD"]) : null;
  const previewPhase = parsePreviewOverride();
  const enabled = repoRoot !== null || previewPhase !== null;

  const fallbackInitialState: ForkUpdaterState = {
    enabled,
    phase: previewPhase ?? "idle",
    branch: initialBranch,
    runningSha,
    headSha: runningSha,
    aheadCount: NonNegativeInt.make(previewPhase === "ready" ? 2 : 0),
    upstreamCount: NonNegativeInt.make(previewPhase === "ready" ? 12 : 0),
    error: null,
    progress: null,
  };
  const initialConfig = yield* readConfig();
  const installedInitialState = initialConfig ? yield* stateForConfig(initialConfig) : null;
  const initialState: ForkUpdaterState =
    previewPhase !== null
      ? {
          ...(installedInitialState ?? fallbackInitialState),
          enabled: true,
          phase: previewPhase,
          aheadCount: NonNegativeInt.make(previewPhase === "ready" ? 2 : 0),
          upstreamCount: NonNegativeInt.make(previewPhase === "ready" ? 12 : 0),
          error: null,
          progress: null,
        }
      : (installedInitialState ?? fallbackInitialState);

  const lock = (yield* Semaphore.make(1)).withPermits(1);
  let previousLaunchStatus: ForkUpdateStatus | null = null;
  const stateRef = yield* Ref.make<ForkUpdaterState>(initialState);
  const detachedRebuildStartedAtRef = yield* Ref.make(Option.none<number>());
  const rebuildSourceRef = yield* Ref.make(Option.none<"detached" | "status" | "command">());
  const lastUpstreamFetchAttemptAtRef = yield* Ref.make(Option.none<number>());

  const publish = Effect.fnUntraced(function* (next: ForkUpdaterState) {
    yield* Ref.set(stateRef, next);
    yield* PubSub.publish(updates, next);
    return next;
  });

  const publishIfChanged = Effect.fnUntraced(function* (
    next: ForkUpdaterState,
    current: ForkUpdaterState,
  ) {
    if (
      next.repoDir !== current.repoDir ||
      !sameStaged(next.staged ?? null, current.staged ?? null) ||
      next.enabled !== current.enabled ||
      next.phase !== current.phase ||
      next.headSha !== current.headSha ||
      next.runningSha !== current.runningSha ||
      next.aheadCount !== current.aheadCount ||
      next.upstreamCount !== current.upstreamCount ||
      next.branch !== current.branch ||
      next.error !== current.error ||
      next.progress?.cancellableRunId !== current.progress?.cancellableRunId ||
      next.progress?.stage !== current.progress?.stage ||
      next.progress?.stageIndex !== current.progress?.stageIndex ||
      next.progress?.stageCount !== current.progress?.stageCount ||
      next.progress?.fraction !== current.progress?.fraction
    ) {
      return yield* publish(next);
    }
    return next;
  });

  const refreshUpstream = Effect.fnUntraced(function* (config: ForkUpdaterConfig, now: number) {
    const lastFetchAttempt = yield* Ref.get(lastUpstreamFetchAttemptAtRef);
    if (Option.isNone(lastFetchAttempt) || now - lastFetchAttempt.value >= 30 * 60 * 1000) {
      yield* Ref.set(lastUpstreamFetchAttemptAtRef, Option.some(now));
      yield* runGit(
        spawnerOpt,
        config.repoDir,
        ["fetch", "-q", "--no-tags", "upstream", "+refs/heads/main:refs/remotes/upstream/main"],
        Duration.seconds(60),
      );
    }
  });

  const check = Effect.fnUntraced(function* (observed?: ForkUpdateStatus) {
    const config = yield* readConfig();
    const current = yield* Ref.get(stateRef);
    const now = yield* Clock.currentTimeMillis;
    if (config?.stagedUpdaterVersion === 1) {
      yield* refreshUpstream(config, now);
      return yield* publishIfChanged(yield* staged(config, yield* stateForConfig(config)), current);
    }
    let status: ForkUpdateStatus | null = observed ?? (yield* readStatus());
    const rebuildSource = yield* Ref.get(rebuildSourceRef);
    const detachedStartedAt = yield* Ref.get(detachedRebuildStartedAtRef);
    if (
      Option.isSome(rebuildSource) &&
      rebuildSource.value === "detached" &&
      Option.isSome(detachedStartedAt) &&
      status !== null &&
      (status.startedAt * 1000 < detachedStartedAt.value - 5_000 ||
        (status.runId === previousLaunchStatus?.runId &&
          status.startedAt === previousLaunchStatus.startedAt &&
          status.cancelToken === previousLaunchStatus.cancelToken))
    ) {
      status = null;
    }
    if (status?.result === "running") {
      if (!forkUpdateProcessAlive(status.pid)) {
        return yield* publishIfChanged(
          {
            ...current,
            enabled: true,
            phase: "error",
            error: "Update stopped unexpectedly",
            progress: null,
          },
          current,
        );
      }
      yield* Ref.set(rebuildSourceRef, Option.some("status"));
      return yield* publishIfChanged(
        {
          ...current,
          enabled: true,
          phase: "rebuilding",
          branch: "fork/live",
          error: null,
          progress: progressFor(status, now),
        },
        current,
      );
    }
    if (status?.result === "cancelled" && current.phase === "rebuilding") {
      yield* Ref.set(detachedRebuildStartedAtRef, Option.none());
      yield* Ref.set(rebuildSourceRef, Option.none());
      return yield* publish({ ...current, phase: "ready", error: null, progress: null });
    }
    if (status?.result === "failed") {
      return yield* publishIfChanged(
        {
          ...current,
          enabled: true,
          phase: "error",
          error: status.detail ?? status.error ?? "Fork update failed",
          progress: null,
        },
        current,
      );
    }
    if (current.phase === "rebuilding") {
      if (Option.isSome(rebuildSource) && rebuildSource.value === "command") return current;
      if (Option.isSome(rebuildSource) && rebuildSource.value === "detached") {
        if (Option.isSome(detachedStartedAt)) {
          const statusMatchesLaunch =
            status !== null && status.startedAt * 1000 >= detachedStartedAt.value - 5_000;
          if (!statusMatchesLaunch) {
            if (now - detachedStartedAt.value > detachedRebuildStartTimeoutMillis) {
              yield* Ref.set(detachedRebuildStartedAtRef, Option.none());
              yield* Ref.set(rebuildSourceRef, Option.none());
              return yield* publish({
                ...current,
                phase: "error",
                error: detachedRebuildStartTimeoutError,
                progress: null,
              });
            }
            return current;
          }
        }
      }
      yield* Ref.set(detachedRebuildStartedAtRef, Option.none());
      yield* Ref.set(rebuildSourceRef, Option.none());
    }
    if (config && current.phase !== "rebuilding") yield* refreshUpstream(config, now);
    const override = parsePreviewOverride();
    if (override !== null) {
      return yield* publish({
        ...current,
        enabled: true,
        phase: override,
        aheadCount: NonNegativeInt.make(override === "ready" ? 2 : 0),
        upstreamCount: NonNegativeInt.make(override === "ready" ? 12 : 0),
        error: null,
        progress: null,
      });
    }
    if (config) {
      const next = yield* stateForConfig(config);
      return yield* publishIfChanged(next, current);
    }
    if (!repoRoot || !runningSha) {
      return current;
    }
    const branch = yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const headSha = yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "HEAD"]);
    let aheadCount = 0;
    if (headSha && headSha !== runningSha) {
      const countRaw = yield* runGit(spawnerOpt, repoRoot, [
        "rev-list",
        "--count",
        `${runningSha}..${headSha}`,
      ]);
      const parsed = countRaw ? Number.parseInt(countRaw, 10) : 1;
      aheadCount = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    }
    const next: ForkUpdaterState = {
      enabled: true,
      phase: aheadCount > 0 ? "ready" : "idle",
      branch: branch ?? current.branch,
      runningSha,
      headSha: headSha ?? current.headSha,
      aheadCount: NonNegativeInt.make(aheadCount),
      upstreamCount: NonNegativeInt.make(0),
      error: null,
      progress: null,
    };
    return yield* publishIfChanged(next, current);
  });

  const restart: ForkUpdaterService["Service"]["restart"] = Effect.fnUntraced(function* (
    input = {},
  ) {
    const current = yield* Ref.get(stateRef);
    const config = yield* readConfig();
    if (config?.stagedUpdaterVersion === 1) {
      return yield* publishIfChanged(
        yield* staged(config, yield* stateForConfig(config), input),
        current,
      );
    }
    if (input.stagedAction !== undefined || input.runId !== undefined) {
      return yield* new ForkUpdaterError({
        operation: "restart",
        cause: "Staged updater is not configured",
      });
    }
    if (current.phase === "rebuilding") return current;
    const rebuilding: ForkUpdaterState = {
      ...current,
      enabled: true,
      phase: "rebuilding",
      error: null,
      progress: null,
    };
    yield* publish(rebuilding);

    if (config) {
      const configuredRepoRoot = yield* runGit(spawnerOpt, config.repoDir, [
        "rev-parse",
        "--show-toplevel",
      ]);
      if (!configuredRepoRoot || Option.isNone(spawnerOpt)) {
        return yield* publish({
          ...rebuilding,
          phase: "error",
          error: "Fork rebuild failed to start: configured repository is unavailable",
        });
      }
      const rebuildCommand =
        input.fetchUpstream === true ? config.upstreamRebuildCommand : config.rebuildCommand;
      if (rebuildCommand === undefined) {
        return yield* publish({
          ...rebuilding,
          phase: "error",
          error: "Fork rebuild with upstream isn't configured",
          progress: null,
        });
      }
      previousLaunchStatus = yield* readStatus();
      yield* Ref.set(detachedRebuildStartedAtRef, Option.some(yield* Clock.currentTimeMillis));
      yield* Ref.set(rebuildSourceRef, Option.some("detached"));
      const spawnError = yield* spawnerOpt.value
        .exitCode(
          ChildProcess.make(
            "/bin/bash",
            [
              "-c",
              'set -m; nohup /bin/zsh -lc "$1" </dev/null >/dev/null 2>&1 & disown',
              "fork-updater",
              rebuildCommand,
            ],
            { cwd: configuredRepoRoot },
          ),
        )
        .pipe(
          Effect.match({
            onFailure: (error) => error.message,
            onSuccess: (exitCode) =>
              exitCode === 0 ? null : `detached launcher exited with code ${exitCode}`,
          }),
        );
      if (spawnError !== null) {
        yield* Ref.set(detachedRebuildStartedAtRef, Option.none());
        yield* Ref.set(rebuildSourceRef, Option.none());
        return yield* publish({
          ...rebuilding,
          phase: "error",
          error: `Fork rebuild failed to start: ${spawnError}`,
        });
      }
      return rebuilding;
    }

    const rebuildCmd = readRebuildCommand();
    if (rebuildCmd && repoRoot && Option.isSome(spawnerOpt)) {
      const spawner = spawnerOpt.value;
      yield* Ref.set(rebuildSourceRef, Option.some("command"));
      yield* Effect.forkDetach(
        spawner.string(ChildProcess.make("zsh", ["-lc", rebuildCmd], { cwd: repoRoot })).pipe(
          Effect.tap(() =>
            publish({
              ...rebuilding,
              phase: "idle",
              runningSha: rebuilding.headSha,
              aheadCount: NonNegativeInt.make(0),
            }),
          ),
          Effect.catchCause((cause) =>
            publish({
              ...rebuilding,
              phase: "error",
              error: `Fork rebuild failed: ${String(cause)}`,
            }),
          ),
        ),
      );
    }
    return rebuilding;
  });

  const cancel = Effect.fnUntraced(function* (runId: string) {
    const current = yield* Ref.get(stateRef);
    if (current.phase !== "rebuilding" || current.progress?.cancellableRunId !== runId)
      return current;
    const status = yield* readStatus();
    if (!status || cancellableRunId(status) !== runId) return yield* check();
    const gate = `${yield* forkUpdateStatusPath}.cancel-${runId}`;
    // The runner removes .open before install. Only one side can claim it.
    yield* fileSystem
      .rename(`${gate}.open`, `${gate}.requested`)
      .pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(new ForkUpdaterError({ operation: "cancel", cause })),
        ),
      );
    return yield* check();
  });

  const subscribe: ForkUpdaterService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const live = Stream.fromSubscription(yield* PubSub.subscribe(updates));
        const current = yield* Ref.get(stateRef);
        return Stream.concat(Stream.make(current), live);
      }),
    );

  if (initialState.enabled) {
    yield* scheduler.register("fork-updater", lock(check()).pipe(Effect.asVoid));
    // Native and in-app requests both complete through the runner's terminal status.
    yield* forkParked(
      Effect.sleep("500 millis").pipe(
        Effect.andThen(
          lock(
            Effect.gen(function* () {
              if ((yield* Ref.get(stateRef)).phase !== "rebuilding") return;
              const observed = yield* readStatus();
              if (observed) yield* check(observed);
            }),
          ),
        ),
        Effect.forever,
      ),
    );
  }

  return ForkUpdaterService.of({
    subscribe,
    check: Effect.fn("ForkUpdaterService.check")(() => lock(check())),
    cancel: Effect.fn("ForkUpdaterService.cancel")((runId: string) => lock(cancel(runId))),
    restart: Effect.fn("ForkUpdaterService.restart")((input?: ForkUpdaterRestartInput) =>
      lock(restart(input)),
    ),
  });
});

export const layer = Layer.effect(ForkUpdaterService, make);
