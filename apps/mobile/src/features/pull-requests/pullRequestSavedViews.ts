import type { Preferences, PullRequestSavedView } from "../../persistence/mobile-preferences";

export {
  pullRequestViewMatches,
  type PullRequestSavedViewScope,
} from "@t3tools/client-runtime/pull-request-list";

/** Apply environment and controls in one preference write, retaining other environments' controls. */
export function pullRequestSavedViewPreferences(current: Preferences, view: PullRequestSavedView) {
  return {
    pullRequestListFilters: {
      environmentId: view.environmentId,
      controls: {
        ...current.pullRequestListFilters?.controls,
        [view.environmentId ?? ""]: view.controls,
      },
    },
  };
}
