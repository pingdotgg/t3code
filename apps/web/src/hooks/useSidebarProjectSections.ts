import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { useUpdatePrimarySettings } from "./useSettings";
import { primaryServerSettingsAtom } from "../state/server";
import { normalizeSidebarProjectSections } from "../sidebarProjectSections";

const primarySidebarProjectSectionsAtom = Atom.make(
  (get): SidebarProjectSectionsConfig =>
    get(primaryServerSettingsAtom).sidebarProjectSections ?? DEFAULT_SIDEBAR_PROJECT_SECTIONS,
).pipe(Atom.withLabel("primary-sidebar-project-sections"));

interface OptimisticSectionsState {
  readonly baseServerConfig: SidebarProjectSectionsConfig | null;
  readonly pendingConfig: SidebarProjectSectionsConfig | null;
}

const useOptimisticSectionsStore = create<OptimisticSectionsState>(() => ({
  baseServerConfig: null,
  pendingConfig: null,
}));

export function useSidebarProjectSections(): {
  readonly config: SidebarProjectSectionsConfig;
  readonly saveConfig: (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => void;
} {
  const serverConfig = useAtomValue(primarySidebarProjectSectionsAtom);
  const optimistic = useOptimisticSectionsStore();
  const updatePrimarySettings = useUpdatePrimarySettings();

  const effectiveConfig =
    optimistic.pendingConfig !== null && optimistic.baseServerConfig === serverConfig
      ? optimistic.pendingConfig
      : serverConfig;

  const config = normalizeSidebarProjectSections(effectiveConfig);

  const saveConfig = (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => {
    const normalized = normalizeSidebarProjectSections(next);
    useOptimisticSectionsStore.setState({
      baseServerConfig: serverConfig,
      pendingConfig: normalized,
    });
    updatePrimarySettings(
      { sidebarProjectSections: normalized },
      {
        onSaved: () => {
          options?.onSaved?.();
        },
        onFailed: () => {
          if (useOptimisticSectionsStore.getState().pendingConfig === normalized) {
            useOptimisticSectionsStore.setState({
              baseServerConfig: null,
              pendingConfig: null,
            });
          }
          options?.onFailed?.();
        },
      },
    );
  };

  return { config, saveConfig };
}
