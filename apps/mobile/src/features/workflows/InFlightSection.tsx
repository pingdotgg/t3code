import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import {
  clearAllInFlightItems,
  clearInFlightItem,
  formatInFlightElapsed,
  restoreClearedInFlightItems,
  selectInFlightSnapshot,
  type InFlightEnvironmentInput,
  type InFlightItem,
} from "@t3tools/client-runtime/state/in-flight";
import type { EnvironmentId, WorkflowRunsSnapshot } from "@t3tools/contracts";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const STATUS_TEXT_CLASS = {
  "needs-you": "text-warning-foreground",
  running: "text-primary",
  waiting: "text-foreground-muted",
} as const;

function statusWord(status: InFlightItem["status"], gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "needs-you":
      return gt("Needs you");
    case "running":
      return gt("Running");
    case "waiting":
      return gt("Waiting");
  }
}

function InFlightRow(props: {
  readonly item: InFlightItem;
  readonly elapsed: string;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { item } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, ${statusWord(item.status, gt)}`}
      className="gap-0.5 border-b border-border-subtle px-5 py-2.5 active:bg-subtle"
      onPress={() => {
        if (item.workflowRunId !== null) {
          navigation.navigate("WorkflowRun", {
            environmentId: item.environmentId,
            runId: item.workflowRunId,
          });
        }
      }}
    >
      <View className="flex-row items-center gap-2">
        <Text className={cn("font-t3-medium text-xs", STATUS_TEXT_CLASS[item.status])}>
          {statusWord(item.status, gt)}
        </Text>
        <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {item.title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Clear {title}", { title: item.title })}
          className="px-2 py-1 active:bg-subtle"
          onPress={props.onClear}
        >
          <Text className="text-xs text-foreground-muted">{gt("Clear")}</Text>
        </Pressable>
      </View>
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {item.reason ?? gt("Unknown")}
        </Text>
        <Text className="text-xs text-foreground-muted">{props.elapsed}</Text>
      </View>
    </Pressable>
  );
}

/**
 * Read-only roll-up of active workflow runs already loaded on this device. Clearing is local
 * and reversible; nothing here makes a request.
 */
export function InFlightSection(props: {
  readonly sections: ReadonlyArray<{
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly snapshot: WorkflowRunsSnapshot | null;
  }>;
  readonly nowMs?: number;
}) {
  const [mountNowMs] = useState(() => Date.now());
  const gt = useGT();
  const m = useMessages();
  const [cleared, setCleared] = useState<Record<string, string>>({});
  const environments: ReadonlyArray<InFlightEnvironmentInput> = props.sections.map(
    ({ environment, snapshot }) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      workflowSnapshot: snapshot,
    }),
  );
  const snapshot = selectInFlightSnapshot(environments, {
    nowMs: props.nowMs ?? mountNowMs,
    clearedSignatures: cleared,
    resolve: m,
  });
  if (snapshot.counts.total === 0 && snapshot.counts.cleared === 0) return null;
  return (
    <View className="border-b border-border-subtle pb-1">
      <View className="flex-row items-center gap-3 px-5 pb-1 pt-3">
        <Text className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted">
          {gt("In-flight")}
        </Text>
        {snapshot.counts.total > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Clear all")}
            className="px-1 py-0.5 active:bg-subtle"
            onPress={() => setCleared((current) => clearAllInFlightItems(current, snapshot.items))}
          >
            <Text className="text-xs text-foreground-muted">{gt("Clear all")}</Text>
          </Pressable>
        ) : null}
        {snapshot.counts.cleared > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Restore cleared")}
            className="px-1 py-0.5 active:bg-subtle"
            onPress={() => setCleared(restoreClearedInFlightItems())}
          >
            <Text className="text-xs text-foreground-muted">
              {gt("Restore cleared ({count})", { count: snapshot.counts.cleared })}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {snapshot.counts.total === 0 ? (
        <Text className="px-5 py-2 text-center text-xs text-foreground-muted">
          {m(msg("No active runs in loaded data"))}
        </Text>
      ) : (
        snapshot.groups.map((environmentGroup) => (
          <View key={environmentGroup.environmentId}>
            {snapshot.groups.length > 1 ? (
              <Text className="px-5 pb-0.5 pt-1 font-t3-medium text-2xs uppercase tracking-wide text-foreground-muted">
                {environmentGroup.label}
              </Text>
            ) : null}
            {environmentGroup.projects.map((projectGroup) => (
              <View key={projectGroup.key}>
                <Text className="px-5 pb-0.5 pt-1 text-2xs text-foreground-muted">
                  {projectGroup.projectTitle ?? m(msg("Unknown project"))}
                </Text>
                {projectGroup.bots.map((botGroup) => (
                  <View key={botGroup.key}>
                    {botGroup.botName !== null ? (
                      <Text className="px-5 text-2xs text-foreground-muted">
                        {botGroup.botName}
                      </Text>
                    ) : null}
                    {botGroup.items.map((item) => (
                      <InFlightRow
                        key={item.key}
                        item={item}
                        elapsed={formatInFlightElapsed(item.elapsedMs, m)}
                        onClear={() => setCleared((current) => clearInFlightItem(current, item))}
                      />
                    ))}
                  </View>
                ))}
              </View>
            ))}
          </View>
        ))
      )}
      <Text className="px-5 pb-2 pt-1 text-2xs text-foreground-muted/80">
        {m(msg("Only work already loaded on this device shows here."))}
      </Text>
    </View>
  );
}
