// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import {
  failedProbes,
  type SwarmView,
  type SwarmAction,
  type SwarmTask,
} from "@t3tools/contracts/swarm";
import { msg } from "gt-i18n";

export const SWARM_COMMAND_DESCRIPTION = msg("Plan parallel tasks across connected providers");

const statusLabels = {
  proposed: msg("Swarm plan"),
  running: msg("Swarm running"),
  paused: msg("Swarm paused"),
  cancelling: msg("Stopping swarm"),
  cancelled: msg("Swarm cancelled"),
  completed: msg("Swarm finished"),
};
const taskLabels = {
  queued: msg("Queued"),
  starting: msg("Starting"),
  working: msg("Working"),
  awaitingVerification: msg("Waiting for verification"),
  verifying: msg("Verifying"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
};
const actions: Record<SwarmAction, string> = {
  start: msg("Approve"),
  pause: msg("Pause"),
  resume: msg("Resume"),
  cancel: msg("Cancel"),
};

export function swarmPresentation(swarm: SwarmView) {
  const primary: SwarmAction | null =
    swarm.status === "proposed"
      ? "start"
      : swarm.status === "running"
        ? "pause"
        : swarm.status === "paused"
          ? "resume"
          : null;
  const controls = primary
    ? [
        { action: primary, label: actions[primary] },
        { action: "cancel" as const, label: primary === "start" ? msg("Dismiss") : actions.cancel },
      ]
    : [];
  const done = swarm.tasks.filter((task) => task.state === "completed").length;
  const failed = swarm.tasks.filter((task) => task.state === "failed").length;
  return {
    heading: statusLabels[swarm.status],
    controls,
    progress: msg`${{ done }}/${{ total: swarm.tasks.length }} completed · ${{ failed }} failed`,
    limits: msg`Up to ${{ count: swarm.maxConcurrentWorkers }} at once · Usage ceiling ${{ limit: swarm.usageStopPercent }}%`,
    verifier: swarm.verifier
      ? msg`Verifier · ${{ account: swarm.verifier.instanceId }} / ${{ model: swarm.verifier.model }}`
      : null,
    notices: [
      ...(swarm.status === "paused" && failedProbes(swarm) > swarm.acknowledgedProbeFailures
        ? [msg("A probe failed. Resume to continue with the remaining tasks.")]
        : []),
      ...(swarm.held.length
        ? [msg`Waiting for usage capacity · ${{ accounts: swarm.held.join(", ") }}`]
        : []),
      ...(swarm.unmetered.length
        ? [msg`No usage data · ${{ accounts: swarm.unmetered.join(", ") }}`]
        : []),
    ],
  };
}
export function swarmTaskLabel(task: Pick<SwarmTask, "state">) {
  return taskLabels[task.state];
}
