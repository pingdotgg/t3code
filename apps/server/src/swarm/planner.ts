// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  SWARM_DEFAULT_CONCURRENT_WORKERS,
  SWARM_DEFAULT_USAGE_STOP_PERCENT,
  SWARM_MAX_PROBE_TASKS,
  SwarmError,
  failedProbes,
  type Swarm,
  type SwarmPlan,
  type SwarmTask,
  type SwarmAction,
} from "@t3tools/contracts/swarm";

export function usageBlocked(
  limits: ServerProviderUsageLimits | undefined,
  ceiling: number,
  now: number,
  unmetered: boolean,
) {
  if (limits?.zeroSpendCap || limits?.unavailable?.reason === "probeFailed") return true;
  if (!limits?.windows.length || limits.unavailable || limits.needsUsageAccess) return !unmetered;
  return limits.windows.some(
    (window) =>
      window.usedPercent >= ceiling && (!window.resetsAt || Date.parse(window.resetsAt) > now),
  );
}

export const connected = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  provider.status !== "error" &&
  isProviderAvailable(provider);

export function proposePlan(
  id: string,
  threadId: ThreadId,
  plan: SwarmPlan,
  providers: readonly ServerProvider[],
): Swarm | SwarmError {
  const targets = new Map(providers.filter(connected).map((p) => [p.instanceId, p]));
  const unmetered = new Set<ProviderInstanceId>();
  for (const target of [
    ...plan.tasks.map((task) => task.target),
    ...(plan.verifier ? [plan.verifier] : []),
  ]) {
    const provider = targets.get(target.instanceId);
    if (
      !provider ||
      (provider.models.length > 0 && !provider.models.some((model) => model.slug === target.model))
    )
      return new SwarmError({ message: `Unavailable model ${target.instanceId}/${target.model}.` });
    if (!provider.usageLimits?.windows.length) unmetered.add(target.instanceId);
  }
  const verifier = plan.verifier;
  if (
    verifier &&
    plan.tasks.some(
      (task) =>
        targets.get(task.target.instanceId)?.driver === targets.get(verifier.instanceId)?.driver,
    )
  )
    return new SwarmError({
      message: "Choose a verifier from a different provider than every worker.",
    });
  const defaultProbes =
    plan.tasks.length > 5 && !plan.tasks.some((task) => task.probe !== undefined);
  const tasks = plan.tasks.map((task, index): SwarmTask => ({
    ...task,
    id: `${id}-${index}`,
    probe: task.probe ?? (defaultProbes && index < 3),
    state: "queued",
  }));
  if (tasks.filter((task) => task.probe).length > SWARM_MAX_PROBE_TASKS)
    return new SwarmError({ message: "Select up to ten probes." });
  return {
    id,
    threadId,
    title: plan.title,
    status: "proposed",
    tasks,
    ...(plan.verifier ? { verifier: plan.verifier } : {}),
    maxConcurrentWorkers: plan.maxConcurrentWorkers ?? SWARM_DEFAULT_CONCURRENT_WORKERS,
    usageStopPercent: plan.usageStopPercent ?? SWARM_DEFAULT_USAGE_STOP_PERCENT,
    unmetered: [...unmetered],
    held: [],
    acknowledgedProbeFailures: 0,
  };
}

export const active = (task: SwarmTask) =>
  task.state === "starting" || task.state === "working" || task.state === "verifying";
export const pending = (task: SwarmTask) =>
  task.state === "queued" || task.state === "awaitingVerification";

export function transition(swarm: Swarm, action: SwarmAction): Swarm | SwarmError {
  if (action === "start" && swarm.status === "proposed") return { ...swarm, status: "running" };
  if (action === "pause" && swarm.status === "running") return { ...swarm, status: "paused" };
  if (action === "resume" && swarm.status === "paused")
    return { ...swarm, status: "running", acknowledgedProbeFailures: failedProbes(swarm) };
  if (action === "cancel" && ["proposed", "running", "paused"].includes(swarm.status)) {
    return {
      ...swarm,
      status: swarm.tasks.some(active) ? "cancelling" : "cancelled",
      held: [],
      tasks: swarm.tasks.map((task) => (pending(task) ? { ...task, state: "cancelled" } : task)),
    };
  }
  return new SwarmError({ message: `Cannot ${action} a ${swarm.status} swarm.` });
}

export function reconcile(swarm: Swarm): Swarm {
  if (swarm.status === "cancelling")
    return swarm.tasks.some(active) ? swarm : { ...swarm, status: "cancelled" };
  if (swarm.status !== "running" && swarm.status !== "paused") return swarm;
  if (failedProbes(swarm) > swarm.acknowledgedProbeFailures) {
    return swarm.status === "paused" ? swarm : { ...swarm, status: "paused" };
  }
  return swarm.tasks.some((task) => pending(task) || active(task))
    ? swarm
    : { ...swarm, status: "completed", held: [] };
}

export function nextTask(swarm: Swarm) {
  if (swarm.status !== "running" || swarm.tasks.filter(active).length >= swarm.maxConcurrentWorkers)
    return undefined;
  const probing = swarm.tasks.some((task) => task.probe && (active(task) || pending(task)));
  return swarm.tasks.find(
    (task) =>
      pending(task) &&
      (!probing || task.probe) &&
      !swarm.held.includes(
        task.state === "awaitingVerification" && swarm.verifier
          ? swarm.verifier.instanceId
          : task.target.instanceId,
      ),
  );
}
