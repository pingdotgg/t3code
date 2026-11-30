import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, IssueRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TvIssuesPage } from "~/components/tv/TvIssuesPage";

const decodeIssue = Schema.decodeUnknownOption(IssueRef);

export const Route = createFileRoute("/tv/issues")({
  validateSearch: (search): { environmentId?: EnvironmentId; issue?: IssueRef } => {
    const issue = decodeIssue(search.issue);
    return typeof search.environmentId === "string" &&
      search.environmentId.trim() &&
      Option.isSome(issue)
      ? { environmentId: EnvironmentId.make(search.environmentId), issue: issue.value }
      : {};
  },
  component: TvIssuesRoute,
});

function TvIssuesRoute() {
  const { environmentId, issue } = Route.useSearch();
  return (
    <TvIssuesPage
      key={JSON.stringify([environmentId, issue])}
      {...(environmentId && issue ? { linkedIssue: { environmentId, input: issue } } : {})}
    />
  );
}
