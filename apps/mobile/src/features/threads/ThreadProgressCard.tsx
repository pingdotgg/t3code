import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatProgressEta } from "@t3tools/shared/progressReporter";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function ThreadProgressCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const result = useAtomValue(
    serverEnvironment.progressTasks({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });
  const tasks = AsyncResult.isSuccess(result) ? result.value.tasks : [];
  if (tasks.length === 0) return null;

  return (
    <View className="mx-3 mb-2 gap-1.5">
      {tasks.slice(0, 3).map((task) => {
        const eta = formatProgressEta(task.etaSeconds);
        const pct = task.percent;
        const isDone = task.state === "completed";
        const isError = task.state === "error";
        return (
          <View key={task.id} className="rounded-xl border border-border bg-card px-3 py-2 gap-1.5">
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-1 min-w-0">
                <Text numberOfLines={1} className="text-xs font-medium text-foreground">
                  {task.label}
                  {task.detail ? ` · ${task.detail}` : ""}
                </Text>
              </View>
              <View className="flex-row items-center gap-2">
                {pct !== null ? (
                  <Text className="font-mono text-xs text-muted-foreground">
                    {Math.round(pct)}%
                  </Text>
                ) : null}
                {eta && !isDone ? (
                  <Text className="font-mono text-xs text-muted-foreground">
                    {gt`ETA ${{ eta }}`}
                  </Text>
                ) : null}
                <Pressable
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={gt`Dismiss progress`}
                  onPress={() => {
                    void dismiss({
                      environmentId: props.environmentId,
                      input: { id: task.id },
                    });
                  }}
                >
                  <SymbolView name="xmark" size={12} tintColor="#888" />
                </Pressable>
              </View>
            </View>
            <View className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <View
                className={
                  isError
                    ? "h-full rounded-full bg-destructive"
                    : isDone
                      ? "h-full rounded-full bg-emerald-500"
                      : "h-full rounded-full bg-primary"
                }
                style={{ width: `${pct !== null ? Math.max(2, Math.min(100, pct)) : 35}%` }}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}
