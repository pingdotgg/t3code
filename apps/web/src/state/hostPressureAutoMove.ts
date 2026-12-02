import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  autoMoveCandidate,
  chooseLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, HostPressure, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "./threadHandoff";
import { environmentThreadShells } from "./threads";

const severe = (pressure: HostPressure | undefined) =>
  pressure?.memory === "severe" || pressure?.cpu === "severe";

const MOVED_KEY = "t3code:host-pressure-auto-moved";
// Storage can throw where the browser blocks it; a lost entry only allows one more move.
const readMoved = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(MOVED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
};
const writeMoved = (moved: ReadonlySet<string>) => {
  try {
    localStorage.setItem(MOVED_KEY, JSON.stringify([...moved]));
  } catch {}
};

const allowed = (environmentId: EnvironmentId) => {
  const settings = getClientSettings();
  return (
    settings.loadBalancingEnabled &&
    settings.loadBalancingAutoMove &&
    (settings.loadBalancingWeights[environmentId] ?? 50) > 0
  );
};

/** With auto move on, each overload moves one thread to the linked machine with the most room. */
export function startHostPressureAutoMove(): void {
  // One move per machine until its overload clears, also across reloads, so a slow recovery
  // does not empty it.
  const handled = readMoved();
  const seenSevere = new Set<EnvironmentId>();
  const check = () => {
    const settings = getClientSettings();
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    for (const [environmentId, config] of appAtomRegistry.get(
      environmentPresentations.serverConfigsAtom,
    )) {
      if (!severe(config.hostPressure)) {
        // A calm reading and one not yet received look the same, so an overload ends only
        // once this session has seen it.
        if (seenSevere.delete(environmentId) && handled.delete(environmentId)) {
          writeMoved(handled);
        }
        continue;
      }
      seenSevere.add(environmentId);
      if (
        !settings.loadBalancingEnabled ||
        !settings.loadBalancingAutoMove ||
        handled.has(environmentId) ||
        presentations.get(environmentId)?.connection.phase !== "connected" ||
        !appAtomRegistry.get(canMoveThreadsAtom(environmentId))
      ) {
        continue;
      }
      const shellOf = (threadId: ThreadId) =>
        appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
        );
      const threadId = autoMoveCandidate(config.hostPressure, shellOf);
      if (threadId === null) continue;
      handled.add(environmentId);
      writeMoved(handled);
      void moveThread(environmentId, threadId, {
        source: config.environment.label,
        thread: shellOf(threadId)?.title ?? "",
        weights: settings.loadBalancingWeights,
        // The overload can clear, or auto move turn off, while the machines are asked.
        current: () =>
          handled.has(environmentId) &&
          severe(
            appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId)
              ?.hostPressure,
          ),
      });
    }
  };
  // Also re-check when a heavy thread becomes idle while the pressure reading stays the same.
  const candidates = Atom.make((get) =>
    [...get(environmentPresentations.serverConfigsAtom)]
      .map(([environmentId, config]) =>
        autoMoveCandidate(config.hostPressure, (threadId) =>
          get(
            environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, threadId)),
          ),
        ),
      )
      .join("\n"),
  );
  appAtomRegistry.subscribe(environmentPresentations.serverConfigsAtom, check);
  appAtomRegistry.subscribe(candidates, check);
  subscribeClientSettings(check);
}

async function moveThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  context: {
    readonly source: string;
    readonly thread: string;
    readonly weights: Readonly<Record<string, number>>;
    readonly current: () => boolean;
  },
): Promise<void> {
  const listed = await executeAtomQuery(
    appAtomRegistry,
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
    { refresh: true, reportFailure: false },
  );
  if (listed._tag !== "Success") {
    if (!isAtomCommandInterrupted(listed)) noRoom(context);
    return;
  }
  const weightOf = (id: string) => context.weights[id] ?? 50;
  const configs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
  const movable = listed.value.options.filter(
    (option) =>
      option.reason === null &&
      option.projectSelectionRequired !== true &&
      weightOf(option.environmentId) > 0 &&
      !severe(configs.get(option.environmentId)?.hostPressure),
  );
  const candidates = await Promise.all(
    movable.map(async ({ environmentId: candidate }) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        serverEnvironment.hostResources({ environmentId: candidate, input: {} }),
        { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
      );
      return {
        environmentId: candidate,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: Date.now(),
        weight: weightOf(candidate),
      };
    }),
  );
  // A machine that is itself short of room, or reports no load, is never a target.
  const chosen = chooseLoadBalancedEnvironment(candidates, Date.now());
  const target = movable.find((option) => option.environmentId === chosen);
  if (target === undefined) return noRoom(context);
  if (!context.current() || !allowed(target.environmentId)) return;
  const started = await runAtomCommand(
    appAtomRegistry,
    threadHandoffEnvironment.start,
    { environmentId, input: { threadId, environmentId: target.environmentId } },
    { reportFailure: false },
  );
  if (started._tag === "Failure") {
    if (isAtomCommandInterrupted(started)) return;
    const error = squashAtomCommandFailure(started);
    toastManager.add({
      type: "error",
      title: m(msg`Could not move ${{ thread: context.thread }} to ${{ machine: target.label }}`),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
    return;
  }
  toastManager.add({
    type: "info",
    title: m(msg`Moving ${{ thread: context.thread }} to ${{ machine: target.label }}`),
    description: m(msg`${{ machine: context.source }} is overloaded.`),
  });
}

function noRoom(context: { readonly source: string; readonly thread: string }): void {
  toastManager.add({
    type: "error",
    title: m(msg`Could not move ${{ thread: context.thread }} off ${{ machine: context.source }}`),
    description: m(msg`No linked machine has room for it right now.`),
  });
}
