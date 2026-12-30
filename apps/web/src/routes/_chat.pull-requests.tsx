import { createFileRoute } from "@tanstack/react-router";

import { PullRequestsPage } from "../components/pullRequest/PullRequestsPage";
import { pullRequestsSearchFromUrl } from "../components/pullRequest/pullRequestsSearch.logic";

export const Route = createFileRoute("/_chat/pull-requests")({
  validateSearch: pullRequestsSearchFromUrl,
  component: PullRequestsPage,
});
