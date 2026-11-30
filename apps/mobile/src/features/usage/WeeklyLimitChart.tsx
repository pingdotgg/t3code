import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { formatDateTimeShort } from "@t3tools/shared/usageFormat";
import { weeklyLimitPlot, type weeklyLimitMembers } from "@t3tools/shared/usageLimits";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { View, Pressable } from "react-native";
import { Circle, Line, Polygon, Polyline, Svg } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { withUniwind } from "uniwind";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

const ThemedLine = withUniwind(Line, {
  stroke: { fromClassName: "strokeClassName", styleProperty: "color" },
});

const GRID = [100, 75, 50, 25, 0];
const WIDTH = 320;
const HEIGHT = 144;
const INSET = 5;

export function WeeklyLimitChart({
  members,
  color,
  openDetails,
}: {
  readonly members: ReturnType<typeof weeklyLimitMembers>;
  readonly color: string;
  readonly openDetails: (member: ReturnType<typeof weeklyLimitMembers>[number]) => void;
}) {
  const gt = useGT();
  const [account, setAccount] = useState<string | null>(null);
  const options = members.map((member, index) => ({
    ...member,
    name: member.account.displayName ?? gt("Account {number}", { number: index + 1 }),
  }));
  const selected = options.find((member) => member.account.key === account) ?? options[0];
  if (!selected) return null;
  return (
    <View className="min-w-0 gap-2">
      {options.length > 1 && (
        <Menu
          actions={options.map((member) => ({
            id: member.account.key,
            title: member.name,
            state: member.account.key === selected.account.key ? "on" : "off",
          }))}
          onPressAction={({ nativeEvent }) => setAccount(nativeEvent.event)}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Usage limit account")}
            className="min-h-11 justify-center self-start rounded-lg bg-subtle px-3"
          >
            <Text>{selected.name}</Text>
          </Pressable>
        </Menu>
      )}
      <WeeklyLimitPlot member={selected} color={color} />
      <Pressable
        accessibilityRole="button"
        onPress={() => openDetails(selected)}
        className="min-h-11 justify-center self-start rounded-lg bg-subtle px-3"
      >
        <Text>{gt("Account details")}</Text>
      </Pressable>
    </View>
  );
}

function WeeklyLimitPlot({
  member,
  color,
}: {
  readonly member: ReturnType<typeof weeklyLimitMembers>[number];
  readonly color: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { cycle, account, window } = member;
  const history = account.history;
  const ready = useAtomValue(environmentPresentations.presentationsAtom, (presentations) => {
    const presentation = history && presentations.get(history.environmentId);
    return (
      presentation?.connection.phase === "connected" &&
      presentation.serverConfig?.environment.capabilities.usageLimitHistory === true
    );
  });
  const allowed = useEnvironmentScope(history?.environmentId ?? null, AuthOrchestrationReadScope);
  const reads = useEnvironmentQuery(
    ready && allowed && history
      ? serverEnvironment.usageLimitHistory({
          environmentId: history.environmentId,
          input: { target: history.target, windowId: window.id, resetsAt: cycle.resetsAt },
        })
      : null,
  );
  const plot = weeklyLimitPlot(member, reads.data ?? []);
  const x = (share: number) => INSET + share * (WIDTH - 2 * INSET);
  const y = (share: number) => INSET + (1 - share) * (HEIGHT - 2 * INSET);
  const linePoints = plot.points.map((point) => `${x(point.x)},${y(point.y)}`).join(" ");
  const first = plot.points[0];
  const last = plot.points.at(-1);
  const areaPoints =
    first && last && plot.points.length > 1
      ? `${x(first.x)},${y(0)} ${linePoints} ${x(last.x)},${y(0)}`
      : null;
  const stamp = (time: number) =>
    formatDateTimeShort(new Date(time).toISOString(), undefined, false, locale);
  const summary = gt("{used}% used · {expected}% expected", {
    used: plot.used,
    expected: plot.expected,
  });
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-foreground">{summary}</Text>
      <Text className="text-xs text-foreground-muted">
        {gt("Last reading {time}", { time: stamp(cycle.at) })}
      </Text>
      <View
        className="flex-row gap-2"
        accessible
        accessibilityRole="image"
        accessibilityLabel={summary}
      >
        <View className="justify-between">
          {GRID.map((value) => (
            <Text key={value} className="text-xs text-foreground-muted">
              {value}%
            </Text>
          ))}
        </View>
        <View className="min-w-0 flex-1">
          <Svg
            width="100%"
            height={HEIGHT}
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            preserveAspectRatio="none"
          >
            {areaPoints && <Polygon points={areaPoints} fill={color} fillOpacity={0.12} />}
            {GRID.map((value) => (
              <ThemedLine
                key={value}
                x1={x(0)}
                y1={y(value / 100)}
                x2={x(1)}
                y2={y(value / 100)}
                strokeClassName="text-border"
              />
            ))}
            <ThemedLine
              x1={x(0)}
              y1={y(0)}
              x2={x(1)}
              y2={y(1)}
              strokeClassName="text-foreground-muted"
              strokeDasharray="4 4"
            />
            {areaPoints && (
              <Polyline points={linePoints} stroke={color} strokeWidth={2} fill="none" />
            )}
            {plot.readings.map((point) => (
              <Circle key={point.at} cx={x(point.x)} cy={y(point.y)} r={2} fill={color} />
            ))}
          </Svg>
        </View>
      </View>
      <View className="flex-row flex-wrap justify-between gap-1">
        <Text className="text-xs text-foreground-muted">
          {gt("Starts {time}", { time: stamp(cycle.start) })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("Resets {resetsAt}", { resetsAt: stamp(cycle.end) })}
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-3">
        <View className="flex-row items-center gap-1.5">
          <View className="h-0.5 w-4" style={{ backgroundColor: color }} />
          <Text className="text-xs text-foreground-muted">{gt("Observed usage")}</Text>
        </View>
        <View className="flex-row items-center gap-1.5">
          <View className="w-4 border-t border-dashed border-foreground-muted" />
          <Text className="text-xs text-foreground-muted">{gt("Expected pace")}</Text>
        </View>
      </View>
      {reads.error && (
        <Text className="text-xs text-foreground-muted">
          {gt("Earlier limit readings are unavailable.")}
        </Text>
      )}
    </View>
  );
}
