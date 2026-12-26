import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  ServerUpdateTerminalError,
  nudgeReconnectDuringUpdateRestart,
  serverUpdateStateAtom,
  splitMoreInfoLink,
} from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg } from "gt-react";

import { APP_VERSION } from "~/branding";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom } from "~/state/desktopUpdate";
import { serverEnvironment } from "~/state/server";
import { resolveVersionMismatch } from "~/versionSkew";
import {
  ServerUpdateErrorText,
  type ServerUpdateOutcome,
  type ServerUpdateTarget,
} from "../ServerUpdateAction";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  closeFinishedUpdateRun,
  collectUpdateEverythingResult,
  getUpdateEverythingToastView,
  isServerUpdateHandedOff,
  type RestoredRetry,
  type UpdateEverythingResult,
  type UpdateEverythingRun,
  type UpdateRunMachine,
  withoutRecoveredMachines,
} from "./updateEverything.logic";

const updateEverythingRunAtom = Atom.make<UpdateEverythingRun | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("update-everything-run"),
);

export const visibleUpdateEverythingRunAtom = Atom.make((get) => {
  const run = get(updateEverythingRunAtom);
  return (
    run &&
    withoutRecoveredMachines(
      run,
      (environmentId) =>
        get(serverEnvironment.configValueAtom(environmentId))?.environment.serverVersion ?? null,
    )
  );
}).pipe(Atom.withLabel("update-everything-run-visible"));

export function useUpdateEverythingRun(): UpdateEverythingRun | null {
  return useAtomValue(visibleUpdateEverythingRunAtom);
}

export function setUpdateEverythingRun(
  update: (run: UpdateEverythingRun | null) => UpdateEverythingRun | null,
): void {
  appAtomRegistry.update(updateEverythingRunAtom, update);
}

function updateRunMachines(update: (machine: UpdateRunMachine) => UpdateRunMachine): void {
  setUpdateEverythingRun(
    (run) => run && closeFinishedUpdateRun({ ...run, machines: run.machines.map(update) }),
  );
}

export function settleUpdateRunMachine(
  environmentId: EnvironmentId,
  failure: string | null,
  {
    serverUpdated = false,
    providerFailure,
  }: { readonly serverUpdated?: boolean; readonly providerFailure?: string | null } = {},
): void {
  updateRunMachines((machine) =>
    machine.environmentId === environmentId
      ? {
          ...machine,
          result: failure === null ? "done" : "failed",
          failure,
          ...(serverUpdated ? { server: null } : {}),
          ...(providerFailure === undefined ? {} : { providerFailure }),
        }
      : machine,
  );
}

function runsVersion(config: ServerConfig | null, targetVersion: string): boolean {
  return (
    config !== null &&
    resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
  );
}

export function retryFailedUpdateRunServers(
  update: (
    target: ServerUpdateTarget,
    options: { readonly quiet: boolean },
  ) => Promise<ServerUpdateOutcome>,
  restored: ReadonlyMap<EnvironmentId, RestoredRetry> = new Map(),
  m: M = mSource,
): void {
  const failed = (appAtomRegistry.get(updateEverythingRunAtom)?.machines ?? []).flatMap(
    (machine) => {
      const target = machine.server ?? restored.get(machine.environmentId);
      const targetVersion = target === "current" ? machine.handedOffVersion : target?.targetVersion;
      return machine.result === "failed" && target !== undefined && targetVersion
        ? [
            {
              environmentId: machine.environmentId,
              target,
              targetVersion,
              providerFailure: machine.providerFailure,
            },
          ]
        : [];
    },
  );
  const pending: Array<{ target: ServerUpdateTarget; providerFailure: string | null }> = [];
  const settledOutcomes: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
  for (const { environmentId, target, targetVersion, providerFailure } of failed) {
    // The host rejects a same-version update; a server that came back on the target is done.
    if (
      runsVersion(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        targetVersion,
      )
    ) {
      settleUpdateRunMachine(environmentId, providerFailure, { serverUpdated: true });
      if (target !== "current") {
        settledOutcomes.push({
          label: target.serverLabel,
          outcome: { status: "updated" },
        });
      }
    } else if (target !== "current") {
      pending.push({ target, providerFailure });
    }
  }
  const retried = new Map(pending.map(({ target }) => [target.environmentId, target]));
  const startedAt = Date.now();
  updateRunMachines((machine) => {
    const target = retried.get(machine.environmentId);
    return target === undefined
      ? machine
      : {
          ...machine,
          server: target,
          handedOffVersion: null,
          result: null,
          failure: null,
          startedAt,
        };
  });
  if (pending.length === 0) {
    if (settledOutcomes.length > 0) {
      showUpdateEverythingResult(
        collectUpdateEverythingResult(
          {
            localVersion: null,
            localFailures: [],
            servers: settledOutcomes,
            providers: [],
          },
          m,
        ),
        m,
      );
    }
    return;
  }
  void Promise.all(
    pending.map(async ({ target, providerFailure }) => {
      const outcome = await update(target, { quiet: true });
      settleUpdateRunMachine(
        target.environmentId,
        outcome.status === "updated" || outcome.status === "current"
          ? providerFailure
          : outcome.status === "failed"
            ? outcome.message
            : m(msg("Could not start the update")),
        { serverUpdated: outcome.status === "updated" || outcome.status === "current" },
      );
      settledOutcomes.push({ label: target.serverLabel, outcome });
    }),
  ).then(() => {
    showUpdateEverythingResult(
      collectUpdateEverythingResult(
        {
          localVersion: null,
          localFailures: [],
          servers: settledOutcomes,
          providers: [],
        },
        m,
      ),
      m,
    );
  });
}

export function dismissSettledUpdateRunMachines(): void {
  setUpdateEverythingRun(
    (run) =>
      run &&
      closeFinishedUpdateRun({
        ...run,
        machines: run.machines.filter((machine) => machine.result === null),
      }),
  );
}

export function waitForServerUpdateHandoff(
  environmentId: EnvironmentId,
  finished: Promise<unknown>,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      queueMicrotask(() => unsubscribe());
      resolve();
    };
    const unsubscribe = appAtomRegistry.subscribe(
      serverEnvironment.updateStateAtom(environmentId),
      (state) => {
        if (isServerUpdateHandedOff(state)) finish();
      },
      { immediate: true },
    );
    void finished.then(finish, finish);
  });
}

let decideRestart: ((restart: boolean) => void) | null = null;

export function waitForUpdateRestart(delayMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const decide = (restart: boolean) => {
      clearTimeout(timer);
      decideRestart = null;
      resolve(restart);
    };
    const timer = setTimeout(() => decide(true), delayMs);
    decideRestart = decide;
    setUpdateEverythingRun(
      (run) => run && { ...run, phase: "countdown", restartAt: Date.now() + delayMs },
    );
  });
}

export function postponeUpdateRestart(): void {
  decideRestart?.(false);
}

const SAVED_RESULT_KEY = "t3code:update-everything-result:v1";
const SAVED_RESULT_MAX_AGE_MS = 10 * 60 * 1000;
// Covers a background service's 30-minute trial start, like the server update itself.
const HANDOFF_TIMEOUT_MS = 32 * 60 * 1000;

const HandedOffServer = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  targetVersion: Schema.String,
  startedAt: Schema.Number,
  updateId: Schema.optionalKey(Schema.String),
});
type HandedOffServer = typeof HandedOffServer.Type;

const SavedResult = Schema.Struct({
  savedAt: Schema.Number,
  localVersion: Schema.NullOr(Schema.String),
  updatedServers: Schema.Number,
  updatedProviders: Schema.Number,
  failures: Schema.Array(Schema.String),
  handedOff: Schema.optional(Schema.Array(HandedOffServer)),
  // Restored track switches retry through their planner, not the capsule.
  trackSwitch: Schema.optionalKey(Schema.Boolean),
});
const decodeSavedResult = Schema.decodeUnknownOption(Schema.fromJsonString(SavedResult));

export function saveUpdateEverythingResult(result: UpdateEverythingResult): void {
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  const handedOff = (run?.machines ?? []).flatMap((machine): HandedOffServer[] => {
    if (machine.result !== null) return [];
    const state = appAtomRegistry.get(serverEnvironment.updateStateAtom(machine.environmentId));
    // Only the desktop-managed server's update state knows its own feed version.
    const targetVersion =
      machine.handedOffVersion ??
      (state.status === "running" ? state.targetVersion : machine.server?.targetVersion);
    if (targetVersion === undefined) return [];
    const updateId = state.status === "running" ? state.updateId : undefined;
    return [
      {
        environmentId: machine.environmentId,
        label: machine.label,
        targetVersion,
        startedAt: machine.startedAt,
        ...(updateId === undefined ? {} : { updateId }),
      },
    ];
  });
  try {
    window.localStorage.setItem(
      SAVED_RESULT_KEY,
      JSON.stringify({
        savedAt: Date.now(),
        localVersion: result.localVersion,
        updatedServers: result.updatedServers,
        updatedProviders: result.updatedProviders,
        failures: result.failures,
        handedOff,
        ...(run?.trackSwitch ? { trackSwitch: true } : {}),
      } satisfies typeof SavedResult.Type),
    );
  } catch {}
}

export function clearSavedUpdateEverythingResult(): void {
  try {
    window.localStorage.removeItem(SAVED_RESULT_KEY);
  } catch {}
}

function takeSavedUpdateEverythingResult(): typeof SavedResult.Type | null {
  try {
    const raw = window.localStorage.getItem(SAVED_RESULT_KEY);
    if (raw === null) return null;
    window.localStorage.removeItem(SAVED_RESULT_KEY);
    return Option.getOrNull(
      Option.filter(
        decodeSavedResult(raw),
        (saved) => Date.now() - saved.savedAt < SAVED_RESULT_MAX_AGE_MS,
      ),
    );
  } catch {
    return null;
  }
}

function formatUpdateEverythingToastDescription(text: string) {
  const lines = text.split("\n");
  if (!lines.some((line) => splitMoreInfoLink(line).moreInfoUrl !== null)) {
    return <span className="whitespace-pre-line">{text}</span>;
  }
  const seen = new Map<string, number>();
  return (
    <span className="flex max-h-48 flex-col gap-1.5 overflow-y-auto overscroll-contain pr-0.5">
      {lines.map((line) => {
        const count = (seen.get(line) ?? 0) + 1;
        seen.set(line, count);
        return (
          <span key={count === 1 ? line : `${line}#${count}`} className="break-words">
            <ServerUpdateErrorText message={line} />
          </span>
        );
      })}
    </span>
  );
}

export function showUpdateEverythingResult(result: UpdateEverythingResult, m: M): void {
  const view = getUpdateEverythingToastView(result, APP_VERSION, m);
  if (!view) return;
  toastManager.add(
    stackedThreadToast({
      type: view.type,
      title: view.title,
      ...(view.description
        ? { description: formatUpdateEverythingToastDescription(view.description) }
        : {}),
    }),
  );
}

function followHandedOffServers(
  servers: ReadonlyArray<HandedOffServer>,
  trackSwitch: boolean,
  m: M,
): void {
  if (servers.length === 0) return;
  setUpdateEverythingRun(() => ({
    ...(trackSwitch ? { trackSwitch: true } : {}),
    localVersion: null,
    phase: "updating",
    restartAt: null,
    machines: servers.map((server) => ({
      environmentId: server.environmentId,
      label: server.label,
      updatesProviders: false,
      server: null,
      handedOffVersion: server.targetVersion,
      startedAt: server.startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    })),
  }));
  let remaining = servers.length;
  let updatedServers = 0;
  const failures: string[] = [];
  for (const server of servers) {
    // Update state is in memory, so restore it or the relaunched app offers this server's update again.
    const stateAtom = serverUpdateStateAtom(server.environmentId);
    appAtomRegistry.set(stateAtom, {
      status: "running",
      stage: "resuming",
      fromVersion:
        appAtomRegistry.get(serverEnvironment.configValueAtom(server.environmentId))?.environment
          .serverVersion ?? server.targetVersion,
      targetVersion: server.targetVersion,
      ...(server.updateId === undefined ? {} : { updateId: server.updateId }),
    });
    // Nothing observes the atom until the UI mounts, and the registry drops unobserved atoms.
    const releaseState = appAtomRegistry.mount(stateAtom);
    let settled = false;
    const settle = (failure: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopReconnectNudge();
      queueMicrotask(() => {
        unsubscribe();
        unsubscribeOutcome();
      });
      appAtomRegistry.set(stateAtom, { status: "idle" });
      releaseState();
      settleUpdateRunMachine(server.environmentId, failure);
      if (failure === null) updatedServers += 1;
      else failures.push(m(msg`${{ machine: server.label }}: ${{ failure }}`));
      remaining -= 1;
      if (remaining === 0) {
        showUpdateEverythingResult(
          {
            localVersion: null,
            updatedServers,
            updatedProviders: 0,
            failures,
            restarting: [],
          },
          m,
        );
      }
    };
    const timer = setTimeout(
      () => settle(m(msg`Not back after ${{ minutes: HANDOFF_TIMEOUT_MS / 60_000 }} minutes`)),
      server.startedAt + HANDOFF_TIMEOUT_MS - Date.now(),
    );
    const stopReconnectNudge = Effect.runCallback(
      nudgeReconnectDuringUpdateRestart({
        stateChanges: AtomRegistry.toStream(
          appAtomRegistry,
          environmentCatalog.stateAtom(server.environmentId),
        ).pipe(
          Stream.map((state) => AsyncResult.getOrElse(state, () => AVAILABLE_CONNECTION_STATE)),
        ),
        retryNow: environmentCatalog.retryNow
          .run(appAtomRegistry, server.environmentId)
          .pipe(Effect.ignoreCause),
      }),
    );
    const unsubscribe = appAtomRegistry.subscribe(
      serverEnvironment.configValueAtom(server.environmentId),
      (config) => {
        if (runsVersion(config, server.targetVersion)) settle(null);
      },
      { immediate: true },
    );
    // A rollback restarts the old version, which the version check above never accepts.
    const unsubscribeOutcome =
      server.updateId === undefined
        ? () => {}
        : appAtomRegistry.subscribe(
            serverEnvironment.updateOutcome({ environmentId: server.environmentId, input: {} }),
            (result) => {
              const outcome = AsyncResult.getOrElse(result, () => null);
              if (
                outcome === null ||
                outcome.id !== server.updateId ||
                outcome.status === "committed"
              ) {
                return;
              }
              const error = new ServerUpdateTerminalError({
                targetVersion: server.targetVersion,
                status: outcome.status,
                ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
              });
              settle(thrownErrorMessage(error, m) ?? error.message);
            },
            { immediate: true },
          );
  }
}

/** Reports, once per launch, how the update run that restarted the app ended. */
export function startDesktopUpdateLaunchNotice(m: M = mSource): () => void {
  const saved = takeSavedUpdateEverythingResult();
  if (saved) {
    const handedOff = saved.handedOff ?? [];
    showUpdateEverythingResult(
      { ...saved, restarting: handedOff.map((server) => server.label) },
      m,
    );
    followHandedOffServers(handedOff, saved.trackSwitch === true, m);
  }

  let notifiedNotAppliedVersion: string | null = null;
  return appAtomRegistry.subscribe(
    desktopUpdateStateAtom,
    (result) => {
      const notAppliedVersion =
        AsyncResult.getOrElse(result, () => null)?.notAppliedVersion ?? null;
      if (notAppliedVersion === null || notifiedNotAppliedVersion === notAppliedVersion) return;
      notifiedNotAppliedVersion = notAppliedVersion;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Update did not apply")),
          description: m(
            msg`Cue is still on ${{ current: APP_VERSION }}. Install ${{ version: notAppliedVersion }} again from the update button.`,
          ),
        }),
      );
    },
    { immediate: true },
  );
}
