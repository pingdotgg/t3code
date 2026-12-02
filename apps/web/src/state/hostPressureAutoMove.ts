import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  autoMoveCandidate,
  chooseLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, HostPressure, ThreadId } from "@t3tools/contracts";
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

/** With auto move on, each overload moves one thread to the linked machine with the most room. */
export function startHostPressureAutoMove(): void {
  // One move per machine until its overload clears, so a slow recovery does not empty it.
  const handled = new Set<EnvironmentId>();
  const check = () => {
    const settings = getClientSettings();
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    for (const [environmentId, config] of appAtomRegistry.get(
      environmentPresentations.serverConfigsAtom,
    )) {
      if (!severe(config.hostPressure)) {
        handled.delete(environmentId);
        continue;
      }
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
      void moveThread(environmentId, threadId, {
        source: config.environment.label,
        thread: shellOf(threadId)?.title ?? "",
        weights: settings.loadBalancingWeights,
      });
    }
  };
  appAtomRegistry.subscribe(environmentPresentations.serverConfigsAtom, check);
  subscribeClientSettings(check);
}

async function moveThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  context: {
    readonly source: string;
    readonly thread: string;
    readonly weights: Readonly<Record<string, number>>;
  },
): Promise<void> {
  const listed = await executeAtomQuery(
    appAtomRegistry,
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
    { refresh: true, reportFailure: false },
  );
  if (listed._tag !== "Success") return;
  const weightOf = (id: string) => context.weights[id] ?? 50;
  const movable = listed.value.options.filter(
    (option) =>
      option.reason === null &&
      option.projectSelectionRequired !== true &&
      weightOf(option.environmentId) > 0,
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
  const chosen = chooseLoadBalancedEnvironment(candidates, Date.now());
  // A machine this client has no connection to reports no load; take it when it is the only one.
  const target =
    movable.find((option) => option.environmentId === chosen) ??
    defaultHandoffTarget(movable, null);
  if (target === undefined) return;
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
