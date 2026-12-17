import {
  jiraAgentIndicatorShortLabel,
  jiraAgentIndicatorState,
  type JiraAgentIndicatorState,
} from "@t3tools/client-runtime/jira-agent/presentation";
import type {
  EnvironmentId,
  JiraAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Image, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { useJiraAgentLink } from "../../state/jiraAgent.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { sourceControlMarks } from "../settings/sourceControlIcons/index.ts";

const MARK_SIZE = 16;
const DOT_SIZE = 8;

function stateColor(theme: Theme, state: JiraAgentIndicatorState): string {
  switch (state) {
    case "working":
      return theme.working;
    case "awaiting-input":
      return theme.warning;
    case "done":
      return theme.done;
    case "error":
      return theme.closed;
    case "stopped":
      return theme.muted;
  }
}

/** The Jira mark with a dot for the session's state. */
function JiraMark(props: { readonly state: JiraAgentIndicatorState }) {
  const theme = useTheme();
  const mark = sourceControlMarks["tracker-jira"];
  return (
    <View layout={{ width: MARK_SIZE + 2, height: MARK_SIZE + 2, justifyContent: "center" }}>
      {mark === undefined ? (
        <Icon name="circle.dashed" size={MARK_SIZE} color={theme.icon} />
      ) : (
        <Image
          image={mark.image}
          resizeMode="contain"
          layout={{ width: MARK_SIZE, height: MARK_SIZE }}
          {...(mark.tinted ? { style: { tintColor: theme.icon } } : {})}
        />
      )}
      <View
        layout={{ position: "absolute", top: 0, right: 0, width: DOT_SIZE, height: DOT_SIZE }}
        style={{ background: stateColor(theme, props.state), cornerRadius: DOT_SIZE / 2 }}
      />
    </View>
  );
}

/** A small badge for list rows. */
export function JiraAgentBadge(props: { readonly link: JiraAgentSessionLink }) {
  return <JiraMark state={jiraAgentIndicatorState(props.link.state)} />;
}

/** A bar for a thread or run screen: the state, and a way to open the issue in Jira. */
function JiraAgentBar(props: { readonly link: JiraAgentSessionLink }) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  return (
    <Pressable onPress={() => openUrl(link.url)}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 14,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
          borderWidth: 1,
        }}
        style={{ background: theme.cardAlt, borderColor: theme.borderSubtle, cornerRadius: 20 }}
      >
        <JiraMark state={jiraAgentIndicatorState(link.state)} />
        <Text
          fontSize={14}
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {`${link.issueKey} · ${jiraAgentIndicatorShortLabel(link.state, m)}`}
        </Text>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {m(msg("Open in Jira"))}
        </Text>
        <Icon name="arrow.up.right" size={12} color={theme.chevron} />
      </View>
    </Pressable>
  );
}

/** Renders only for a thread or run a Jira session started. */
export function JiraAgentThreadBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly runId: PipelineRunId | null;
}) {
  const link = useJiraAgentLink(props.environmentId, props.threadId, props.runId);
  return link === null ? null : <JiraAgentBar link={link} />;
}
