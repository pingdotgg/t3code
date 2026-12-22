import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  repositoryGroupingKeyOf,
  resolveProjectProviderInstanceEnabled,
  ScopedThreadRef,
  ThreadHandoffError,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { Schema } from "effect";
import { getMessages, mSource, msg, part, plural } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  getClientSettings,
  isClientSettingsHydrated,
  saveClientSettingsPatch,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
  updateClientSettings,
} from "../hooks/useSettings";
import { sampleHostForAuto } from "../hooks/useLoadBalancedEnvironment";
import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { readProject, readThreadShell, readThreadShells } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { threadHandoffEnvironment } from "../state/threadHandoff";
import { environmentThreadShells } from "../state/threads";
import { cloneProjectOverSsh } from "./addProjectToMachine";
import {
  eligibleMigrationTargets,
  isAvailableForAuto,
  machineCanRunThread,
  optionLacksProject,
} from "./autoPlacementMigration.logic";
import {
  type OverloadWatch,
  pickRebalanceMove,
  threadIsWorthMoving,
  trackOverload,
} from "./autoPlacementRebalance.logic";
import {
  createAutoPlacementMigration,
  type DrainState,
  type MigrationSummary,
  type MoveOutcome,
} from "./autoPlacementMigration.queue";

/** The Auto moves this browser started, so a reload resumes them and only them. */
const DRAIN_STORAGE_KEY = "t3code:auto-placement-drain:v1";
const DrainStateSchema = Schema.Struct({
  threads: Schema.Array(ScopedThreadRef),
  machines: Schema.Array(EnvironmentId),
});
const EMPTY_DRAIN: DrainState = { threads: [], machines: [] };

const isConnected = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.connection.phase === "connected";

const machineLabel = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.label ?? environmentId;

const threadLabel = (ref: ScopedThreadRef) => readThreadShell(ref)?.title || ref.threadId;

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : null);

/** Why the server did not start a move, when it says; older servers give only a message. */
const isThreadHandoffError = Schema.is(ThreadHandoffError);
const startRefusal = (error: unknown) => (isThreadHandoffError(error) ? error.refusal : undefined);

async function readHostResources(environmentIds: ReadonlyArray<EnvironmentId>) {
  const samples = await Promise.all(
    environmentIds.map((environmentId) => sampleHostForAuto(appAtomRegistry, environmentId)),
  );
  return new Map(samples.map((sample) => [sample.environmentId, sample] as const));
}

/** Saves one machine's weight; a failed save puts the switch back, so it moves nothing later. */
async function saveWeight(environmentId: EnvironmentId, weight: number): Promise<boolean> {
  const previous = getClientSettings().loadBalancingWeights[environmentId];
  const saved = await saveClientSettingsPatch({
    loadBalancingWeights: { ...getClientSettings().loadBalancingWeights, [environmentId]: weight },
  });
  if (!saved) {
    const current = getClientSettings().loadBalancingWeights;
    if (current[environmentId] === weight) {
      const { [environmentId]: _failed, ...others } = current;
      void updateClientSettings({
        loadBalancingWeights:
          previous === undefined ? others : { ...others, [environmentId]: previous },
      });
    }
  }
  return saved;
}

async function reportSummary(sourceEnvironmentId: EnvironmentId, summary: MigrationSummary) {
  const m = await getMessages().catch(() => mSource);
  const { moving, waiting, stranded, failures } = summary;
  const lines: string[] = [];
  if (moving > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: moving },
          {
            one: part`${{ count: moving }} thread is moving to another machine.`,
            other: part`${{ count: moving }} threads are moving to other machines.`,
          },
        )}`,
      ),
    );
  }
  if (waiting > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: waiting },
          {
            one: part`${{ count: waiting }} thread moves once its turn ends.`,
            other: part`${{ count: waiting }} threads move once their turns end.`,
          },
        )}`,
      ),
    );
  }
  if (stranded > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: stranded },
          {
            one: part`${{ count: stranded }} thread stays: no other machine available for Auto can take it.`,
            other: part`${{ count: stranded }} threads stay: no other machine available for Auto can take them.`,
          },
        )}`,
      ),
    );
  }
  if (failures.length > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: failures.length },
          {
            one: part`${{ count: failures.length }} thread could not move.`,
            other: part`${{ count: failures.length }} threads could not move.`,
          },
        )}`,
      ),
      ...failures.filter((message): message is string => message !== null),
    );
  }
  if (lines.length === 0) return;
  toastManager.add(
    stackedThreadToast({
      type: stranded > 0 || failures.length > 0 ? "warning" : "success",
      title: m(msg`Moving Auto threads off ${{ machine: machineLabel(sourceEnvironmentId) }}`),
      description: lines.join("\n"),
    }),
  );
}

const readHandoffOptions = (ref: ScopedThreadRef) =>
  executeAtomQuery(
    appAtomRegistry,
    threadHandoffEnvironment.options({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId },
    }),
    { refresh: true, reportFailure: false, signal: AbortSignal.timeout(20_000) },
  );

async function listMoveTargets(ref: ScopedThreadRef) {
  const listed = await readHandoffOptions(ref);
  if (listed._tag !== "Success") {
    return { ok: false as const, message: failureMessage(squashAtomCommandFailure(listed)) };
  }
  const thread = readThreadShell(ref);
  const source = thread === null ? null : cloneableProject(thread);
  // A project shows up there before its env files do, so it counts as missing until the clone is
  // done; the move then waits for that clone.
  const value = listed.value.options.map((option): ThreadHandoffOption =>
    source !== null && runningClones.has(cloneKey(option.environmentId, source.key))
      ? {
          environmentId: option.environmentId,
          label: option.label,
          projectId: null,
          reason: option.reason,
          projectSelectionRequired: true,
        }
      : option,
  );
  return { ok: true as const, value };
}

/** The moved thread keeps its model selection, so the target needs that provider instance. */
function machineCanTakeThread(thread: EnvironmentThreadShell, option: ThreadHandoffOption) {
  if (hasUnfinishedClone(thread, option.environmentId)) return false;
  const instanceId = thread.modelSelection.instanceId;
  const driver =
    readEnvironmentProviders(thread.environmentId)?.find(
      (provider) => provider.instanceId === instanceId,
    )?.driver ?? null;
  const targetSettings = readEnvironment(option.environmentId)?.serverConfig?.settings;
  return machineCanRunThread(
    readEnvironmentProviders(option.environmentId),
    { instanceId, driver },
    (provider) =>
      targetSettings
        ? resolveProjectProviderInstanceEnabled(
            targetSettings,
            option.projectId,
            provider.instanceId,
          )
        : provider.enabled,
  );
}

/** A clone that failed once would likely fail again, so Auto leaves that machine out for a while. */
const CLONE_RETRY_AFTER_MS = 60 * 60_000;
/** The server never gives up on a clone, but a stuck one must not hold up every later move. */
const CLONE_WAIT_MS = 15 * 60_000;
/**
 * When each clone that has not fully arrived began or failed. Kept in storage, so a reload that
 * cuts off the env files, or another tab, does not take the project there for complete.
 */
const UNFINISHED_CLONES_STORAGE_KEY = "t3code:auto-placement-unfinished-clones:v1";
const UnfinishedClonesSchema = Schema.Record(Schema.String, Schema.Number);
const runningClones = new Map<string, Promise<void>>();

/** The thread's project with the key its clones share, or null when it has no remote to clone. */
function cloneableProject(thread: EnvironmentThreadShell) {
  const project = readProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const identity = project?.repositoryIdentity;
  return project && identity?.locator.remoteUrl
    ? { project, key: repositoryGroupingKeyOf(identity) }
    : null;
}

function markClone(key: string, state: "unfinished" | "complete") {
  writeLocalStorageValue(
    UNFINISHED_CLONES_STORAGE_KEY,
    (clones: Readonly<Record<string, number>>) => {
      const { [key]: _previous, ...others } = clones;
      return state === "complete" ? others : { ...others, [key]: Date.now() };
    },
    {},
    UnfinishedClonesSchema,
    { keepRejected: true },
  );
}

const cloneKey = (environmentId: EnvironmentId, projectKey: string) =>
  `${environmentId}\n${projectKey}`;

/** Clones running here do not count: a move joins those. */
function hasUnfinishedClone(thread: EnvironmentThreadShell, environmentId: EnvironmentId) {
  const source = cloneableProject(thread);
  // Until the project's repository is known, any unfinished clone there could be its own.
  const wanted = cloneKey(environmentId, source?.key ?? "");
  const clones = readLocalStorageValue(UNFINISHED_CLONES_STORAGE_KEY, {}, UnfinishedClonesSchema);
  return Object.entries(clones).some(([key, at]) => {
    const age = Date.now() - at;
    return (
      (source === null ? key.startsWith(wanted) : key === wanted && !runningClones.has(key)) &&
      age >= 0 &&
      age < CLONE_RETRY_AFTER_MS
    );
  });
}

async function cloneWithinWait(project: EnvironmentProject, option: ThreadHandoffOption) {
  const m = await getMessages().catch(() => mSource);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cloneProjectOverSsh(project, option, { waitUntilReady: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(m(msg("The clone is taking too long.")))),
          CLONE_WAIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Clones the thread's repository into the folder that machine keeps projects in. */
async function cloneThreadProject(
  thread: EnvironmentThreadShell,
  option: ThreadHandoffOption,
): Promise<void> {
  const source = cloneableProject(thread);
  if (source === null) throw new Error("The thread's project has no repository to clone.");
  const key = cloneKey(option.environmentId, source.key);
  // Threads of one project that leave together share its clone.
  let clone = runningClones.get(key);
  if (clone === undefined) {
    clone = (async () => {
      // An earlier clone may have finished since this machine was picked.
      const listed = await readHandoffOptions(scopeThreadRef(thread.environmentId, thread.id));
      const current =
        listed._tag === "Success"
          ? listed.value.options.find((other) => other.environmentId === option.environmentId)
          : undefined;
      if (current !== undefined && !optionLacksProject(current)) return;
      markClone(key, "unfinished");
      try {
        await cloneWithinWait(source.project, option);
        markClone(key, "complete");
      } catch (error) {
        markClone(key, "unfinished");
        throw error;
      }
    })().finally(() => runningClones.delete(key));
    runningClones.set(key, clone);
  }
  try {
    await clone;
  } catch (error) {
    const m = await getMessages().catch(() => mSource);
    throw new Error(
      m(
        msg`Could not clone ${{ project: source.project.title }} to ${{ target: option.label }}: ${{ reason: failureMessage(error) ?? "" }}`,
      ),
      { cause: error },
    );
  }
}

async function reportStays(
  ref: ScopedThreadRef,
  outcome: Extract<MoveOutcome, { kind: "no-target" | "failed" }>,
) {
  const m = await getMessages().catch(() => mSource);
  toastManager.add(
    stackedThreadToast({
      type: outcome.kind === "no-target" ? "warning" : "error",
      title: m(
        msg`${{ thread: threadLabel(ref) }} stays on ${{ machine: machineLabel(ref.environmentId) }}`,
      ),
      description:
        outcome.kind === "no-target"
          ? m(msg("No other machine available for Auto can take it."))
          : (outcome.message ?? undefined),
    }),
  );
}

async function reportMoving(ref: ScopedThreadRef, target: ThreadHandoffOption) {
  const m = await getMessages().catch(() => mSource);
  toastManager.add({
    type: "success",
    title: m(msg`Moving ${{ thread: threadLabel(ref) }} to ${{ target: target.label }}`),
    timeout: 5_000,
  });
}

const migration = createAutoPlacementMigration({
  threadKey: scopedThreadKey,
  threadRef: (thread) => scopeThreadRef(thread.environmentId, thread.id),
  readThreads: readThreadShells,
  readThread: readThreadShell,
  readSettings: () => {
    const settings = getClientSettings();
    return {
      hydrated: isClientSettingsHydrated(),
      loadBalancingEnabled: settings.loadBalancingEnabled,
      weights: settings.loadBalancingWeights,
    };
  },
  saveWeight,
  isConnected,
  listTargets: listMoveTargets,
  canRunThread: machineCanTakeThread,
  canCloneProject: (thread) => cloneableProject(thread) !== null,
  cloneProject: cloneThreadProject,
  readResources: readHostResources,
  startMove: async (ref, target) => {
    const started = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId: ref.environmentId,
        // The server carries the thread's Auto mark to the thread the move creates there.
        input: {
          threadId: ref.threadId,
          environmentId: target.environmentId,
          autoPlaced: true,
        },
      },
      { reportFailure: false },
    );
    if (started._tag === "Success") return { ok: true };
    if (isAtomCommandInterrupted(started)) return { ok: false, message: null };
    const failure = squashAtomCommandFailure(started);
    return { ok: false, message: failureMessage(failure), refusal: startRefusal(failure) };
  },
  loadDrain: () => readLocalStorageValue(DRAIN_STORAGE_KEY, EMPTY_DRAIN, DrainStateSchema),
  saveDrain: (state) => {
    writeLocalStorageValue(
      DRAIN_STORAGE_KEY,
      state.threads.length === 0 && state.machines.length === 0 ? null : state,
      EMPTY_DRAIN,
      Schema.NullOr(DrainStateSchema),
    );
  },
  reportMoving,
  reportStays,
  reportSummary,
  now: Date.now,
  setTimer: (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
});

/**
 * Sets a machine's Auto weight from settings. Turning Auto off for a machine moves every thread
 * Auto machine selection put there to the best other machine still in Auto, once the change is
 * saved. Threads the user pinned there stay; a thread mid-turn moves once the turn ends.
 */
export function setMachineAutoWeight(environmentId: EnvironmentId, weight: number): Promise<void> {
  return migration.setMachineWeight(environmentId, weight);
}

/** Moves a thread just handed back to Auto off its machine when that machine is Manual only. */
export function followAutoThreads(environmentId: EnvironmentId): void {
  migration.followAutoThreads(environmentId);
}

/**
 * Keeps moving Auto threads off Manual-only machines for the life of the app, so threads still
 * waiting when the page reloads or a machine reconnects move once they can.
 */
export function startAutoPlacementMigration(): () => void {
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      migration.reconcile();
    });
  };
  const unsubscribes = [
    subscribeAtomChanges(environmentThreadShells.threadShellsAtom, schedule),
    subscribeAtomChanges(environmentPresentations.presentationsAtom, schedule),
    subscribeClientSettings(schedule),
    subscribeClientSettingsHydration(schedule),
  ];
  schedule();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

const REBALANCE_CHECK_MS = 60_000;
const BUSY_THREAD_PAUSE_MS = 10 * 60_000;

/**
 * Moves working Auto threads, one at a time, off a machine that stays overloaded while another has
 * room. Hosts are read only while some thread could move.
 */
export function startAutoPlacementRebalance(): () => void {
  let watch: OverloadWatch | null = null;
  const lastTryFrom = new Map<EnvironmentId, number>();
  /** Threads whose turn could not be stopped, as with commands in the background, and when. */
  const busySince = new Map<string, number>();
  let checking = false;
  /** The agent works on while its project is cloned; the check after that decides anew. */
  let cloning = false;

  const check = async () => {
    const settings = getClientSettings();
    if (!isClientSettingsHydrated() || !settings.loadBalancingEnabled) {
      watch = null;
      return;
    }
    const weights = settings.loadBalancingWeights;
    const threads = readThreadShells();
    const movable = threads.some((thread) => threadIsWorthMoving(thread, Date.now()));
    const available = [
      ...appAtomRegistry.get(environmentPresentations.presentationsAtom).keys(),
    ].filter(
      (environmentId) => isConnected(environmentId) && isAvailableForAuto(weights, environmentId),
    );
    if (!movable || available.length < 2) {
      watch = null;
      return;
    }
    const samples = [...(await readHostResources(available)).values()];
    const now = Date.now();
    watch = trackOverload(watch, samples, now);
    const move = pickRebalanceMove({
      threads,
      samples,
      weights,
      overloadedSince: watch.since,
      lastTryFrom,
      now,
    });
    if (move === null || cloning) return;
    const busyAt = (thread: EnvironmentThreadShell) =>
      busySince.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))) ?? 0;
    // Threads not tried yet come first, or a few busy ones would keep the rest waiting.
    const candidates = move.threads
      .filter((thread) => now - busyAt(thread) >= BUSY_THREAD_PAUSE_MS)
      .toSorted((left, right) => busyAt(left) - busyAt(right));
    for (const thread of candidates) {
      // Set before trying: a move that cannot start is not worth asking for again every minute.
      lastTryFrom.set(thread.environmentId, now);
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const listed = await listMoveTargets(ref);
      if (!listed.ok) continue;
      const eligible = eligibleMigrationTargets(listed.value, {
        sourceEnvironmentId: ref.environmentId,
        weights: getClientSettings().loadBalancingWeights,
        isConnected,
        canRunThread: (option) => machineCanTakeThread(thread, option),
        canCloneProject: () => cloneableProject(thread) !== null,
      });
      const target = move.targets
        .map((environmentId) => eligible.find((option) => option.environmentId === environmentId))
        .find((option) => option !== undefined);
      if (target === undefined) continue;
      // The lookup took a while: the user may have pinned the thread or changed Auto since.
      const latest = readThreadShell(ref);
      const settingsNow = getClientSettings();
      if (
        latest === null ||
        !threadIsWorthMoving(latest, Date.now()) ||
        !settingsNow.loadBalancingEnabled ||
        !isAvailableForAuto(settingsNow.loadBalancingWeights, ref.environmentId) ||
        !isAvailableForAuto(settingsNow.loadBalancingWeights, target.environmentId)
      ) {
        return;
      }
      if (optionLacksProject(target)) {
        cloning = true;
        void cloneThreadProject(thread, target)
          .then(
            () => lastTryFrom.delete(ref.environmentId),
            (error: unknown) =>
              reportStays(ref, { kind: "failed", message: failureMessage(error) }),
          )
          .finally(() => {
            cloning = false;
          });
        return;
      }
      const started = await runAtomCommand(
        appAtomRegistry,
        threadHandoffEnvironment.start,
        {
          environmentId: ref.environmentId,
          input: {
            threadId: ref.threadId,
            environmentId: target.environmentId,
            autoPlaced: true,
            midTurn: true,
          },
        },
        { reportFailure: false },
      );
      if (started._tag === "Success") {
        await reportMoving(ref, target);
        return;
      }
      // The answer can take minutes, so the next check decides afresh whether another thread moves.
      if (startRefusal(squashAtomCommandFailure(started)) === "busy") {
        busySince.set(scopedThreadKey(ref), Date.now());
        lastTryFrom.delete(ref.environmentId);
      }
      return;
    }
  };

  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void check()
      .catch(() => undefined)
      .finally(() => {
        checking = false;
      });
  }, REBALANCE_CHECK_MS);
  return () => clearInterval(timer);
}
