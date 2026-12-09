import { createFileRoute } from "@tanstack/react-router";

import { dailyPageSearchFromUrl } from "../components/daily/dailySummary.logic";
import { DailyPage } from "../components/daily/DailyPage";

export const Route = createFileRoute("/_chat/daily")({
  validateSearch: dailyPageSearchFromUrl,
  component: function DailyRoute() {
    return <DailyPage search={Route.useSearch()} />;
  },
});
