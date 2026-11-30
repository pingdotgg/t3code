import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentQuery } from "~/state/query";
import { slackEnvironment } from "~/state/slack";

export function SlackPageSearchStatus({
  environmentId,
  query,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: string | undefined;
}) {
  const gt = useGT();
  const search = useEnvironmentQuery(
    query === undefined ? null : slackEnvironment.search({ environmentId, input: { query } }),
  );
  let text = "";
  if (query !== undefined) {
    if (search.data !== null) {
      const count = search.data.hits.length;
      text =
        count === 0
          ? gt("No results")
          : gt("{count, plural, one {# result} other {# results}}", { count });
    } else if (search.error !== null) {
      text = gt("Couldn't search Slack");
    } else {
      text = gt("Searching…");
    }
  }
  return (
    <div role="status" className="sr-only">
      {text}
    </div>
  );
}
