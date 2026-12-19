import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { create, useStore } from "zustand";

import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { useUpdatePrimarySettings } from "./useSettings";
import { primaryServerSettingsAtom } from "../state/server";
import { normalizeSidebarProjectSections } from "../sidebarProjectSections";

const OPTIMISTIC_SYNC_TIMEOUT_MS = 4_000;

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
).pipe(Atom.withLabel("primary-sidebar-project-sections"), Atom.withEquality(sameSectionsConfig));

interface OptimisticSectionsState {
  readonly latestSeq: number;
  readonly inFlightCount: number;
  readonly baseServerConfig: SidebarProjectSectionsConfig | null;
  readonly pendingConfig: SidebarProjectSectionsConfig | null;
  readonly supersededConfigs: readonly SidebarProjectSectionsConfig[];
  readonly awaitingStreamEcho: boolean;
}

const INITIAL_OPTIMISTIC_STATE: OptimisticSectionsState = {
  latestSeq: 0,
  inFlightCount: 0,
  baseServerConfig: null,
  pendingConfig: null,
  supersededConfigs: [],
  awaitingStreamEcho: false,
};

export function createSidebarProjectSectionsOptimisticController(deps: {
  readonly readServerConfig: () => SidebarProjectSectionsConfig;
  readonly subscribeServerConfig: (
    listener: (next: SidebarProjectSectionsConfig) => void,
  ) => () => void;
  readonly timeoutMs?: number;
}) {
  const timeoutMs = deps.timeoutMs ?? OPTIMISTIC_SYNC_TIMEOUT_MS;
  const store = create<OptimisticSectionsState>(() => INITIAL_OPTIMISTIC_STATE);
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeStream: (() => void) | null = null;

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const clearOptimisticState = (inFlightCount = 0) => {
    clearFallbackTimer();
    store.setState({
      inFlightCount,
      baseServerConfig: null,
      pendingConfig: null,
      supersededConfigs: [],
      awaitingStreamEcho: false,
    });
  };

  const isStaleServerValue = (
    serverValue: SidebarProjectSectionsConfig,
    state: OptimisticSectionsState,
  ): boolean => {
    if (state.pendingConfig === null) return false;
    if (sameSectionsConfig(serverValue, state.pendingConfig)) return false;
    if (
      state.baseServerConfig !== null &&
      sameSectionsConfig(serverValue, state.baseServerConfig)
    ) {
      return true;
    }
    return state.supersededConfigs.some((prior) => sameSectionsConfig(serverValue, prior));
  };

  const ensureStreamSubscription = () => {
    if (unsubscribeStream !== null) return;
    unsubscribeStream = deps.subscribeServerConfig((rawServer) => {
      const state = store.getState();
      if (state.pendingConfig === null || state.inFlightCount > 0 || !state.awaitingStreamEcho) {
        return;
      }
      const nextServer = normalizeSidebarProjectSections(rawServer);
      if (!isStaleServerValue(nextServer, state)) {
        clearOptimisticState(0);
      }
    });
  };

  const beginSave = (next: SidebarProjectSectionsConfig) => {
    ensureStreamSubscription();
    clearFallbackTimer();
    const normalized = normalizeSidebarProjectSections(next);
    const prev = store.getState();
    const seq = prev.latestSeq + 1;
    const baseServerConfig =
      prev.inFlightCount === 0 && !prev.awaitingStreamEcho
        ? normalizeSidebarProjectSections(deps.readServerConfig())
        : (prev.baseServerConfig ?? normalizeSidebarProjectSections(deps.readServerConfig()));
    const supersededConfigs =
      prev.pendingConfig !== null && (prev.inFlightCount > 0 || prev.awaitingStreamEcho)
        ? [...prev.supersededConfigs, prev.pendingConfig]
        : [];
    store.setState({
      latestSeq: seq,
      inFlightCount: prev.inFlightCount + 1,
      baseServerConfig,
      pendingConfig: normalized,
      supersededConfigs,
      awaitingStreamEcho: false,
    });
    return { seq, normalized };
  };

  const markSaved = (seq: number) => {
    const current = store.getState();
    const nextInFlight = Math.max(0, current.inFlightCount - 1);
    if (nextInFlight > 0) {
      store.setState({ inFlightCount: nextInFlight });
      return;
    }
    const liveServer = normalizeSidebarProjectSections(deps.readServerConfig());
    if (!isStaleServerValue(liveServer, current)) {
      clearOptimisticState(0);
      return;
    }

    store.setState({
      inFlightCount: 0,
      awaitingStreamEcho: true,
    });
    clearFallbackTimer();
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      const latest = store.getState();
      if (latest.latestSeq === seq && latest.inFlightCount === 0 && latest.awaitingStreamEcho) {
        clearOptimisticState(0);
      }
    }, timeoutMs);
  };

  const markFailed = (seq: number) => {
    const current = store.getState();
    const nextInFlight = Math.max(0, current.inFlightCount - 1);
    if (current.latestSeq === seq) {
      clearOptimisticState(nextInFlight);
    } else {
      store.setState({ inFlightCount: nextInFlight });
    }
  };

  const resolveConfig = (
    serverConfig: SidebarProjectSectionsConfig,
  ): SidebarProjectSectionsConfig =>
    store.getState().pendingConfig ?? normalizeSidebarProjectSections(serverConfig);

  const dispose = () => {
    clearFallbackTimer();
    unsubscribeStream?.();
    unsubscribeStream = null;
    store.setState(INITIAL_OPTIMISTIC_STATE);
  };

  return {
    store,
    beginSave,
    markSaved,
    markFailed,
    resolveConfig,
    dispose,
  };
}

const defaultOptimisticController = createSidebarProjectSectionsOptimisticController({
  readServerConfig: () => appAtomRegistry.get(primarySidebarProjectSectionsAtom),
  subscribeServerConfig: (listener) =>
    subscribeAtomChanges(primarySidebarProjectSectionsAtom, listener),
});

export function useSidebarProjectSections(): {
  readonly config: SidebarProjectSectionsConfig;
  readonly saveConfig: (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => void;
} {
  const serverConfig = useAtomValue(primarySidebarProjectSectionsAtom);
  const pendingConfig = useStore(defaultOptimisticController.store, (state) => state.pendingConfig);
  const updatePrimarySettings = useUpdatePrimarySettings();

  const effectiveConfig = pendingConfig ?? normalizeSidebarProjectSections(serverConfig);

  const saveConfig = (
    next: SidebarProjectSectionsConfig,
    options?: { readonly onSaved?: () => void; readonly onFailed?: () => void },
  ) => {
    const { seq, normalized } = defaultOptimisticController.beginSave(next);
    updatePrimarySettings(
      { sidebarProjectSections: normalized },
      {
        onSaved: () => {
          defaultOptimisticController.markSaved(seq);
          options?.onSaved?.();
        },
        onFailed: () => {
          defaultOptimisticController.markFailed(seq);
          options?.onFailed?.();
        },
      },
    );
  };

  return { config: effectiveConfig, saveConfig };
}
