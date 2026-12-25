import { useGT } from "gt-react";
import type { SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";

import { useProjects, useVisibleThreadShells } from "~/state/entities";

/** What a chosen session is called: the thread's title, or the project a new one starts in. */
export function useSpaceTargetLabel(
  environmentId: EnvironmentId,
  target: SpaceAskTarget | null,
): string | null {
  const gt = useGT();
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  if (target === null) return null;
  return target.kind === "thread"
    ? (shells.find((shell) => shell.environmentId === environmentId && shell.id === target.threadId)
        ?.title ?? gt`Session`)
    : gt`New session in ${{ project: projects.find((p) => p.id === target.projectId)?.title ?? "" }}`;
}
