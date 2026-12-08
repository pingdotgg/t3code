import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjectRuntime } from "./useProjectRuntime";

/** Undefined unless the project runs in a runtime, so a host project is not offered the tab. */
export function useRuntimeTabOffer(
  threadRef: ScopedThreadRef | null,
  project: Pick<EnvironmentProject, "environmentId" | "id"> | null,
): (() => void) | undefined {
  const runtime = useProjectRuntime(
    project === null ? null : scopeProjectRef(project.environmentId, project.id),
  );
  const open = useStableCallback(() => {
    if (threadRef !== null) useRightPanelStore.getState().open(threadRef, "runtime");
  });
  return runtime === null || threadRef === null ? undefined : open;
}
