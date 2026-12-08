import {
  ForkUpdaterError,
  NonNegativeInt,
  type ForkUpdaterPhase,
  type ForkUpdaterState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Scheduler from "../scheduling/Scheduler.ts";

function runGit(
  spawnerOpt: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string | null> {
  if (Option.isNone(spawnerOpt)) return Effect.succeed(null);
  return spawnerOpt.value.string(ChildProcess.make("git", [...args], { cwd })).pipe(
    Effect.timeout(Duration.seconds(3)),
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

export class ForkUpdaterService extends Context.Service<
  ForkUpdaterService,
  {
    readonly subscribe: () => Stream.Stream<ForkUpdaterState, ForkUpdaterError>;
    readonly check: () => Effect.Effect<ForkUpdaterState, ForkUpdaterError>;
    readonly restart: () => Effect.Effect<ForkUpdaterState, ForkUpdaterError>;
  }
>()("t3/forkUpdater/ForkUpdaterService") {}

const make = Effect.gen(function* () {
  const scheduler = yield* Scheduler.Scheduler;
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const updates = yield* PubSub.unbounded<ForkUpdaterState>();

  const configuredRepoDir = readConfiguredRepoDir();
  const repoRoot = yield* runGit(spawnerOpt, configuredRepoDir, ["rev-parse", "--show-toplevel"]);
  const initialBranch = repoRoot
    ? yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
    : null;
  const runningSha = repoRoot ? yield* runGit(spawnerOpt, repoRoot, ["rev-parse", "HEAD"]) : null;
  const previewPhase = parsePreviewOverride();
  const enabled = repoRoot !== null || previewPhase !== null;

  const initialState: ForkUpdaterState = {
    enabled,
    phase: previewPhase ?? "idle",
    branch: initialBranch,
    runningSha,
    headSha: runningSha,
    aheadCount: NonNegativeInt.make(previewPhase === "ready" ? 2 : 0),
    error: null,
  };

  const stateRef = yield* Ref.make<ForkUpdaterState>(initialState);

  const publish = Effect.fnUntraced(function* (next: ForkUpdaterState) {
    yield* Ref.set(stateRef, next);
    yield* PubSub.publish(updates, next);
    return next;
  });

  const check: ForkUpdaterService["Service"]["check"] = Effect.fn("ForkUpdaterService.check")(
    function* () {
      const current = yield* Ref.get(stateRef);
      if (current.phase === "rebuilding") return current;
      const override = parsePreviewOverride();
      if (override !== null) {
        return yield* publish({
          ...current,
          enabled: true,
          phase: override,
          aheadCount: NonNegativeInt.make(override === "ready" ? 2 : 0),
          error: null,
        });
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
        error: null,
      };
      if (
        next.phase !== current.phase ||
        next.headSha !== current.headSha ||
        next.aheadCount !== current.aheadCount ||
        next.branch !== current.branch
      ) {
        return yield* publish(next);
      }
      return next;
    },
  );

  const restart: ForkUpdaterService["Service"]["restart"] = Effect.fn("ForkUpdaterService.restart")(
    function* () {
      const current = yield* Ref.get(stateRef);
      if (current.phase === "rebuilding") return current;
      const rebuilding: ForkUpdaterState = {
        ...current,
        enabled: true,
        phase: "rebuilding",
        error: null,
      };
      yield* publish(rebuilding);

      const rebuildCmd = readRebuildCommand();
      if (rebuildCmd && repoRoot && Option.isSome(spawnerOpt)) {
        const spawner = spawnerOpt.value;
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
    },
  );

  const subscribe: ForkUpdaterService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const live = Stream.fromPubSub(updates);
        const current = yield* Ref.get(stateRef);
        return Stream.concat(Stream.make(current), live);
      }),
    );

  if (enabled) {
    yield* scheduler.register("fork-updater", check().pipe(Effect.asVoid));
  }

  return ForkUpdaterService.of({
    subscribe,
    check,
    restart,
  });
});

export const layer = Layer.effect(ForkUpdaterService, make);
