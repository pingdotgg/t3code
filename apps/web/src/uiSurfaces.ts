import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { useManagedPolicy } from "./state/managedPolicy";
import { globalUiPolicyAtom } from "./state/server";
import { resolveUiSurfaces, type UiSurfaces } from "./uiSurfaces.logic";

export function useUiSurfaces(environmentId: EnvironmentId | null | undefined): UiSurfaces {
  return resolveUiSurfaces(useManagedPolicy(environmentId)?.ui);
}

/** App-wide surfaces (shell, Settings, palette) follow the same environment as global shortcuts. */
export function usePrimaryUiSurfaces(): UiSurfaces {
  return resolveUiSurfaces(useAtomValue(globalUiPolicyAtom));
}
