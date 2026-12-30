import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";

export interface ProjectScriptLaunch {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly script: Pick<ProjectScript, "id" | "command">;
}

const DOUBLE_CLICK_MS = 500;
const holds = new Map<string, number>();

// Chat code blocks share one script id, so only the command tells them apart.
const launchKey = ({ environmentId, threadId, script }: ProjectScriptLaunch) =>
  JSON.stringify([environmentId, threadId, script.id, script.command]);

function hold(key: string): () => void {
  holds.set(key, (holds.get(key) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const rest = (holds.get(key) ?? 1) - 1;
    if (rest === 0) holds.delete(key);
    else holds.set(key, rest);
  };
}

export const isProjectScriptLaunching = (launch: ProjectScriptLaunch) =>
  holds.has(launchKey(launch));

/**
 * Marks the command as launching in the thread until the returned release is called. A local
 * launch can settle between the two clicks of a double click, so the mark also lasts a
 * double-click interval from its start.
 */
export function holdProjectScriptLaunch(launch: ProjectScriptLaunch): () => void {
  const key = launchKey(launch);
  // oxlint-disable-next-line effecttsgo/global-timers -- Clients call this outside an Effect runtime.
  setTimeout(hold(key), DOUBLE_CLICK_MS);
  return hold(key);
}

/** Null while the same command is already launching in the thread, otherwise its release. */
export const claimProjectScriptLaunch = (launch: ProjectScriptLaunch) =>
  isProjectScriptLaunching(launch) ? null : holdProjectScriptLaunch(launch);
