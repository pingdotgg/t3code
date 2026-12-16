import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_PR_LIST_CONTROLS,
  type PullRequestListControls,
  type PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";

import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";

/** apps/mobile's usePullRequestListControls: the list's environment and per-scope filters. */
export function usePullRequestListControls() {
  const saved = useAtomValue(preferencesAtom).pullRequestListFilters;
  const controlsFor = (environment: string | null) =>
    saved.controls[environment ?? ""] ?? DEFAULT_PR_LIST_CONTROLS;
  const setEnvironmentId = (environmentId: string | null) =>
    savePreferences({
      pullRequestListFilters: { ...readPreferences().pullRequestListFilters, environmentId },
    });
  const setControls = (environment: string | null, controls: PullRequestListControls) => {
    const current = readPreferences().pullRequestListFilters;
    return savePreferences({
      pullRequestListFilters: {
        ...current,
        controls: { ...current.controls, [environment ?? ""]: controls },
      },
    });
  };
  /** Applies a view's environment and controls in one write, keeping other scopes' controls. */
  const applyView = (view: PullRequestSavedView) => {
    const current = readPreferences().pullRequestListFilters;
    return savePreferences({
      pullRequestListFilters: {
        environmentId: view.environmentId,
        controls: { ...current.controls, [view.environmentId ?? ""]: view.controls },
      },
    });
  };
  return {
    environmentId: saved.environmentId,
    controlsFor,
    setEnvironmentId,
    setControls,
    applyView,
  } as const;
}
