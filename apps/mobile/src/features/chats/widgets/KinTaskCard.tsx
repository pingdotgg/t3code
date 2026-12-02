import { KIN_DEVICE_COPY } from "@t3tools/client-runtime/kin/kinDevice";
import { memo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Chip } from "../../../components/ui/Chip";
import { cn } from "../../../lib/cn";
import { KIN_ONLY } from "../../../lib/kinOnly";
import { useOpenWorkspaceDetail } from "../../layout/useOpenWorkspaceDetail";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import {
  kinTaskCardWithoutThread,
  type KinTaskCardView,
  type KinTaskTone,
} from "@t3tools/client-runtime/kin/kinCardPresentation";

const TONE_CLASSES: Record<KinTaskTone, string> = {
  active: "text-foreground",
  attention: "text-warning-foreground",
  done: "text-foreground-secondary",
  muted: "text-foreground-muted",
};

/**
 * A delegated task; status updates in place. Tapping it opens the T3 thread doing the work, except
 * in a Kin-only app, which has no thread screen: there the card says how the work went and its
 * pull requests are the way to look closer.
 */
export const KinTaskCard = memo(function KinTaskCard(props: {
  readonly task: KinTaskCardView;
  /** The screen's safe link handler (`useOpenPullRequest`). */
  readonly onOpenLink: (url: string) => void;
}) {
  const task = KIN_ONLY ? kinTaskCardWithoutThread(props.task) : props.task;
  const openDetail = useOpenWorkspaceDetail();
  const open = task.open;
  const openThread = open === null ? undefined : () => openDetail({ name: "Thread", params: open });
  const prActions = task.pullRequests.map((pr) => ({ name: pr.url, label: `Open ${pr.label}` }));

  return (
    <Pressable
      accessible
      accessibilityRole={open === null ? undefined : "button"}
      accessibilityLabel={task.accessibilityLabel}
      accessibilityActions={prActions}
      onAccessibilityAction={(event) => {
        const pr = task.pullRequests.find((item) => item.url === event.nativeEvent.actionName);
        if (pr) props.onOpenLink(pr.url);
      }}
      onPress={openThread}
      className={cn(
        "gap-2.5 rounded-[20px] border border-border bg-card-alt p-4",
        open !== null && "active:opacity-80",
      )}
    >
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
        Task
      </Text>
      <Text textRole="headline" className="font-t3-bold text-foreground">
        {task.title}
      </Text>
      <Text textRole="footnote" className={cn("font-t3-medium", TONE_CLASSES[task.tone])}>
        {task.statusLabel}
      </Text>
      {task.working ? (
        // Static on purpose: a bar that animates for the whole task would repaint for minutes.
        <View className="h-1 overflow-hidden rounded-full bg-primary/20">
          <View className="h-1 w-1/3 rounded-full bg-primary/60" />
        </View>
      ) : null}
      {task.lines.map((line) =>
        line.role === "detail" ? (
          <Text
            key={line.role}
            textRole="footnote"
            numberOfLines={4}
            className="text-foreground-secondary"
          >
            {line.text}
          </Text>
        ) : (
          <Text
            key={line.role}
            textRole="caption"
            numberOfLines={4}
            className="text-foreground-muted"
          >
            {line.text}
          </Text>
        ),
      )}
      {task.unknownEnvironment ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {KIN_DEVICE_COPY.unknownEnvironment("phone")}
        </Text>
      ) : null}
      {task.pullRequests.length === 0 && task.model === null ? null : (
        <View className="flex-row flex-wrap items-center gap-2">
          {task.pullRequests.map((pr) => (
            <Chip
              key={pr.url}
              size="small"
              icon={PullRequestGlyph.pullRequest}
              label={pr.label}
              accessibilityLabel={`Open ${pr.label}`}
              onPress={() => props.onOpenLink(pr.url)}
            />
          ))}
          {task.model === null ? null : (
            <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
              {task.model}
            </Text>
          )}
        </View>
      )}
    </Pressable>
  );
});
