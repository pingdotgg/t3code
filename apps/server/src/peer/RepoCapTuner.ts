import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  aggregateLandings,
  countWaitForTurn,
  type WaitForTurnCounts,
} from "@t3tools/shared/landingMetrics";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";

const STATE_FILE_NAME = "repo-cap-tuning.json";
const LANDING_RECORD_FILES = ["landings.1.jsonl", "landings.jsonl"] as const;
const GIT_COMMON_DIR_TIMEOUT_MS = 5_000;

/** One UTC day of this machine's landing-turn waits for a repository. */
export interface LandingDayWait extends WaitForTurnCounts {
  readonly date: string;
}

const RepoCapEntry = Schema.Struct({
  keys: Schema.Array(Schema.String),
  cap: Schema.Int,
  decidedDate: Schema.NullOr(Schema.String),
  /** The fewest fleet-wide free check slots sampled on `date`. */
  slots: Schema.NullOr(Schema.Struct({ date: Schema.String, min: Schema.Int })),
});
type RepoCapEntry = typeof RepoCapEntry.Type;

const RepoCapStateFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    repos: Schema.Record(Schema.String, RepoCapEntry),
  }),
);
const decodeStateFile = Schema.decodeUnknownEffect(RepoCapStateFile);
const encodeStateFile = Schema.encodeSync(RepoCapStateFile);

export interface RepoCapStepInput {
  readonly targetKeys: ReadonlyArray<string>;
  readonly workspaceRoot: string;
  /** Linked machines' landing-turn waits for this repository, any date; only yesterday's count. */
  readonly peerDays: ReadonlyArray<LandingDayWait>;
  /** Linked machines' latest cap decisions for this repository. */
  readonly peerDecisions: ReadonlyArray<RepoCapTuning.RepoCapDecision>;
  /** One complete sample of free check slots here and on all linked peers. */
  readonly fleetFreeCheckSlots: number;
}

export interface RepoCapPublication {
  readonly repoImplementationCapByRepo: Readonly<Record<string, number>>;
  readonly repoCapDecisionByRepo: Readonly<Record<string, RepoCapTuning.RepoCapDecision>>;
  readonly landingWaitForTurnByRepo: Readonly<Record<string, LandingDayWait>>;
  readonly unavailableLandingWaitRepos?: ReadonlyArray<string>;
}

/**
 * Tunes the per-repository implementation cap once per completed day from fleet landing-turn waits
 * and spare check slots. The cap survives restarts, and `T3CODE_REPO_IMPLEMENTATION_CAP` overrides it.
 */
export class RepoCapTuner extends Context.Service<
  RepoCapTuner,
  {
    readonly capFor: (targetKeys: ReadonlyArray<string>) => Effect.Effect<number>;
    /**
     * Catches up to linked machines' newer decisions, decides yesterday once, then samples today's free
     * check slots, all on one reading of the clock; answers the effective cap.
     */
    readonly stepIfDue: (input: RepoCapStepInput) => Effect.Effect<number>;
    readonly published: Effect.Effect<RepoCapPublication>;
  }
>()("t3/peer/RepoCapTuner") {}

const utcDates = Effect.gen(function* () {
  const now = yield* DateTime.now;
  return {
    today: DateTime.formatIsoDateUtc(now),
    yesterday: DateTime.formatIsoDateUtc(DateTime.subtract(now, { days: 1 })),
  };
});

const noWait = (date: string): LandingDayWait => ({ date, ...countWaitForTurn([]) });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const statePath = path.join(config.stateDir, STATE_FILE_NAME);
  const override = RepoCapTuning.parseRepoCapOverride(
    yield* Config.String(RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV).pipe(
      Config.option,
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    ),
  );
  const lock = yield* Semaphore.make(1);

  const loaded = yield* fileSystem.readFileString(statePath).pipe(
    Effect.flatMap(decodeStateFile),
    Effect.map((file) => file.repos),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed({})
        : Effect.logWarning("Repository cap tuning state is unreadable; starting over.").pipe(
            Effect.annotateLogs({ cause: cause._tag }),
            Effect.as({}),
          ),
    ),
  );
  const repos = new Map<string, RepoCapEntry>(Object.entries(loaded));
  interface Workspace {
    root: string;
    readonly keys: Set<string>;
    cached?: { readonly date: string; readonly wait: Effect.Effect<LandingDayWait | undefined> };
  }
  const workspaces = new Map<string, Workspace>();

  const persist = Effect.fn("RepoCapTuner.persist")(function* () {
    yield* writeFileStringAtomically({
      filePath: statePath,
      contents: encodeStateFile({ version: 1, repos: Object.fromEntries(repos) }),
    }).pipe(
      Effect.provide(fileContext),
      Effect.catch((cause) =>
        Effect.logWarning("Could not save repository cap tuning state.").pipe(
          Effect.annotateLogs({ cause: cause._tag }),
        ),
      ),
    );
  });

  const entryFor = (targetKeys: ReadonlyArray<string>): RepoCapEntry => {
    const primary = targetKeys[0]!;
    const stored = repos.get(primary);
    return stored === undefined
      ? {
          keys: [...targetKeys],
          cap: RepoCapTuning.initialRepoCapState.cap,
          decidedDate: null,
          slots: null,
        }
      : { ...stored, keys: [...new Set([...stored.keys, ...targetKeys])] };
  };

  const effectiveCap = (entry: RepoCapEntry | undefined): number =>
    override ??
    (entry === undefined ? RepoCapTuning.REPO_CAP_INITIAL : RepoCapTuning.clampRepoCap(entry.cap));

  const readLocalWait = Effect.fn("RepoCapTuner.readLocalWait")(function* (
    workspaceRoot: string,
    date: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "RepoCapTuner.commonDir",
      cwd: workspaceRoot,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      timeoutMs: GIT_COMMON_DIR_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    });
    const folder = path.join(commonDir.stdout.trim(), "t3-landing");
    const texts = yield* Effect.forEach(LANDING_RECORD_FILES, (name) =>
      fileSystem.readFileString(path.join(folder, name)).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      ),
    );
    const day = aggregateLandings(texts).days.find((entry) => entry.date === date);
    if (day === undefined) return noWait(date);
    return { date, ...day.waitForTurnCounts } satisfies LandingDayWait;
  });

  // Share each read, but only a successful read can stand for the whole day.
  const localWait = Effect.fn("RepoCapTuner.localWait")(function* (
    workspace: Workspace,
    yesterday: string,
  ) {
    if (workspace.cached?.date === yesterday) return yield* workspace.cached.wait;
    const wait = yield* Effect.cachedWithTTL(
      Effect.suspend(() => readLocalWait(workspace.root, yesterday)).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read local landing records for cap tuning.").pipe(
            Effect.annotateLogs({ cause: cause._tag }),
            Effect.as(undefined),
          ),
        ),
      ),
      (exit) =>
        Exit.isSuccess(exit) && exit.value !== undefined ? Duration.infinity : Duration.zero,
    );
    workspace.cached = { date: yesterday, wait };
    return yield* wait;
  });

  const capFor: RepoCapTuner["Service"]["capFor"] = (targetKeys) =>
    Effect.sync(() => {
      const primary = targetKeys[0];
      return effectiveCap(primary === undefined ? undefined : repos.get(primary));
    });

  const stepIfDue: RepoCapTuner["Service"]["stepIfDue"] = Effect.fn("RepoCapTuner.stepIfDue")(
    function* (input) {
      const primary = input.targetKeys[0];
      if (primary === undefined) return effectiveCap(undefined);
      let workspace = workspaces.get(primary);
      if (workspace) {
        workspace.root = input.workspaceRoot;
      } else {
        workspace = { root: input.workspaceRoot, keys: new Set(repos.get(primary)?.keys) };
        workspaces.set(primary, workspace);
      }
      for (const key of input.targetKeys) workspace.keys.add(key);
      const { today, yesterday } = yield* utcDates;
      const caughtUp = RepoCapTuning.adoptFleetDecision(
        entryFor(input.targetKeys),
        input.peerDecisions,
      );
      // Reading landing records runs git, so it stays outside the lock and only when yesterday is undecided.
      const local =
        caughtUp.decidedDate !== null && caughtUp.decidedDate >= yesterday
          ? noWait(yesterday)
          : yield* localWait(workspace, yesterday);
      if (local === undefined) return yield* capFor(input.targetKeys);
      const sample = Math.max(0, Math.floor(input.fleetFreeCheckSlots));
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const entry = entryFor(input.targetKeys);
          const adopted = RepoCapTuning.adoptFleetDecision(entry, input.peerDecisions);
          const yesterdayReports = [
            local,
            ...input.peerDays.filter((peer) => peer.date === yesterday),
          ];
          const reporting = yesterdayReports.filter((report) => report.count > 0).length;
          const day: RepoCapTuning.RepoCapDay = {
            date: yesterday,
            waitForTurn: RepoCapTuning.poolWaitForTurn(yesterdayReports),
            freeCheckSlots: entry.slots?.date === yesterday ? entry.slots.min : null,
          };
          // Yesterday's slot minimum is read above, before today's first sample replaces it.
          const next = RepoCapTuning.stepRepoCap(adopted, day, today);
          const slots =
            entry.slots === null || entry.slots.date !== today
              ? { date: today, min: sample }
              : { date: today, min: Math.min(entry.slots.min, sample) };
          const updated = { ...entry, cap: next.cap, decidedDate: next.decidedDate, slots };
          const changed =
            next.cap !== entry.cap ||
            next.decidedDate !== entry.decidedDate ||
            slots.date !== entry.slots?.date ||
            slots.min !== entry.slots?.min ||
            updated.keys.length !== repos.get(primary)?.keys.length;
          if (!changed) return effectiveCap(entry);
          repos.set(primary, updated);
          yield* persist();
          if (next.cap !== entry.cap) {
            yield* Effect.logInfo("Repository implementation cap stepped.").pipe(
              Effect.annotateLogs({
                repoKey: primary,
                from: entry.cap,
                to: next.cap,
                adoptedFromPeer: adopted !== entry,
                waitForTurnCount: day.waitForTurn.count,
                waitForTurnBelow10Min: day.waitForTurn.below10Min,
                machinesReporting: reporting,
                freeCheckSlots: day.freeCheckSlots,
                overridden: override !== null,
              }),
            );
          }
          return effectiveCap(updated);
        }),
      );
    },
  );

  const published: RepoCapTuner["Service"]["published"] = Effect.gen(function* () {
    const { yesterday } = yield* utcDates;
    const repoImplementationCapByRepo: Record<string, number> = {};
    const repoCapDecisionByRepo: Record<string, RepoCapTuning.RepoCapDecision> = {};
    const landingWaitForTurnByRepo: Record<string, LandingDayWait> = {};
    const unavailableLandingWaitRepos: string[] = [];
    for (const entry of repos.values()) {
      for (const key of entry.keys) {
        repoImplementationCapByRepo[key] = effectiveCap(entry);
        if (entry.decidedDate !== null) {
          repoCapDecisionByRepo[key] = {
            cap: RepoCapTuning.clampRepoCap(entry.cap),
            decidedDate: entry.decidedDate,
          };
        }
      }
    }
    for (const workspace of workspaces.values()) {
      const wait = yield* localWait(workspace, yesterday);
      for (const key of workspace.keys) {
        if (wait === undefined) unavailableLandingWaitRepos.push(key);
        else landingWaitForTurnByRepo[key] = wait;
      }
    }
    return {
      repoImplementationCapByRepo,
      repoCapDecisionByRepo,
      landingWaitForTurnByRepo,
      ...(unavailableLandingWaitRepos.length > 0 && { unavailableLandingWaitRepos }),
    };
  }).pipe(Effect.withSpan("RepoCapTuner.published"));

  return RepoCapTuner.of({ capFor, stepIfDue, published });
});

export const layer = Layer.effect(RepoCapTuner, make);
