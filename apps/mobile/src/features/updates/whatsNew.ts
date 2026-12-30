import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createMobileWhatsNew, type WhatsNewRequest } from "@t3tools/client-runtime/whats-new";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import Constants from "expo-constants";

import { isAppActive, subscribeAppActive } from "../../lib/appState";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadShells } from "../../state/threads";
import { WHATS_NEW_URL } from "./releaseConfig";

const requestAtom = Atom.make<WhatsNewRequest | null>(null).pipe(Atom.keepAlive);
const version = () => Constants.expoConfig?.version ?? "0.0.0";
let blockers = 0;

export function useWhatsNewRequest() {
  return useAtomValue(requestAtom);
}

/** For sheets outside root navigation: the announcement waits until the returned release runs. */
export function holdWhatsNew(): () => void {
  blockers += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    blockers -= 1;
    presentPendingWhatsNew();
  };
}

export const {
  install: installWhatsNew,
  presentPending: presentPendingWhatsNew,
  openLatest: openLatestWhatsNew,
} = createMobileWhatsNew({
  url: WHATS_NEW_URL,
  registry: appAtomRegistry,
  version,
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
  async loadPreferences() {
    const stored = await loadPreferences();
    return {
      existingInstall: Object.keys(stored).some(
        (key) => key !== "whatsNew" && key !== "whatsNewAfterUpdates",
      ),
      enabled: stored.whatsNewAfterUpdates !== false,
      lastSeenAppVersion: stored.whatsNew?.lastSeenAppVersion ?? null,
      lastSeenEntry: stored.whatsNew?.lastSeenEntry ?? null,
    };
  },
  record(lastSeenEntry) {
    void updatePreferences((current) => ({
      whatsNew: {
        ...current.whatsNew,
        lastSeenAppVersion: version(),
        ...(lastSeenEntry === null ? {} : { lastSeenEntry }),
      },
    }));
  },
  enabled() {
    const prefs = appAtomRegistry.get(mobilePreferencesAtom);
    return (
      !AsyncResult.isSuccess(prefs) ||
      (prefs.value.whatsNewAfterUpdates !== false &&
        prefs.value.whatsNew?.lastSeenAppVersion !== version())
    );
  },
  screen() {
    const state = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    const route = state?.routes[state.index];
    const params = route?.params as
      | { environmentId?: EnvironmentId; threadId?: ThreadId }
      | undefined;
    return {
      blocked:
        !isAppActive() || blockers > 0 || (route?.name !== "Home" && route?.name !== "Thread"),
      thread:
        route?.name === "Thread" && params?.environmentId && params.threadId
          ? scopeThreadRef(params.environmentId, params.threadId)
          : null,
    };
  },
  subscribe: (onChange) => [
    subscribeAppActive(onChange),
    appAtomRegistry.subscribe(mobilePreferencesAtom, onChange),
  ],
  present(request) {
    appAtomRegistry.set(requestAtom, request);
    rootNavigationRef.navigate("WhatsNew");
  },
});
