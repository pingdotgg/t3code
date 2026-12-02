import {
  LABSERVANT_SNAPSHOT_MIGRATION_NAMES,
  LABSERVANT_SOURCE_TARGET,
  type LabServantAction,
  type LabServantActionResult,
  type LabServantActionTag,
  type LabServantCapabilities,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantError,
  type LabServantHealthSummary,
  type LabServantJobSummary,
  type LabServantOutputEvent,
  type LabServantOutputTarget,
  type LabServantQuery,
  type LabServantQueryResult,
  LabServantRefusal,
  LabServantRefusalReason,
  type LabServantSnapshot,
  type LabServantSourceState,
  type LabServantUpdate,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as LabServantCommitTests from "./LabServantCommitTests.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantGitActions from "./LabServantGitActions.ts";
import * as LabServantHealth from "./LabServantHealth.ts";
import * as LabServantHost from "./LabServantHost.ts";
import * as LabServantImport from "./LabServantImport.ts";
import * as LabServantInventory from "./LabServantInventory.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantLogs from "./LabServantLogs.ts";
import * as LabServantMaintenance from "./LabServantMaintenance.ts";
import * as LabServantMonitor from "./LabServantMonitor.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantSource from "./LabServantSource.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { commandArgs, destructiveArtisan, destructiveComposer } from "./lib/args.ts";

// ── Callers and approval ─────────────────────────────────────────────────────

/** What an agent's client is asked before a destructive action (A6). */
export interface LabServantApprovalRequest {
  readonly key: "labservant-destructive";
  readonly action: LabServantActionTag;
  readonly environmentId: string;
  readonly environmentName: string;
  /** New for every call, so a session-wide grant never matches a later call. */
  readonly nonce: string;
  readonly message: string;
}

export type LabServantApprovalAnswer = "accepted" | "declined" | "unavailable";

/**
 * Who asks. The page is the only destructive path until a trusted approval exists
 * for others: outside clients (the CLI) are refused (A1), agents need `approve`.
 */
export type LabServantCaller =
  | { readonly _tag: "web" }
  | {
      readonly _tag: "agent";
      readonly threadId: string;
      /** Supplied by the MCP host when the client can show an approval; absent refuses. */
      readonly approve?: (
        request: LabServantApprovalRequest,
      ) => Effect.Effect<LabServantApprovalAnswer>;
    }
  | { readonly _tag: "client"; readonly fullAccess: boolean };

const DESTRUCTIVE_LABELS: Partial<Record<LabServantActionTag, string>> = {
  "environment.remove": "Remove the checkout and databases of",
  "environment.resetTests": "Rebuild the test database of",
  "environment.switchClient": "Replace the application database of",
  artisan: "Run a data-discarding artisan command in",
  composer: "Run a data-rewriting composer script in",
};

/** Actions that discard data; they need the exact name and, for others than the page, approval. */
function destructiveTarget(
  action: LabServantAction,
): { readonly target: string; readonly confirm: string | undefined } | undefined {
  switch (action._tag) {
    case "environment.remove":
    case "environment.resetTests":
    case "environment.switchClient":
      return { target: action.environmentId, confirm: action.confirm };
    case "artisan":
      return destructiveArtisan(commandArgs(action.args))
        ? { target: action.target, confirm: action.confirm }
        : undefined;
    case "composer":
      return destructiveComposer(commandArgs(action.script))
        ? { target: action.target, confirm: action.confirm }
        : undefined;
    default:
      return undefined;
  }
}

// ── Wire records ─────────────────────────────────────────────────────────────

const RECENT_JOBS = 50;

/** Herd serves a linked checkout at its name under `.test`. */
const siteUrlOf = (env: { readonly linked: boolean; readonly name: string }) =>
  env.linked ? `https://${env.name}.test` : null;

function normalizeSiteUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.pathname === "/" && parsed.search === "" && parsed.hash === ""
      ? parsed.origin
      : parsed.href;
  } catch {
    return null;
  }
}

// Quarantine reasons come from the state file, which import may also write.
const isRefusalReason = Schema.is(LabServantRefusalReason);

const isActiveJob = (job: LabServantStore.StoredJob) =>
  job.status === "running" || job.status === "queued";

/** Active jobs plus the newest finished ones, in creation order. */
function jobWindow(
  jobs: ReadonlyArray<LabServantStore.StoredJob>,
): ReadonlyArray<LabServantStore.StoredJob> {
  const recent = new Set(jobs.filter((job) => !isActiveJob(job)).slice(-RECENT_JOBS));
  return jobs.filter((job) => isActiveJob(job) || recent.has(job));
}

const importNeededFor = (state: LabServantStore.LabServantState) =>
  state.environments.length === 0 && state.importedFrom === undefined;

/** Keeps snapshots within budget; `environment_health` and the CLI show every name. */
const snapshotHealth = (health: LabServantHealthSummary): LabServantHealthSummary =>
  health.unknownNames.length <= LABSERVANT_SNAPSHOT_MIGRATION_NAMES
    ? health
    : {
        ...health,
        unknownNames: health.unknownNames.slice(0, LABSERVANT_SNAPSHOT_MIGRATION_NAMES),
      };

// ── Service ──────────────────────────────────────────────────────────────────

export class LabServant extends Context.Service<
  LabServant,
  {
    readonly snapshot: Effect.Effect<LabServantSnapshot>;
    /** A snapshot first, then changed records only, at most every 250 ms. */
    readonly changes: Stream.Stream<LabServantUpdate>;
    readonly output: (
      target: LabServantOutputTarget,
    ) => Stream.Stream<LabServantOutputEvent, LabServantError>;
    /** The one place actions reach feature services; authorizes by caller first. */
    readonly act: (
      action: LabServantAction,
      caller: LabServantCaller,
    ) => Effect.Effect<LabServantActionResult, LabServantError>;
    readonly read: (
      query: LabServantQuery,
    ) => Effect.Effect<LabServantQueryResult, LabServantError>;
    /** The environment (or `"source"`) whose checkout is `workspaceRoot`, by real path. */
    readonly matchProject: (workspaceRoot: string) => Effect.Effect<Option.Option<string>>;
  }
>()("t3/labservant/LabServant") {}

type EnabledResolved = Extract<LabServantSettings.ResolvedLabServant, { readonly enabled: true }>;

type Phase =
  | { readonly _tag: "disabled" }
  | {
      readonly _tag: "problem";
      readonly resolved: EnabledResolved;
      readonly problem: string;
      readonly capabilities: LabServantCapabilities;
    }
  | {
      readonly _tag: "ready";
      readonly resolved: EnabledResolved;
      readonly context: LabServantCore.CoreContext;
      readonly capabilities: LabServantCapabilities;
      /** New folders wait for running jobs; actions are refused meanwhile (A4). */
      readonly switching: boolean;
    };

type Signal =
  | { readonly _tag: "store"; readonly change: LabServantStore.StoreChange }
  | { readonly _tag: "observed"; readonly targets: ReadonlyArray<string> }
  | { readonly _tag: "phase" }
  | { readonly _tag: "finished"; readonly job: LabServantJobSummary };

const SWITCHING_PROBLEM = "LabServant switches to the new folders when the running jobs finish.";
const UPDATE_EVERY = "250 millis";

const make = Effect.gen(function* () {
  const settings = yield* LabServantSettings.LabServantSettings;
  const store = yield* LabServantStore.LabServantStore;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const core = yield* LabServantCore.LabServantCore;
  const observations = yield* LabServantObservations.LabServantObservations;
  const monitor = yield* LabServantMonitor.LabServantMonitor;
  const environments = yield* LabServantEnvironments.LabServantEnvironments;
  const inventory = yield* LabServantInventory.LabServantInventory;
  const git = yield* LabServantGit.LabServantGit;
  const gitActions = yield* LabServantGitActions.LabServantGitActions;
  const commitTests = yield* LabServantCommitTests.LabServantCommitTests;
  const maintenance = yield* LabServantMaintenance.LabServantMaintenance;
  const health = yield* LabServantHealth.LabServantHealth;
  const logs = yield* LabServantLogs.LabServantLogs;
  const devStacks = yield* LabServantDevStacks.LabServantDevStacks;
  const sourceUpdates = yield* LabServantSource.LabServantSource;
  const host = yield* LabServantHost.LabServantHost;
  const imports = yield* LabServantImport.LabServantImport;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;

  const phaseChanges = yield* PubSub.unbounded<void>();
  let phase: Phase = { _tag: "disabled" };
  let monitorFiber: Fiber.Fiber<never> | undefined;
  let repaired = false;
  /** The folders Core is activated for; jobs running there drain before they change. */
  let activeFolders: EnabledResolved | undefined;

  const setPhase = (next: Phase) =>
    Effect.suspend(() => {
      phase = next;
      return PubSub.publish(phaseChanges, undefined);
    });

  const stopMonitor = Effect.suspend(() => {
    const fiber = monitorFiber;
    monitorFiber = undefined;
    return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
  });

  const startMonitor = Effect.suspend(() =>
    monitorFiber !== undefined
      ? Effect.void
      : monitor.run.pipe(
          Effect.forkIn(scope),
          Effect.tap((fiber) =>
            Effect.sync(() => {
              monitorFiber = fiber;
            }),
          ),
          Effect.asVoid,
        ),
  );

  // Repairs act on databases and checkouts: only on records that pass validation right before (A2).
  const guardedRepair = (
    env: LabServantStore.StoredEnvironment,
    name: string,
    repair: Effect.Effect<unknown, LabServantError>,
  ) =>
    core.validateRecord(env).pipe(
      Effect.andThen(repair),
      Effect.catchCause((cause) =>
        Effect.logWarning(`LabServant could not ${name} in ${env.name}`, cause),
      ),
    );

  const runRepairs = Effect.gen(function* () {
    const state = yield* store.read;
    const candidates = (wanted: (env: LabServantStore.StoredEnvironment) => boolean) =>
      state.environments.filter(
        (env) => env.status !== "removed" && env.quarantine === undefined && wanted(env),
      );
    for (const env of candidates((env) => env.pendingDatabase !== undefined))
      yield* guardedRepair(
        env,
        "roll back an interrupted database swap",
        environments.repairPendingDatabase(env),
      );
    for (const env of candidates((env) => env.movingFrom !== undefined))
      yield* guardedRepair(env, "finish a database rename", environments.repairMovingFrom(env));
    for (const env of candidates(
      (env) => env.pendingReturn !== undefined && env.status === "ready",
    ))
      yield* guardedRepair(env, "return to master", commitTests.recover(env));
  }).pipe(Effect.withSpan("LabServant.runRepairs"));

  const enable = Effect.fn("LabServant.enable")(function* (resolved: EnabledResolved) {
    const previous = phase;
    // Accepted jobs keep the folders they started with, also across an off and on in between.
    if (
      activeFolders !== undefined &&
      !LabServantSettings.samePaths(activeFolders, resolved) &&
      (yield* jobs.hasActive)
    ) {
      if (previous._tag === "ready") yield* setPhase({ ...previous, switching: true });
      yield* jobs.awaitIdle;
    }
    // Decided by the folders Core still runs for, not the phase: a turn-off interrupted by
    // this change may have left part of the old folders' stacks running.
    if (activeFolders !== undefined && !LabServantSettings.samePaths(activeFolders, resolved)) {
      yield* stopMonitor;
      yield* devStacks.close;
      yield* observations.clear;
    }
    const capabilities = yield* settings.capabilities;
    const problem = (text: string) =>
      setPhase({ _tag: "problem", resolved, problem: text, capabilities });
    if (yield* store.lsManagerRunning) {
      yield* stopMonitor;
      return yield* problem(new LabServantRefusal({ reason: "ls-manager-running" }).message);
    }
    // The state folder doesn't depend on the checkout folders: holding it first lets the
    // page offer the LS Manager import, which fills those folders in, before they are set.
    const acquired = yield* store.acquire.pipe(Effect.exit);
    if (Exit.isFailure(acquired)) {
      yield* stopMonitor;
      const failure = Option.getOrUndefined(Exit.findErrorOption(acquired));
      return yield* problem(failure?.message ?? "LabServant couldn't read its state.");
    }
    const activated = yield* core.activate(resolved).pipe(Effect.exit);
    if (Exit.isFailure(activated)) {
      yield* stopMonitor;
      const failure = Option.getOrUndefined(Exit.findErrorOption(activated));
      return yield* problem(failure?.message ?? "LabServant couldn't start.");
    }
    if (!repaired) {
      repaired = true;
      yield* runRepairs;
    }
    activeFolders = resolved;
    yield* devStacks.open;
    yield* setPhase({
      _tag: "ready",
      resolved,
      context: activated.value,
      capabilities,
      switching: false,
    });
    yield* startMonitor;
  });

  const disable = Effect.gen(function* () {
    // New work is refused at once; accepted jobs finish with the checkout context they had.
    yield* setPhase({ _tag: "disabled" });
    yield* stopMonitor;
    // A stack left running would show as stopped after turning on again, out of reach. Closing
    // also refuses the starts finishing jobs schedule while they drain.
    yield* devStacks.close;
    yield* observations.clear;
    yield* jobs.awaitIdle;
    yield* core.deactivate;
    activeFolders = undefined;
  });

  const apply = (resolved: LabServantSettings.ResolvedLabServant): Effect.Effect<void> =>
    resolved.enabled
      ? enable(resolved).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) => Effect.logWarning("LabServant could not start", cause)),
        )
      : disable;

  const ready = Effect.suspend(() => {
    switch (phase._tag) {
      case "disabled":
        return Effect.fail(new LabServantRefusal({ reason: "disabled" }));
      case "problem":
        return Effect.fail(new LabServantRefusal({ reason: "not-configured" }));
      case "ready":
        return phase.switching
          ? Effect.fail(new LabServantRefusal({ reason: "paths-changing" }))
          : Effect.succeed(phase);
    }
  });

  const enabledOnly = Effect.suspend(() =>
    phase._tag === "disabled"
      ? Effect.fail(new LabServantRefusal({ reason: "disabled" }))
      : Effect.void,
  );

  // ── Snapshot ──

  const toEnvironment = Effect.fn("LabServant.toEnvironment")(function* (
    env: LabServantStore.StoredEnvironment,
    state: LabServantStore.LabServantState,
    observed: ReadonlyMap<string, LabServantObservations.Observation>,
  ) {
    const seen = observed.get(env.id) ?? {};
    const activeJob = state.jobs.find((job) => job.environmentId === env.id && isActiveJob(job));
    const recovery =
      env.quarantine !== undefined
        ? {
            action: "inspect" as const,
            reason: new LabServantRefusal({
              reason: isRefusalReason(env.quarantine.reason)
                ? env.quarantine.reason
                : "redirected-path",
            }).message,
          }
        : env.status === "failed"
          ? yield* environments.recovery(env)
          : undefined;
    return {
      id: env.id,
      name: env.name,
      path: env.path,
      client: env.client,
      status: env.status === "removed" ? "removing" : env.status,
      createdAt: env.createdAt,
      linked: env.linked,
      siteUrl: siteUrlOf(env),
      database: env.database,
      testDatabase: env.testDatabase,
      otherOwnedDatabases: env.ownedDatabases.filter(
        (name) => name !== env.database && name !== env.testDatabase,
      ),
      cloneProfile: env.cloneProfile ?? "development",
      pinned: env.pinned === true,
      notes: env.notes ?? "",
      ...(env.setupBranch === undefined ? {} : { setupBranch: env.setupBranch }),
      ...(env.pendingReturn === undefined
        ? {}
        : {
            pendingReturn: {
              commit: env.pendingReturn.commit,
              rebuildTests: env.pendingReturn.rebuildTests,
            },
          }),
      ...(recovery === undefined ? {} : { recovery }),
      ...(seen.git === undefined ? {} : { git: seen.git }),
      ...(seen.health === undefined ? {} : { health: snapshotHealth(seen.health) }),
      ...(seen.dev === undefined ? {} : { dev: seen.dev }),
      ...(activeJob === undefined ? {} : { activeJobId: activeJob.id }),
    } satisfies LabServantEnvironment;
  });

  const sourceState = (
    resolved: EnabledResolved,
    context: LabServantCore.CoreContext | undefined,
    state: LabServantStore.LabServantState | undefined,
    observed: ReadonlyMap<string, LabServantObservations.Observation>,
  ): LabServantSourceState => {
    const seen = observed.get("source") ?? {};
    return {
      path: resolved.sourcePath,
      ready: state !== undefined && state.sourceReady !== false,
      siteUrl: normalizeSiteUrl(context?.sourceEnv.APP_URL),
      ...(seen.git === undefined ? {} : { git: seen.git }),
      ...(seen.health === undefined ? {} : { health: snapshotHealth(seen.health) }),
    };
  };

  const buildSnapshot: Effect.Effect<LabServantSnapshot> = Effect.gen(function* () {
    const current = phase;
    if (current._tag === "disabled") return { enabled: false as const };
    const observed = yield* observations.all;
    if (current._tag === "problem")
      return {
        enabled: true as const,
        configured: { ok: false, problem: current.problem },
        capabilities: current.capabilities,
        importNeeded: yield* store.read.pipe(
          Effect.map(importNeededFor),
          Effect.orElseSucceed(() => false),
        ),
        source: sourceState(current.resolved, undefined, undefined, observed),
        environments: [],
        jobs: [],
        tasks: maintenance.tasks,
      } satisfies LabServantEnabledSnapshot;
    const state = yield* store.read.pipe(Effect.orDie);
    return {
      enabled: true as const,
      configured: current.switching ? { ok: false, problem: SWITCHING_PROBLEM } : { ok: true },
      capabilities: current.capabilities,
      importNeeded: importNeededFor(state),
      source: sourceState(current.resolved, current.context, state, observed),
      environments: yield* Effect.forEach(
        state.environments.filter((env) => env.status !== "removed"),
        (env) => toEnvironment(env, state, observed),
      ),
      jobs: jobWindow(state.jobs).map(LabServantJobs.toJobSummary),
      tasks: maintenance.tasks,
    } satisfies LabServantEnabledSnapshot;
  }).pipe(Effect.withSpan("LabServant.snapshot"));

  // ── Live updates ──

  const changes: Stream.Stream<LabServantUpdate> = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe to everything before the first snapshot so nothing falls between.
      const storeChanges = yield* store.subscribeChanges;
      const observed = yield* observations.subscribeChanges;
      const phases = yield* PubSub.subscribe(phaseChanges);
      const finished = yield* jobs.subscribeFinished;
      const first = yield* buildSnapshot;
      let sentJobs = new Set(first.enabled ? first.jobs.map((job) => job.id) : []);
      let sentImportNeeded = first.enabled ? first.importNeeded : false;

      const fromSnapshot = (snapshot: LabServantSnapshot): LabServantUpdate => {
        sentJobs = new Set(snapshot.enabled ? snapshot.jobs.map((job) => job.id) : []);
        sentImportNeeded = snapshot.enabled ? snapshot.importNeeded : false;
        return { _tag: "snapshot", snapshot };
      };

      const toUpdates = Effect.fn("LabServant.toUpdates")(function* (batch: ReadonlyArray<Signal>) {
        const updates: LabServantUpdate[] = [];
        const finishedJobs = batch.flatMap((signal) =>
          signal._tag === "finished" ? [signal.job] : [],
        );
        if (batch.some((signal) => signal._tag === "phase")) {
          updates.push(fromSnapshot(yield* buildSnapshot));
        } else if (phase._tag === "ready") {
          const current = phase;
          const state = yield* store.read.pipe(Effect.orDie);
          const observedNow = yield* observations.all;
          const environmentIds = new Set<string>();
          const jobIds = new Set<string>();
          let source = false;
          for (const signal of batch) {
            if (signal._tag === "store") {
              for (const id of signal.change.environments ?? []) environmentIds.add(id);
              for (const id of signal.change.jobs ?? []) {
                jobIds.add(id);
                const job = state.jobs.find((candidate) => candidate.id === id);
                if (job !== undefined && job.environmentId !== "source")
                  environmentIds.add(job.environmentId);
              }
              if (signal.change.source === true) source = true;
            } else if (signal._tag === "observed") {
              for (const target of signal.targets)
                if (target === "source") source = true;
                else environmentIds.add(target);
            }
          }
          const changedEnvironments: LabServantEnvironment[] = [];
          const removedEnvironmentIds: string[] = [];
          for (const id of environmentIds) {
            const env = state.environments.find((candidate) => candidate.id === id);
            if (env === undefined || env.status === "removed") removedEnvironmentIds.push(id);
            else changedEnvironments.push(yield* toEnvironment(env, state, observedNow));
          }
          const window = jobWindow(state.jobs);
          const windowIds = new Set(window.map((job) => job.id));
          const changedJobs = window
            .filter((job) => jobIds.has(job.id) || !sentJobs.has(job.id))
            .map(LabServantJobs.toJobSummary);
          const removedJobIds = [...sentJobs].filter((id) => !windowIds.has(id));
          sentJobs = windowIds;
          const importNeeded = importNeededFor(state);
          const importChanged = importNeeded !== sentImportNeeded;
          sentImportNeeded = importNeeded;
          const update = {
            ...(changedEnvironments.length > 0 ? { environments: changedEnvironments } : {}),
            ...(removedEnvironmentIds.length > 0 ? { removedEnvironmentIds } : {}),
            ...(changedJobs.length > 0 ? { jobs: changedJobs } : {}),
            ...(removedJobIds.length > 0 ? { removedJobIds } : {}),
            ...(source
              ? { source: sourceState(current.resolved, current.context, state, observedNow) }
              : {}),
            ...(importChanged ? { importNeeded } : {}),
          };
          if (Object.keys(update).length > 0) updates.push({ _tag: "changes", ...update });
        }
        for (const job of finishedJobs) updates.push({ _tag: "jobFinished", job });
        return updates;
      });

      // Turning on or off replaces the snapshot and is rare, so it goes out at once.
      const phaseBatches = Stream.fromSubscription(phases).pipe(
        Stream.map((): ReadonlyArray<Signal> => [{ _tag: "phase" }]),
      );
      const recordBatches = Stream.mergeAll(
        [
          storeChanges.pipe(Stream.map((change): Signal => ({ _tag: "store", change }))),
          observed.pipe(Stream.map((targets): Signal => ({ _tag: "observed", targets }))),
          finished.pipe(Stream.map((job): Signal => ({ _tag: "finished", job }))),
        ],
        { concurrency: "unbounded" },
      ).pipe(Stream.groupedWithin(Number.MAX_SAFE_INTEGER, UPDATE_EVERY));
      const updates = Stream.merge(phaseBatches, recordBatches).pipe(
        Stream.mapEffect(toUpdates),
        Stream.flattenIterable,
      );
      return Stream.concat(Stream.make(fromSnapshot(first)), updates);
    }),
  );

  // ── Actions ──

  const authorize = Effect.fn("LabServant.authorize")(function* (
    action: LabServantAction,
    caller: LabServantCaller,
  ) {
    if (caller._tag === "client" && !caller.fullAccess)
      return yield* new LabServantRefusal({ reason: "approval-unavailable" });
    if (action._tag === "import" && caller._tag === "agent")
      return yield* new LabServantRefusal({ reason: "approval-unavailable" });
    const destructive = yield* Effect.try({
      try: () => destructiveTarget(action),
      catch: (error) => error as LabServantRefusal,
    });
    if (destructive === undefined) return;
    const environmentName =
      destructive.target === LABSERVANT_SOURCE_TARGET
        ? "labservant"
        : (yield* core.environment(destructive.target)).name;
    // The server can't tell a person at the CLI from an agent's shell, so no name helps (A1).
    if (caller._tag === "client")
      return yield* new LabServantRefusal({ reason: "approval-unavailable", environmentName });
    if (destructive.confirm !== environmentName)
      return yield* new LabServantRefusal({ reason: "confirm-mismatch", environmentName });
    if (caller._tag === "web") return;
    if (caller.approve === undefined)
      return yield* new LabServantRefusal({ reason: "approval-unavailable", environmentName });
    const nonce = yield* random.uuidV4();
    const answer = yield* caller.approve({
      key: "labservant-destructive",
      action: action._tag,
      environmentId: destructive.target,
      environmentName,
      nonce,
      message: `${DESTRUCTIVE_LABELS[action._tag] ?? "Change"} ${environmentName} (request ${nonce.slice(0, 4)})`,
    });
    if (answer === "declined")
      return yield* new LabServantRefusal({ reason: "approval-declined", environmentName });
    if (answer === "unavailable")
      return yield* new LabServantRefusal({ reason: "approval-unavailable", environmentName });
  });

  const job = (effect: Effect.Effect<LabServantJobSummary, LabServantError>) =>
    effect.pipe(Effect.map((summary): LabServantActionResult => ({ _tag: "job", job: summary })));
  const done = (effect: Effect.Effect<unknown, LabServantError>) =>
    effect.pipe(Effect.as<LabServantActionResult>({ _tag: "done" }));

  const refreshHealth = (target: string) =>
    health.check(target).pipe(
      Effect.tap((summary) => observations.set(target, { health: summary })),
      Effect.map((summary): LabServantActionResult => ({ _tag: "health", health: summary })),
    );

  const setMeta = Effect.fn("LabServant.setMeta")(function* (
    action: Extract<LabServantAction, { readonly _tag: "environment.setMeta" }>,
  ) {
    const env = yield* core.environment(action.environmentId);
    yield* store
      .commit({ environments: [env.id] }, () => {
        if (action.pinned !== undefined) env.pinned = action.pinned;
        if (action.notes !== undefined) env.notes = action.notes;
      })
      .pipe(
        Effect.catchTags({
          LabServantStoreError: () =>
            Effect.fail(new LabServantRefusal({ reason: "state-not-saved" })),
        }),
      );
  });

  const dispatch = (
    action: LabServantAction,
  ): Effect.Effect<LabServantActionResult, LabServantError> => {
    switch (action._tag) {
      case "environment.create":
        return job(environments.create(action));
      case "environment.resume":
        return job(environments.resume(action.environmentId));
      case "environment.remove":
        return job(environments.remove(action.environmentId, action.confirm));
      case "environment.resetTests":
        return job(environments.resetTests(action.environmentId, action.confirm));
      case "environment.switchClient":
        return job(
          environments.switchClient(action.environmentId, {
            client: action.client,
            confirm: action.confirm,
            ...(action.profile === undefined ? {} : { profile: action.profile }),
          }),
        );
      case "environment.stableDatabase":
        return job(environments.stableDatabase(action.environmentId));
      case "environment.routine":
        return job(maintenance.routine(action.target, action.routine));
      case "environment.setMeta":
        return done(setMeta(action));
      case "environment.syncEnv":
        return done(maintenance.syncEnv(action.target));
      case "environment.setToggle":
        return done(maintenance.setToggle(action.target, action.name, action.enabled));
      case "git": {
        const { environmentId, op, ...rest } = action;
        return op === "master"
          ? job(
              commitTests.backToMaster(
                environmentId,
                rest.migrate === undefined ? {} : { migrate: rest.migrate },
              ),
            )
          : job(gitActions.run(environmentId, { op, ...rest }));
      }
      case "test":
        return job(
          maintenance.test(action.target, {
            ...(action.filter === undefined ? {} : { filter: action.filter }),
            ...(action.path === undefined ? {} : { path: action.path }),
          }),
        );
      case "testCommit": {
        const { environmentId, _tag: _, ...input } = action;
        return job(commitTests.run(environmentId, input));
      }
      case "task":
        return job(maintenance.runTask(action.target, action.taskId));
      case "artisan":
        return job(
          maintenance.artisan(action.target, {
            args: action.args,
            ...(action.confirm === undefined ? {} : { confirm: action.confirm }),
          }),
        );
      case "composer":
        return job(
          maintenance.composer(action.target, {
            script: action.script,
            ...(action.confirm === undefined ? {} : { confirm: action.confirm }),
          }),
        );
      case "dev":
        return done(
          action.op === "start"
            ? devStacks.start(action.environmentId)
            : action.op === "stop"
              ? devStacks.stop(action.environmentId)
              : devStacks.restart(action.environmentId),
        );
      case "dev.stopExternal":
        return done(devStacks.stopExternal(action.environmentId, action.pid));
      case "logs.clear":
        return done(logs.clear(action.target, action.file));
      case "loginLink":
        return maintenance
          .loginLink(action.target)
          .pipe(Effect.map((url): LabServantActionResult => ({ _tag: "url", url })));
      case "openOnHost":
        return done(host.open(action.target, action.app));
      case "openInBrowser":
        return done(
          (action.login
            ? maintenance.loginLink(action.target)
            : action.target === LABSERVANT_SOURCE_TARGET
              ? core.context.pipe(
                  Effect.flatMap((ctx) => {
                    const url = normalizeSiteUrl(ctx.sourceEnv.APP_URL);
                    return url === null
                      ? Effect.fail(
                          new LabServantRefusal({
                            reason: "unavailable-on-machine",
                            environmentName: "labservant",
                            detail: "The source checkout has no site URL in .env.",
                          }),
                        )
                      : Effect.succeed(url);
                  }),
                )
              : core.environment(action.target).pipe(
                  Effect.flatMap((env) => {
                    const url = siteUrlOf(env);
                    return url === null
                      ? Effect.fail(
                          new LabServantRefusal({
                            reason: "unavailable-on-machine",
                            environmentName: env.name,
                            detail: `${env.name} has no site.`,
                          }),
                        )
                      : Effect.succeed(url);
                  }),
                )
          ).pipe(Effect.flatMap(host.browse)),
        );
      case "source.update":
        return job(sourceUpdates.update);
      case "health.refresh":
        return action.environmentId === undefined
          ? done(monitor.refreshAll)
          : refreshHealth(action.environmentId);
      case "job.stop":
        return job(jobs.stop(action.jobId));
      case "import":
        return store.lsManagerRunning.pipe(
          Effect.flatMap((running) =>
            running
              ? Effect.fail(new LabServantRefusal({ reason: "ls-manager-running" }))
              : imports.run(action),
          ),
          // Adopted records may carry an unfinished swap, rename or return to master.
          Effect.tap((report) => (report.imported ? runRepairs : Effect.void)),
          Effect.map((report): LabServantActionResult => ({ _tag: "import", report })),
        );
    }
  };

  const act = Effect.fn("LabServant.act")(function* (
    action: LabServantAction,
    caller: LabServantCaller,
  ) {
    yield* Effect.annotateCurrentSpan({
      "labservant.action": action._tag,
      "labservant.caller": caller._tag,
    });
    yield* ready;
    yield* authorize(action, caller);
    return yield* dispatch(action);
  });

  // ── Queries ──

  const query = (query: LabServantQuery): Effect.Effect<LabServantQueryResult, LabServantError> => {
    switch (query._tag) {
      case "job":
        return jobs
          .detail(query.jobId, query.output === undefined ? {} : { output: query.output })
          .pipe(Effect.map((detail) => ({ _tag: "job" as const, job: detail })));
      case "gitDetails":
        return core.workingPath(query.target, { allowBusy: true }).pipe(
          Effect.flatMap(({ path }) =>
            Effect.all([git.commits(path, 20), git.changes(path)], { concurrency: 2 }),
          ),
          Effect.map(([commits, fileChanges]) => ({
            _tag: "gitDetails" as const,
            commits,
            changes: fileChanges,
          })),
        );
      case "branches":
        return git
          .branches({
            ...(query.search === undefined ? {} : { search: query.search }),
            ...(query.refresh === undefined ? {} : { refresh: query.refresh }),
          })
          .pipe(Effect.map((result) => ({ _tag: "branches" as const, ...result })));
      case "clients":
        return inventory.collect().pipe(
          Effect.map((value) => ({
            _tag: "clients" as const,
            clients: value.clients,
            freeBytes: value.freeBytes,
          })),
        );
      case "logs.list":
        return logs
          .list(query.target)
          .pipe(Effect.map((files) => ({ _tag: "logs.list" as const, files })));
      case "logs.read": {
        const { target, _tag: _, ...input } = query;
        return logs.read(target, input);
      }
      case "envDrift":
        return maintenance
          .envDrift(query.target)
          .pipe(Effect.map((missing) => ({ _tag: "envDrift" as const, missing })));
      case "toggles":
        return maintenance
          .toggles(query.target)
          .pipe(Effect.map((toggles) => ({ _tag: "toggles" as const, ...toggles })));
      case "composerScripts":
        return maintenance
          .composerScripts(query.target)
          .pipe(Effect.map((scripts) => ({ _tag: "composerScripts" as const, scripts })));
      case "herd":
        return health
          .herd(query.target)
          .pipe(Effect.map((diagnostics) => ({ _tag: "herd" as const, diagnostics })));
      case "importCandidates":
        return imports
          .candidates(query.paths)
          .pipe(Effect.map((result) => ({ _tag: "importCandidates" as const, ...result })));
      case "suggestName":
        return inventory.suggestName.pipe(
          Effect.map((name) => ({ _tag: "suggestName" as const, name })),
        );
    }
  };

  const read = Effect.fn("LabServant.read")(function* (input: LabServantQuery) {
    yield* Effect.annotateCurrentSpan("labservant.query", input._tag);
    // Import candidates prefill the folders, so they work before the folders are set.
    if (input._tag === "importCandidates") yield* enabledOnly;
    else yield* ready;
    return yield* query(input);
  });

  const output = (target: LabServantOutputTarget) =>
    Stream.unwrap(
      enabledOnly.pipe(
        Effect.as(
          target._tag === "job"
            ? jobs.output(target.jobId, target.step)
            : devStacks.output(target.environmentId),
        ),
      ),
    );

  const realPath = (value: string) => fileSystem.realPath(value).pipe(Effect.option);

  const matchProject = Effect.fn("LabServant.matchProject")(function* (workspaceRoot: string) {
    const current = phase;
    if (current._tag !== "ready") return Option.none<string>();
    const real = yield* realPath(workspaceRoot);
    if (Option.isNone(real)) return Option.none<string>();
    const source = yield* realPath(current.context.sourcePath);
    if (Option.contains(source, real.value)) return Option.some("source");
    const state = yield* store.read.pipe(Effect.orDie);
    for (const env of state.environments) {
      if (env.status === "removed") continue;
      if (Option.contains(yield* realPath(env.path), real.value)) return Option.some(env.id);
    }
    return Option.none<string>();
  });

  // ── Background ──

  yield* settings.changes.pipe(
    // The newest settings win: a change while folders wait for jobs replaces the wait.
    Stream.switchMap((resolved) => Stream.fromEffect(apply(resolved))),
    Stream.runDrain,
    Effect.forkIn(scope),
  );

  const finished = yield* jobs.subscribeFinished;
  yield* finished.pipe(
    Stream.runForEach((summary) =>
      phase._tag === "ready"
        ? monitor.refreshTarget(summary.target).pipe(Effect.forkIn(scope), Effect.asVoid)
        : Effect.void,
    ),
    Effect.forkIn(scope),
  );

  return LabServant.of({
    snapshot: buildSnapshot,
    changes,
    output,
    act,
    read,
    matchProject,
  });
});

export const layer = Layer.effect(LabServant, make);
