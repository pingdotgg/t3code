import { slackConversationKey, type EnvironmentId, type SlackRow } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { SlackConversationRow } from "./SlackConversationRow";
import { groupSlackRows } from "./slackPresentation.logic";
import { useSlackActivity } from "./useSlackActivity";
import { useSlackDismiss } from "./useSlackDismiss";

interface SlackRowListProps {
  readonly environmentId: EnvironmentId;
  /** Newest first. */
  readonly rows: ReadonlyArray<SlackRow>;
  readonly grouping: "new-earlier" | "flat";
  readonly dismissible: boolean;
  /** `slackConversationKey` of the conversation open in a reader. */
  readonly selectedConversationKey?: string | null;
  readonly onOpenRow: (row: SlackRow) => void;
  /** Shown when `rows` is empty. */
  readonly empty: ReactNode;
}

export function SlackRowList({
  environmentId,
  rows,
  grouping,
  dismissible,
  selectedConversationKey = null,
  onOpenRow,
  empty,
}: SlackRowListProps) {
  const gt = useGT();
  const dismissal = useSlackDismiss(environmentId);
  const status = useSlackActivity(environmentId).state?.status;
  const viewerId =
    status?._tag === "connected" || status?._tag === "reconnecting" ? status.userId : undefined;
  if (rows.length === 0) return <>{empty}</>;

  const onDismiss = dismissible && dismissal.allowed ? dismissal.dismiss : undefined;
  const list = (items: ReadonlyArray<SlackRow>) => (
    <div role="list" className="flex flex-col">
      {items.map((row) => (
        <SlackConversationRow
          key={row.key}
          environmentId={environmentId}
          row={row}
          selected={
            selectedConversationKey !== null &&
            slackConversationKey(row.ref) === selectedConversationKey
          }
          viewerId={viewerId}
          onOpen={onOpenRow}
          onDismiss={onDismiss}
        />
      ))}
    </div>
  );

  if (grouping === "flat") return list(rows);

  const groups = groupSlackRows(rows);
  const section = (label: string, items: ReadonlyArray<SlackRow>) =>
    items.length === 0 ? null : (
      <section aria-label={label} className="pb-1">
        <h3 className="select-none px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
          {label}
        </h3>
        {list(items)}
      </section>
    );
  return (
    <>
      {section(gt("New"), groups.fresh)}
      {section(gt("Earlier"), groups.earlier)}
    </>
  );
}
