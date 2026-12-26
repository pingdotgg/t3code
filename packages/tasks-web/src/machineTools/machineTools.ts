import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MachineTool,
  MachineToolName,
  MachineToolsUpdateResult,
} from "@t3tools/tasks-contracts/v1";
import { useSyncExternalStore } from "react";

import { readTasksWebAccess, readTasksWebClient } from "../environmentApi.ts";

export const MACHINE_TOOL_LABELS: Record<MachineToolName, string> = {
  gh: "GitHub CLI",
  node: "Node.js",
  pnpm: "pnpm",
};

const toolsByEnvironment = new Map<EnvironmentId, ReadonlyArray<MachineTool>>();
const checking = new Map<EnvironmentId, Promise<void>>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<EnvironmentId, ReadonlyArray<MachineTool>> = new Map();

function publish() {
  snapshot = new Map(toolsByEnvironment);
  for (const listener of listeners) listener();
}

/** Asks each machine which of gh, node and pnpm are behind. A server without the check is skipped. */
export function checkMachineTools(environmentIds: ReadonlyArray<EnvironmentId>): Promise<void> {
  return Promise.all(
    environmentIds.map((environmentId) => {
      const running = checking.get(environmentId);
      if (running) return running;
      if (!readTasksWebAccess(environmentId).canReadTasks) return Promise.resolve();
      const next = readTasksWebClient(environmentId)
        .tasks.checkMachineTools({})
        .then(
          ({ tools }) => {
            toolsByEnvironment.set(environmentId, tools);
            publish();
          },
          () => undefined,
        )
        .finally(() => checking.delete(environmentId));
      checking.set(environmentId, next);
      return next;
    }),
  ).then(() => undefined);
}

export async function updateMachineTools(
  environmentId: EnvironmentId,
  names: ReadonlyArray<MachineToolName>,
): Promise<MachineToolsUpdateResult> {
  const result = await readTasksWebClient(environmentId).tasks.updateMachineTools({ names });
  const tools = toolsByEnvironment.get(environmentId);
  if (tools) {
    toolsByEnvironment.set(
      environmentId,
      tools.map((tool) => {
        const updated = result.results.find((entry) => entry.name === tool.name && entry.ok);
        return updated ? { ...tool, version: updated.version, updateAvailable: false } : tool;
      }),
    );
    publish();
  }
  return result;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The tools each machine can update itself, newest check first seen. */
export function useMachineToolUpdates(): ReadonlyMap<EnvironmentId, ReadonlyArray<MachineTool>> {
  return useSyncExternalStore(subscribe, () => snapshot);
}
