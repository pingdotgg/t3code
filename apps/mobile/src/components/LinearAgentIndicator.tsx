import {
  linearAgentIndicatorLabel,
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
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { cn } from "../lib/cn";
import { useLinearAgentLink } from "../state/linearAgent";
import { IssueTrackerMark } from "../features/settings/components/IssueTrackerSection";
import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";

const DOT_CLASS: Record<LinearAgentIndicatorState, string> = {
  working: "bg-adaptive-sky-600-400",
  "awaiting-input": "bg-adaptive-amber-600-400",
  done: "bg-adaptive-emerald-600-400",
  error: "bg-adaptive-rose-600-400",
  stopped: "bg-foreground-muted",
};

function LinearMark(props: { readonly state: LinearAgentIndicatorState }) {
  return (
    <View className="size-[18px] items-center justify-center">
      <IssueTrackerMark tracker="linear" />
      <View
        className={cn(
          "absolute -top-0.5 -right-0.5 size-2 rounded-full border border-background",
          DOT_CLASS[props.state],
        )}
      />
    </View>
  );
}

/** The Linear mark with the session's state, as a small badge for list rows. */
export function LinearAgentBadge(props: { readonly link: LinearAgentSessionLink }) {
  const m = useMessages();
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`${linearAgentIndicatorLabel(props.link.state, m)} · ${props.link.issueIdentifier}`}
    >
      <LinearMark state={linearAgentIndicatorState(props.link.state)} />
    </View>
  );
}

/** A bar for a thread or run screen: the state, and a way to open the issue in Linear. */
export function LinearAgentBar(props: {
  readonly link: LinearAgentSessionLink;
  /** Space the native header covers, when nothing above the bar clears it. */
  readonly topInset?: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { link } = props;
  const label = linearAgentIndicatorShortLabel(link.state, m);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt`Open ${{ issue: link.issueIdentifier }} in Linear. ${{ state: label }}`}
      onPress={() => void tryOpenExternalUrl(link.url)}
      className="flex-row items-center gap-2 border-b border-border-subtle px-4 pb-2 active:opacity-70"
      style={{ paddingTop: (props.topInset ?? 0) + 8 }}
    >
      <LinearMark state={linearAgentIndicatorState(link.state)} />
      <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground-secondary">
        {link.issueIdentifier} · {label}
      </Text>
      <Text className="text-sm font-t3-medium text-foreground">{gt`Open in Linear`}</Text>
      <SymbolView
        name="arrow.up.right"
        size={12}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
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
