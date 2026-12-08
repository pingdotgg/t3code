import type { DesktopProfile } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { useEnvironmentQuery } from "~/state/query";
import {
  desktopProfilesStateAtom,
  getDesktopProfilesBridge,
  refreshDesktopProfilesState,
} from "~/state/desktopProfiles";

import { stackedThreadToast, toastManager } from "../ui/toast";

/** This app's profiles, or null outside the desktop app; `error` is set only when loading failed. */
export function useDesktopProfiles() {
  const bridge = getDesktopProfilesBridge();
  const query = useEnvironmentQuery(bridge ? desktopProfilesStateAtom : null);
  const state = bridge ? query.data : null;
  return {
    state,
    current: state?.profiles.find((profile) => profile.isCurrent) ?? null,
    error: bridge ? query.error : null,
    refresh: query.refresh,
  };
}

/** Runs a profile action, refreshes the list, and reports a failure in a toast. */
export function runProfileAction<A>(
  action: (bridge: NonNullable<ReturnType<typeof getDesktopProfilesBridge>>) => Promise<A>,
  failureTitle: string,
): Promise<A | null> {
  const bridge = getDesktopProfilesBridge();
  if (!bridge) return Promise.resolve(null);
  return action(bridge).then(
    (result) => {
      refreshDesktopProfilesState();
      return result;
    },
    (error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            error instanceof Error
              ? // Electron flattens main-process errors into "Error invoking remote method '…': Tag: text".
                error.message.replace(
                  /^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u,
                  "",
                )
              : m(msg("Something went wrong.")),
        }),
      );
      refreshDesktopProfilesState();
      return null;
    },
  );
}

export function openProfile(profile: DesktopProfile, target: "switch" | "window") {
  return runProfileAction(
    (bridge) => bridge.open({ id: profile.id, target }),
    m(msg`Could not open ${{ name: profile.name }}`),
  );
}
