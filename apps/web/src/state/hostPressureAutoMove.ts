import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  autoMoveCandidate,
  canAutoMove,
  chooseLoadBalancedEnvironment,
  overloadStamps,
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
const readMoved = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(MOVED_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
};
const writeMoved = (moved: ReadonlyArray<string>) => {
  try {
    localStorage.setItem(MOVED_KEY, JSON.stringify(moved.slice(-40)));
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
  // One move per overload, across reloads and tabs, so a slow recovery does not empty the
  // machine. Memory keeps it when storage is blocked.
  const local = new Set<string>();
  const handled = (stamps: ReadonlyArray<string>) => {
    const stored = readMoved();
    return stamps.some((stamp) => local.has(stamp) || stored.includes(stamp));
  };
  const markHandled = (stamps: ReadonlyArray<string>) => {
    for (const stamp of stamps) local.add(stamp);
    writeMoved([...new Set([...readMoved(), ...stamps])]);
  };
  // Open tabs each run this, so every read-and-write of the stored stamps runs under one lock.
  const locked = (task: () => void) => {
    if (typeof navigator.locks === "undefined") task();
    else void navigator.locks.request("t3code:host-pressure-auto-move", task);
  };
  const claim = (stamps: ReadonlyArray<string>, move: () => void) =>
    locked(() => {
      if (handled(stamps)) return;
      markHandled(stamps);
      move();
    });
  const check = () => {
    const settings = getClientSettings();
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    for (const [environmentId, config] of appAtomRegistry.get(
      environmentPresentations.serverConfigsAtom,
    )) {
      const pressure = config.hostPressure;
      if (pressure === undefined || !severe(pressure)) continue;
      const stamps = overloadStamps(environmentId, pressure);
      // Older servers do not stamp overloads, so one move per overload cannot be kept there.
      if (stamps.length === 0) continue;
      // A kind joining a handled overload joins its stamps, so it stays handled after the first
      // kind recovers.
      if (handled(stamps)) {
        if (!stamps.every((stamp) => local.has(stamp))) locked(() => markHandled(stamps));
        continue;
      }
      if (
        !settings.loadBalancingEnabled ||
        !settings.loadBalancingAutoMove ||
        presentations.get(environmentId)?.connection.phase !== "connected" ||
        !appAtomRegistry.get(canMoveThreadsAtom(environmentId))
      ) {
        continue;
      }
      const shellOf = (threadId: ThreadId) =>
        appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
        );
      const threadId = autoMoveCandidate(pressure, shellOf);
      if (threadId === null) continue;
      claim(
        stamps,
        () =>
          void moveThread(environmentId, threadId, {
            source: config.environment.label,
            thread: shellOf(threadId)?.title ?? "",
            weights: settings.loadBalancingWeights,
            // The overload can clear, or the thread start a turn or a move, while machines are asked.
            current: () => {
              const now = appAtomRegistry
                .get(environmentPresentations.serverConfigsAtom)
                .get(environmentId)?.hostPressure;
              const { loadBalancingEnabled, loadBalancingAutoMove } = getClientSettings();
              return (
                loadBalancingEnabled &&
                loadBalancingAutoMove &&
                now !== undefined &&
                overloadStamps(environmentId, now).some((stamp) => stamps.includes(stamp)) &&
                canAutoMove(shellOf(threadId))
              );
            },
          }),
      );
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
    if (isAtomCommandInterrupted(listed) || !context.current()) return;
    const error = squashAtomCommandFailure(listed);
    toastManager.add({
      type: "error",
      title: m(
        msg`Could not move ${{ thread: context.thread }} off ${{ machine: context.source }}`,
      ),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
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
  if (target === undefined) return context.current() ? noRoom(context) : undefined;
  // The target can become overloaded itself while the machines are asked.
  const targetPressure = appAtomRegistry
    .get(environmentPresentations.serverConfigsAtom)
    .get(target.environmentId)?.hostPressure;
  if (!context.current() || !allowed(target.environmentId) || severe(targetPressure)) return;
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
