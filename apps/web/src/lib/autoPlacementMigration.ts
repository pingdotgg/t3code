import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type HostResourcesSnapshot,
  resolveProjectProviderInstanceEnabled,
  ScopedThreadRef,
  ThreadHandoffError,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { msg, part, plural } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  getClientSettings,
  isClientSettingsHydrated,
  saveClientSettingsPatch,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
  updateClientSettings,
} from "../hooks/useSettings";
import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { m } from "../i18n/messages";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { readThreadShell, readThreadShells } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { threadHandoffEnvironment } from "../state/threadHandoff";
import { environmentThreadShells } from "../state/threads";
import { machineCanRunThread } from "./autoPlacementMigration.logic";
import {
  createAutoPlacementMigration,
  type DrainState,
  type MigrationSummary,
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

async function readHostResources(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<Map<EnvironmentId, { resources: HostResourcesSnapshot | null; receivedAt: number }>> {
  const samples = await Promise.all(
    environmentIds.map(async (environmentId) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        serverEnvironment.hostResources({ environmentId, input: {} }),
        { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
      );
      return [
        environmentId,
        {
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
        },
      ] as const;
    }),
  );
  return new Map(samples);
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

function reportSummary(sourceEnvironmentId: EnvironmentId, summary: MigrationSummary) {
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
  listTargets: async (ref) => {
    const listed = await executeAtomQuery(
      appAtomRegistry,
      threadHandoffEnvironment.options({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId },
      }),
      { refresh: true, reportFailure: false, signal: AbortSignal.timeout(20_000) },
    );
    return listed._tag === "Success"
      ? { ok: true, value: listed.value.options }
      : { ok: false, message: failureMessage(squashAtomCommandFailure(listed)) };
  },
  // The moved thread keeps its model selection, so the target needs that provider instance.
  canRunThread: (thread, option) => {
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
  },
  readResources: readHostResources,
  startMove: async (ref, target) => {
    const started = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId: ref.environmentId,
        // The server carries the thread's Auto mark to the thread the move creates there.
        input: { threadId: ref.threadId, environmentId: target.environmentId, autoPlaced: true },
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
  reportMoving: (ref, target) => {
    toastManager.add({
      type: "success",
      title: m(msg`Moving ${{ thread: threadLabel(ref) }} to ${{ target: target.label }}`),
      timeout: 5_000,
    });
  },
  reportStays: (ref, outcome) => {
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
  },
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
