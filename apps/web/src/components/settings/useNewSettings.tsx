import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  computeUnseenSettings,
  EMPTY_UNSEEN_SETTINGS,
  ensureSeenSettingsBaseline,
  markSettingsSeen,
  NullableSeenSettingIdsSchema,
  SEEN_SETTING_IDS_STORAGE_KEY,
  type UnseenSettingsResult,
} from "./newSettings.logic";
import { ALL_TRACKABLE_SETTING_IDS, settingsNavGroups, type SettingsPath } from "./settingsSearch";
import {
  useAvailableSettingsSearchItems,
  useHasMcpGatewayEnvironment,
  useHasSecretProvidersEnvironment,
} from "./useAvailableSettingsSearchItems";

interface NewSettingsContextValue extends UnseenSettingsResult {
  readonly recordObserved: (id: string) => void;
}

const noop = () => undefined;

const NewSettingsContext = createContext<NewSettingsContextValue>({
  ...EMPTY_UNSEEN_SETTINGS,
  recordObserved: noop,
});

export function useSeenSettingIds(): ReadonlyArray<string> | null {
  const [seenIds] = useLocalStorage<ReadonlyArray<string> | null, ReadonlyArray<string> | null>(
    SEEN_SETTING_IDS_STORAGE_KEY,
    null,
    NullableSeenSettingIdsSchema,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- initializes the per-machine seen-settings baseline in localStorage on first launch
  useEffect(() => {
    if (seenIds === null) {
      ensureSeenSettingsBaseline(ALL_TRACKABLE_SETTING_IDS);
    }
  }, [seenIds]);

  return seenIds;
}

export function useNewSettingsState(): UnseenSettingsResult {
  const seenIds = useSeenSettingIds();
  const availableItems = useAvailableSettingsSearchItems();
  const hasSecretProviders = useHasSecretProvidersEnvironment();
  const hasMcpGateway = useHasMcpGatewayEnvironment();
  const visibleNavPaths = new Set<SettingsPath>(
    settingsNavGroups(hasSecretProviders, hasMcpGateway).flatMap((group) => group.paths),
  );
  return computeUnseenSettings({ seenIds, availableItems, visibleNavPaths });
}

export function NewSettingsVisitProvider({
  pathname,
  children,
}: {
  readonly pathname: string;
  readonly children: ReactNode;
}) {
  const state = useNewSettingsState();
  const observedByPathRef = useRef<Map<string, Set<string>>>(new Map());

  const recordObserved = (id: string) => {
    let observed = observedByPathRef.current.get(pathname);
    if (!observed) {
      observed = new Set();
      observedByPathRef.current.set(pathname, observed);
    }
    observed.add(id);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits viewport-observed new settings when leaving the page or closing the window
  useEffect(() => {
    const flushObserved = () => {
      const observed = observedByPathRef.current.get(pathname);
      if (!observed || observed.size === 0) return;
      observedByPathRef.current.delete(pathname);
      markSettingsSeen(observed);
    };

    window.addEventListener("pagehide", flushObserved);
    return () => {
      window.removeEventListener("pagehide", flushObserved);
      flushObserved();
    };
  }, [pathname]);

  const value: NewSettingsContextValue = {
    unseenIds: state.unseenIds,
    unseenSections: state.unseenSections,
    hasAny: state.hasAny,
    recordObserved,
  };

  return <NewSettingsContext value={value}>{children}</NewSettingsContext>;
}

export function useNewSettingIndicator<T extends HTMLElement>(id: string | undefined) {
  const { unseenIds, recordObserved } = useContext(NewSettingsContext);
  const isNew = id !== undefined && unseenIds.has(id);
  const [element, setElement] = useState<T | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes viewport visibility of highlighted settings via IntersectionObserver
  useEffect(() => {
    if (!isNew || !id || !element || typeof IntersectionObserver === "undefined") return;
    const root = element.closest("[data-settings-page-scroll]");
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            entry.intersectionRect.height > 0 &&
            entry.intersectionRect.width > 0
          ) {
            element.setAttribute("data-new-setting-observed", "true");
            recordObserved(id);
            observer.disconnect();
            return;
          }
        }
      },
      { root, threshold: [0, Number.EPSILON] },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, id, isNew, recordObserved]);

  return {
    isNew,
    indicatorRef: isNew ? setElement : undefined,
  };
}
