import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { useUpdatePrimarySettings } from "./useSettings";
import { primaryServerSettingsAtom } from "../state/server";
import { normalizeSidebarProjectSections } from "../sidebarProjectSections";

function sameSectionsConfig(
  left: SidebarProjectSectionsConfig,
  right: SidebarProjectSectionsConfig,
): boolean {
  if (left === right) return true;
  if (left.sections.length !== right.sections.length) return false;
  for (let index = 0; index < left.sections.length; index += 1) {
    const a = left.sections[index]!;
    const b = right.sections[index]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.parentId !== b.parentId ||
      a.order !== b.order ||
      a.color !== b.color ||
      a.icon !== b.icon
    ) {
      return false;
    }
  }
  const leftKeys = Object.keys(left.projectSectionByKey);
  const rightKeys = Object.keys(right.projectSectionByKey);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.projectSectionByKey[key] !== right.projectSectionByKey[key]) return false;
  }
  return true;
}

const primarySidebarProjectSectionsAtom = Atom.make(
  (get): SidebarProjectSectionsConfig =>
    get(primaryServerSettingsAtom).sidebarProjectSections ?? DEFAULT_SIDEBAR_PROJECT_SECTIONS,
).pipe(Atom.withLabel("primary-sidebar-project-sections"), Atom.withEquality(Equal.equals));

interface OptimisticSectionsState {
  readonly latestSeq: number;
  readonly inFlightCount: number;
  readonly pendingConfig: SidebarProjectSectionsConfig | null;
  /** Snapshot of `serverConfig` when the latest write settled, to keep optimistic state until the stream catches up. */
  readonly settledBaseConfig: SidebarProjectSectionsConfig | null;
}

const useOptimisticSectionsStore = create<OptimisticSectionsState>(() => ({
  latestSeq: 0,
  inFlightCount: 0,
  pendingConfig: null,
  settledBaseConfig: null,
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

  const normalizedServer = normalizeSidebarProjectSections(serverConfig);

  let effectiveConfig = normalizedServer;
  if (optimistic.pendingConfig !== null) {
    if (optimistic.inFlightCount > 0) {
      // While any write is in flight, hold the latest optimistic snapshot so older acks
      // or unrelated ServerSettings updates never flash stale state.
      effectiveConfig = optimistic.pendingConfig;
    } else if (
      !sameSectionsConfig(normalizedServer, optimistic.pendingConfig) &&
      optimistic.settledBaseConfig !== null &&
      sameSectionsConfig(normalizedServer, optimistic.settledBaseConfig)
    ) {
      // Latest write succeeded; keep showing it briefly until the config stream delivers it.
      effectiveConfig = optimistic.pendingConfig;
    }
  }

  const saveConfig = (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => {
    const normalized = normalizeSidebarProjectSections(next);
    const prevState = useOptimisticSectionsStore.getState();
    const seq = prevState.latestSeq + 1;
    useOptimisticSectionsStore.setState({
      latestSeq: seq,
      inFlightCount: prevState.inFlightCount + 1,
      pendingConfig: normalized,
      settledBaseConfig: null,
    });
    updatePrimarySettings(
      { sidebarProjectSections: normalized },
      {
        onSaved: () => {
          const current = useOptimisticSectionsStore.getState();
          const nextInFlight = Math.max(0, current.inFlightCount - 1);
          const liveServer = normalizeSidebarProjectSections(
            appAtomRegistry.get(primarySidebarProjectSectionsAtom),
          );
          useOptimisticSectionsStore.setState({
            inFlightCount: nextInFlight,
            ...(current.latestSeq === seq && nextInFlight === 0
              ? { settledBaseConfig: liveServer }
              : {}),
          });
          options?.onSaved?.();
        },
        onFailed: () => {
          const current = useOptimisticSectionsStore.getState();
          const nextInFlight = Math.max(0, current.inFlightCount - 1);
          if (current.latestSeq === seq) {
            useOptimisticSectionsStore.setState({
              inFlightCount: nextInFlight,
              pendingConfig: null,
              settledBaseConfig: null,
            });
          } else {
            useOptimisticSectionsStore.setState({
              inFlightCount: nextInFlight,
            });
          }
          options?.onFailed?.();
        },
      },
    );
  };

  return { config: effectiveConfig, saveConfig };
}
