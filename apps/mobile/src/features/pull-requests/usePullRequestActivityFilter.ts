import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import type { PullRequestActivityVisibility } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  DEFAULT_ACTIVITY_FILTER,
  type ActivityFilter,
} from "@t3tools/client-runtime/pull-request-activity-filter";

const SHOW_EVERYTHING: PullRequestActivityVisibility = { bots: true, resolved: true };

/**
 * The order and bot and resolved visibility are saved preferences. A timeline link shows
 * everything for this screen only, until the user picks visibility themselves.
 */
export function usePullRequestActivityFilter(link: string | undefined) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [view, setView] = useState(() => ({
    kind: link === "commits" ? ("commits" as const) : DEFAULT_ACTIVITY_FILTER.kind,
    linkVisibility: link === "timeline" ? SHOW_EVERYTHING : null,
  }));
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const visibility =
    view.linkVisibility ?? saved?.pullRequestActivityVisibility ?? DEFAULT_ACTIVITY_FILTER;
  const filter: ActivityFilter = {
    kind: view.kind,
    newestFirst: saved?.pullRequestNewestFirst ?? DEFAULT_ACTIVITY_FILTER.newestFirst,
    bots: visibility.bots,
    resolved: visibility.resolved,
  };
  const visibilityChanged = (next: ActivityFilter) =>
    next.bots !== filter.bots || next.resolved !== filter.resolved;
  return {
    filter,
    setFilter: (next: ActivityFilter) => {
      if (visibilityChanged(next)) {
        void savePreferences({
          pullRequestActivityVisibility: { bots: next.bots, resolved: next.resolved },
        });
      }
      if (next.newestFirst !== filter.newestFirst) {
        void savePreferences({ pullRequestNewestFirst: next.newestFirst });
      }
      setView((current) => ({
        kind: next.kind,
        linkVisibility: visibilityChanged(next) ? null : current.linkVisibility,
      }));
    },
    showTimeline: () =>
      setView((current) => ({ ...current, kind: "all", linkVisibility: SHOW_EVERYTHING })),
    showCommits: () => setView((current) => ({ ...current, kind: "commits" })),
  };
}
