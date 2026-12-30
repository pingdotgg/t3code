import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";

export interface ProjectScriptLaunch {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly script: Pick<ProjectScript, "id" | "command">;
}

const DOUBLE_CLICK_MS = 500;
const launching = new Set<string>();

// Chat code blocks share one script id, so only the command tells them apart.
const launchKey = ({ environmentId, threadId, script }: ProjectScriptLaunch) =>
  JSON.stringify([environmentId, threadId, script.id, script.command]);

export const isProjectScriptLaunching = (launch: ProjectScriptLaunch) =>
  launching.has(launchKey(launch));

/**
 * Null while the same command is already launching in the thread. Otherwise returns the release to
 * call when the launch settles. A local launch can settle between the two clicks of a double
 * click, so the claim also lasts a double-click interval from its start.
 */
export function claimProjectScriptLaunch(launch: ProjectScriptLaunch): (() => void) | null {
  const key = launchKey(launch);
  if (launching.has(key)) return null;
  launching.add(key);
  let settled = false;
  let intervalOver = false;
  const releaseWhenDone = () => {
    if (settled && intervalOver) launching.delete(key);
  };
  // oxlint-disable-next-line effecttsgo/global-timers -- Clients call this outside an Effect runtime.
  setTimeout(() => {
    intervalOver = true;
    releaseWhenDone();
  }, DOUBLE_CLICK_MS);
  return () => {
    if (settled) return;
    settled = true;
    releaseWhenDone();
  };
}
