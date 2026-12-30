import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";

const launching = new Set<string>();

/**
 * Claims a script's launch in a thread until the returned release is called. Null while the
 * same launch is still claimed, so a second request cannot start the command again.
 */
export function claimProjectScriptLaunch(launch: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly script: Pick<ProjectScript, "id" | "command">;
}): (() => void) | null {
  // Chat code blocks share one script id, so only the command tells them apart.
  const key = JSON.stringify([
    launch.environmentId,
    launch.threadId,
    launch.script.id,
    launch.script.command,
  ]);
  if (launching.has(key)) return null;
  launching.add(key);
  let held = true;
  // A second call must not release the claim a later launch has taken since.
  return () => {
    if (!held) return;
    held = false;
    launching.delete(key);
  };
}
