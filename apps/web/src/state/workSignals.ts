import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

/** Read-only git facts for a project's checkout, for agent prompts. */
export const workSignalsGit = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:work-signals:git",
  tag: WS_METHODS.workSignalsGit,
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
});

/** The daily-update skill's saved summaries; reread on every visit, as the skill may have run. */
export const dailyUpdates = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:work-signals:daily-updates",
  tag: WS_METHODS.workSignalsDailyUpdates,
  staleTimeMs: 0,
  idleTtlMs: 5 * 60_000,
});
