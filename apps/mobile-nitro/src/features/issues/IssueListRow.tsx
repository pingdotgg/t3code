import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { msg } from "gt-i18n";
import { memo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ForgeListRow } from "../forge/ForgeListRow.tsx";
import { IssueStateGlyph } from "./IssueStateGlyph.tsx";

const COUNT_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  flexShrink: 0,
  marginLeft: 6,
};

function Count(props: { readonly icon: string; readonly count: number }) {
  const theme = useTheme();
  return (
    <View layout={COUNT_LAYOUT}>
      <Icon name={props.icon} size={12} color={theme.iconMuted} />
      <Text fontSize={11} color={theme.secondary}>
        {String(props.count)}
      </Text>
    </View>
  );
}

/**
 * apps/mobile's IssueListRow: state glyph, author and key, title, two labels and the comment
 * count. Browse nests a sub-issue under its parent and marks blocked issues.
 */
export const IssueListRow = memo(function IssueListRow(props: {
  readonly entry: EnvironmentIssueEntry;
  readonly nowMs: number;
  readonly selected: boolean;
  readonly depth?: number;
  readonly subIssueCount?: number;
  readonly blocked?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const subIssueCount = props.subIssueCount ?? 0;
  // A Linear key already names its team; a git host's number needs the repository.
  const keyNamesScope = entry.displayKey.startsWith(`${entry.scope}-`);
  const hasTrailing = props.blocked === true || subIssueCount > 0 || entry.commentCount > 0;
  return (
    <ForgeListRow
      icon=""
      iconColor={theme.iconMuted}
      leading={
        <View layout={props.depth ? { marginLeft: props.depth * 20 } : {}}>
          <IssueStateGlyph state={entry.state} size={20} />
        </View>
      }
      author={entry.author}
      scope={keyNamesScope ? entry.displayKey : entry.scope}
      {...(keyNamesScope ? {} : { number: entry.displayKey })}
      updatedAt={entry.updatedAt}
      nowMs={props.nowMs}
      title={entry.title}
      labels={entry.labels}
      selected={props.selected}
      trailing={
        hasTrailing ? (
          <>
            {props.blocked === true ? (
              <Text
                fontSize={11}
                fontWeight="medium"
                color={theme.danger}
                layout={{ flexShrink: 0, marginLeft: 6 }}
              >
                {m(msg({ context: "issue status badge" })`Blocked`)}
              </Text>
            ) : null}
            {subIssueCount > 0 ? <Count icon="list.number" count={subIssueCount} /> : null}
            {entry.commentCount > 0 ? (
              <Count icon="bubble.left" count={entry.commentCount} />
            ) : null}
          </>
        ) : undefined
      }
      onPress={props.onPress}
    />
  );
});
