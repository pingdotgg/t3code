import {
  linearAgentIndicatorShortLabel,
  linearAgentIndicatorState,
  type LinearAgentIndicatorState,
} from "@t3tools/client-runtime/linear-agent/presentation";
import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Image, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { useLinearAgentLink } from "../../state/linearAgent.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { sourceControlMarks } from "../settings/sourceControlIcons/index.ts";

const MARK_SIZE = 16;
const DOT_SIZE = 8;

function stateColor(theme: Theme, state: LinearAgentIndicatorState): string {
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

/** The Linear mark with a dot for the session's state. */
function LinearMark(props: { readonly state: LinearAgentIndicatorState }) {
  const theme = useTheme();
  const mark = sourceControlMarks["tracker-linear"];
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
export function LinearAgentBadge(props: { readonly link: LinearAgentSessionLink }) {
  return <LinearMark state={linearAgentIndicatorState(props.link.state)} />;
}

/** A bar for a thread or run screen: the state, and a way to open the issue in Linear. */
function LinearAgentBar(props: { readonly link: LinearAgentSessionLink }) {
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
        <LinearMark state={linearAgentIndicatorState(link.state)} />
        <Text
          fontSize={14}
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {`${link.issueIdentifier} · ${linearAgentIndicatorShortLabel(link.state, m)}`}
        </Text>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {m(msg("Open in Linear"))}
        </Text>
        <Icon name="arrow.up.right" size={12} color={theme.chevron} />
      </View>
    </Pressable>
  );
}

/** Renders only for a thread or run a Linear session started. */
export function LinearAgentThreadBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly runId: PipelineRunId | null;
}) {
  const link = useLinearAgentLink(props.environmentId, props.threadId, props.runId);
  return link === null ? null : <LinearAgentBar link={link} />;
}
