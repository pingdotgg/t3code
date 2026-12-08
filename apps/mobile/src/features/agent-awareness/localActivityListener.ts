import { subscribeAgentActivity } from "@t3tools/client-runtime/rpc";
import { followStreamInEnvironment } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  type AndroidAgentActivityBaseline,
  buildAndroidAgentActivityMessage,
} from "@t3tools/shared/agentActivity";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { presentAndroidLocalAgentActivity } from "./androidNotifications";

const NO_ROWS: ReadonlyArray<RelayAgentActivityState> = [];

// A disconnected machine keeps its last rows; they expire by age and its next snapshot replaces them.
const environmentActivityAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime.atom(followStreamInEnvironment(environmentId, subscribeAgentActivity()), {
    initialValue: NO_ROWS,
  }),
);

const activityRowsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) =>
    AsyncResult.getOrElse(get(environmentActivityAtom(environmentId)), () => NO_ROWS),
  ),
).pipe(Atom.withLabel("android-local-agent-activity-rows"));

function sameRows(
  a: ReadonlyArray<RelayAgentActivityState>,
  b: ReadonlyArray<RelayAgentActivityState>,
): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

let stopListening: (() => void) | null = null;

/**
 * Follows every saved machine's agent activity feed, including machines added later, and renders
 * it with the same payload T3 Connect sends over FCM, so alerts and the ongoing card match.
 */
export function startLocalAgentActivityListener(): void {
  if (stopListening !== null) return;
  // Only the first message runs without a baseline: it repaints the card without alerting.
  let baseline: AndroidAgentActivityBaseline | null = null;
  let lastRows: ReadonlyArray<RelayAgentActivityState> | null = null;
  stopListening = appAtomRegistry.subscribe(
    activityRowsAtom,
    (rows) => {
      if (lastRows !== null && sameRows(lastRows, rows)) return;
      lastRows = rows;
      const preferences = appAtomRegistry.get(mobilePreferencesAtom);
      const liveActivitiesEnabled =
        !AsyncResult.isSuccess(preferences) || preferences.value.liveActivitiesEnabled !== false;
      const { data, next } = buildAndroidAgentActivityMessage({
        previous: baseline,
        rows,
        preferences: {
          liveActivitiesEnabled,
          notificationsEnabled: true,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        },
        nowMs: Date.now(),
      });
      baseline = next;
      if (data !== null) presentAndroidLocalAgentActivity(data);
    },
    { immediate: true },
  );
}

export function stopLocalAgentActivityListener(): void {
  stopListening?.();
  stopListening = null;
}
