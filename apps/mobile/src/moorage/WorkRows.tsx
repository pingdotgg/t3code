/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  isOpenWork,
  type Milestone,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-sample-work";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { SymbolView } from "../components/ui/AppSymbol";
import { cn } from "../lib/cn";
import { STATE_COLOR } from "./work";

const KIND = { story: "Story", bug: "Bug", feature: "Feature", epic: "Epic" };
const PRIORITY = { p0: "Urgent", p1: "High", p2: "Medium", p3: "Low" };

function ago(hours: number) {
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

export function StateDot({
  state,
  size = 9,
}: {
  readonly state: WorkRow["state"];
  readonly size?: number;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: STATE_COLOR[state],
      }}
    />
  );
}

export function WorkRowView({
  row,
  projectName,
  selected,
  sidebar,
  onPress,
}: {
  readonly row: WorkRow;
  /** Given where rows of several Projects are listed together. */
  readonly projectName?: string | undefined;
  readonly selected?: boolean;
  readonly sidebar?: boolean;
  readonly onPress: () => void;
}) {
  const facts = [
    projectName,
    KIND[row.kind],
    row.area,
    PRIORITY[row.priority],
    row.size?.toUpperCase(),
  ].filter(Boolean);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: selected === true }}
      accessibilityLabel={`${row.number}, ${row.title}, ${row.stateLabel}`}
      onPress={onPress}
      className={cn(
        "flex-row gap-3 px-4 active:bg-row-hover",
        sidebar && "px-5",
        selected && "bg-thread-selected",
      )}
    >
      <View className="pt-4">
        <StateDot state={row.state} />
      </View>
      <View className="min-w-0 flex-1 gap-1 border-b border-border-subtle py-2.5">
        <View className="flex-row items-center gap-1.5">
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {row.number} · {facts.join(" · ")}
          </Text>
          <Text className="text-2xs tabular-nums text-foreground-muted">{ago(row.hoursAgo)}</Text>
        </View>
        <Text className="text-base leading-5 font-t3-medium text-foreground" numberOfLines={2}>
          {row.title}
        </Text>
        <Text className="text-xs text-foreground-muted">{row.stateLabel}</Text>
      </View>
    </Pressable>
  );
}

export function MilestoneRowView({
  milestone,
  projectName,
  members,
  onPress,
}: {
  readonly milestone: Milestone;
  readonly projectName?: string | undefined;
  readonly members: ReadonlyArray<WorkRow>;
  readonly onPress: () => void;
}) {
  const done = members.filter((row) => !isOpenWork(row)).length;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${milestone.title}, ${done} of ${members.length} done`}
      onPress={onPress}
      className="flex-row items-center gap-3 px-4 active:bg-row-hover"
    >
      <View className="min-w-0 flex-1 gap-2 border-b border-border-subtle py-3">
        {projectName ? (
          <Text className="-mb-1 text-xs text-foreground-muted">{projectName}</Text>
        ) : null}
        <Text className="text-base leading-5 font-t3-medium text-foreground" numberOfLines={2}>
          {milestone.title}
        </Text>
        <View className="flex-row items-center gap-2">
          <View className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle-strong">
            <View
              style={{
                width: `${members.length === 0 ? 0 : (done / members.length) * 100}%`,
                height: "100%",
                backgroundColor: STATE_COLOR.done,
              }}
            />
          </View>
          <Text className="text-xs tabular-nums text-foreground-muted">
            {done} of {members.length} done
          </Text>
        </View>
      </View>
      <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
