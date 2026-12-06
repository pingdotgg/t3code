import { boardWaitingCount } from "@t3tools/client-runtime/context-agent-board-presentation";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Keyboard, Platform, Pressable } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { type GoalBoardTarget, useGoalBoard } from "./goalBoardTarget";

/**
 * A context-agent thread's card agents and what its Goal waits on, in a row above the composer,
 * once the Goal has a board or an agent. It opens the sheet with the board and the agents.
 */
export function ThreadCardAgentsRow(props: GoalBoardTarget) {
  const gt = useGT();
  const navigation = useNavigation();
  const { data } = useGoalBoard(props);
  const agents = data?.agents ?? [];
  if (agents.length === 0 && data?.board == null) return null;
  const running = agents.filter((agent) => agent.status === "running").length;
  const waiting = boardWaitingCount(data);
  const label =
    running > 0
      ? gt("Card agents · {runningCount} running", { runningCount: running })
      : gt("Card agents", {
          $context: "thread details section: agents a context-agent Goal runs",
        });
  const waitingLabel =
    waiting === 0
      ? null
      : gt("{count} waiting", {
          count: waiting,
          $context: "how many things a context-agent Goal asks a person about",
        });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={waitingLabel === null ? label : `${label}, ${waitingLabel}`}
      accessibilityHint={gt("Opens the Goal board and its card agents")}
      onPress={() => {
        Keyboard.dismiss();
        navigation.navigate("ContextAgentBoard", {
          environmentId: props.environmentId,
          threadId: props.threadId,
        });
      }}
      className={cn(
        "flex-row items-center gap-2 px-4 py-2 active:opacity-70",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
    >
      <SymbolView name="robot" size={12} tintColorClassName="accent-foreground-muted" />
      <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
        {label}
      </Text>
      {waitingLabel === null ? null : (
        <Text className="text-xs tabular-nums text-warning-foreground">{waitingLabel}</Text>
      )}
      <Text className="font-t3-medium text-xs text-foreground">
        {gt("Board", { $context: "opens a context-agent Goal's board" })}
      </Text>
      <SymbolView name="chevron.right" size={10} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
