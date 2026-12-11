import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { reviewBlockMarkdown, type ReviewRow } from "./agentReviewSheet";

/** One changed block: what it was, what the agent made of it, and the choices that fit its state. */
export function SpacesAgentReviewRow(props: {
  readonly row: ReviewRow;
  readonly busy: boolean;
  /** Reject and undoing a reject write the page, which has unsaved edits. */
  readonly locked: boolean;
  readonly onKeep: () => void;
  readonly onReject: () => void;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const { row, busy, locked } = props;
  const { change, state, before, after } = row.item;
  const [expanded, setExpanded] = useState(false);
  const kind =
    row.kind === "added"
      ? gt`Added`
      : row.kind === "removed"
        ? gt`Removed`
        : row.kind === "moved"
          ? gt`Moved to another page`
          : gt`Changed`;
  const status =
    state === "kept"
      ? gt`Kept`
      : state === "rejected"
        ? gt`Rejected`
        : state === "edited_since"
          ? gt`Edited since`
          : null;
  const empty = gt`Empty`;
  const full = {
    before: reviewBlockMarkdown(change.before),
    after: reviewBlockMarkdown(change.after),
  };
  return (
    <View className="gap-2 rounded-2xl bg-grouped-card p-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t2-bold text-foreground">{kind}</Text>
        {status === null ? null : <Text className="text-sm text-foreground-muted">{status}</Text>}
      </View>
      {state === "edited_since" ? (
        <Text className="text-xs text-foreground-muted">
          {gt`This block changed after the agent's edit.`}
        </Text>
      ) : null}
      {row.kind === "added" ? null : (
        <Text
          className="text-sm text-foreground-muted"
          numberOfLines={expanded ? undefined : 3}
          selectable={expanded}
        >
          {expanded ? full.before || empty : before || empty}
        </Text>
      )}
      {row.kind === "removed" ? null : (
        <Text
          className="text-sm text-foreground"
          numberOfLines={expanded ? undefined : 3}
          selectable={expanded}
        >
          {expanded ? full.after || empty : after || empty}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <ControlPill
          variant="pill"
          label={expanded ? gt`Show less` : gt`Show more`}
          onPress={() => setExpanded(!expanded)}
        />
        {row.keep ? (
          <ControlPill variant="pill" label={gt`Keep`} disabled={busy} onPress={props.onKeep} />
        ) : null}
        {row.reject ? (
          <ControlPill
            variant="pill"
            label={gt`Reject`}
            disabled={busy || locked}
            onPress={props.onReject}
          />
        ) : null}
        {row.undo === null ? null : (
          <ControlPill
            variant="pill"
            label={gt`Undo`}
            disabled={busy || (locked && row.undo === "reject")}
            onPress={props.onUndo}
          />
        )}
      </View>
    </View>
  );
}
