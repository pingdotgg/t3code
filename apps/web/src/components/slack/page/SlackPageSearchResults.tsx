import type { EnvironmentId, SlackRow } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentQuery } from "~/state/query";
import { slackEnvironment } from "~/state/slack";

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../../ui/empty";
import { SlackRowList } from "../SlackRowList";
import { SlackPageQueryBody, SlackPageSection } from "./SlackPageListColumn";
import { groupSlackSearchRows } from "./slackPage.logic";

interface SlackPageSearchResultsProps {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly selectedConversationKey: string | null;
  readonly onOpenRow: (row: SlackRow) => void;
}

export function SlackPageSearchResults({
  environmentId,
  query,
  selectedConversationKey,
  onOpenRow,
}: SlackPageSearchResultsProps) {
  const gt = useGT();
  const search = useEnvironmentQuery(slackEnvironment.search({ environmentId, input: { query } }));

  const section = (label: string, rows: ReadonlyArray<SlackRow>) =>
    rows.length === 0 ? null : (
      <SlackPageSection label={label}>
        <SlackRowList
          environmentId={environmentId}
          rows={rows}
          grouping="flat"
          dismissible={false}
          selectedConversationKey={selectedConversationKey}
          onOpenRow={onOpenRow}
          empty={null}
        />
      </SlackPageSection>
    );

  return (
    <SlackPageQueryBody query={search} failedTitle={gt("Couldn't search Slack")}>
      {(result) => {
        if (result.hits.length === 0) {
          return (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>{gt("No messages match")}</EmptyTitle>
                <EmptyDescription>
                  {gt("Try fewer words, or Slack filters like in:#channel or from:@name")}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          );
        }
        // A hit's unread flag is its whole conversation's, not the hit's own.
        // The answer's own time, so a re-render later in the day does not regroup the same hits.
        const groups = groupSlackSearchRows(
          result.hits.map((hit) => ({ ...hit.row, unread: false })),
          new Date(search.dataUpdatedAt),
        );
        return (
          <>
            {section(
              gt("Today and yesterday · {count}", { count: groups.recent.length }),
              groups.recent,
            )}
            {section(gt("Older · {count}", { count: groups.older.length }), groups.older)}
          </>
        );
      }}
    </SlackPageQueryBody>
  );
}
