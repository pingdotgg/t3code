import { createFileRoute } from "@tanstack/react-router";

import {
  ExplorePage,
  readExploreTab,
  type ExploreTab,
} from "../components/capy/explore/ExplorePage";

function ExploreRoute() {
  const { tab } = Route.useSearch();
  return <ExplorePage tab={tab ?? "plugins"} />;
}

export const Route = createFileRoute("/_chat/explore")({
  validateSearch: (raw: Record<string, unknown>): { tab?: ExploreTab } =>
    raw.tab === undefined ? {} : { tab: readExploreTab(raw.tab) },
  component: ExploreRoute,
});
