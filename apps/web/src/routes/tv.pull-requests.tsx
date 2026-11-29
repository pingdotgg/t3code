import { createFileRoute } from "@tanstack/react-router";
import { TvPullRequestsPage } from "~/components/tv/TvPullRequestsPage";

export const Route = createFileRoute("/tv/pull-requests")({
  validateSearch: (search): { selectedUrl?: string } =>
    typeof search.selectedUrl === "string"
      ? { selectedUrl: search.selectedUrl.slice(0, 4096) }
      : {},
  component: TvPage,
});

function TvPage() {
  const search = Route.useSearch();
  return <TvPullRequestsPage key={search.selectedUrl} {...search} />;
}
