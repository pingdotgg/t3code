import { T, Var } from "gt-react";

import { RelativeTime } from "~/components/RelativeTime";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useClientSettings } from "~/hooks/useSettings";
import { formatFullTimestamp } from "~/timestampFormat";

/**
 * How old the listing on screen is, beside the refresh button: answers are kept and shown at once,
 * so the age is the honest part. The tooltip has the exact time it was read.
 */
export function IssueListUpdatedAt(props: { readonly fetchedAt: number | null }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (props.fetchedAt === null) return null;
  const readAt = new Date(props.fetchedAt).toISOString();
  return (
    <SharedTooltipTrigger
      render={
        <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs tabular-nums" />
      }
      label={
        <T>
          Read from the tracker <Var>{formatFullTimestamp(readAt, timestampFormat)}</Var>
        </T>
      }
    >
      <time dateTime={readAt} data-testid="issue-list-updated-at">
        <T>
          Updated{" "}
          <Var>
            <RelativeTime timestamp={readAt} />
          </Var>
        </T>
      </time>
    </SharedTooltipTrigger>
  );
}
