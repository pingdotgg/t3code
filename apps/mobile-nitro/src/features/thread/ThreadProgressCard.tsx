import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatProgressEta } from "@t3tools/shared/progressReporter";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ThreadProgressCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.progressTasks({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const tasks = AsyncResult.isSuccess(result) ? result.value.tasks : [];
  if (tasks.length === 0) return null;

  return (
    <View layout={{ gap: 6, paddingHorizontal: 12, paddingBottom: 8 }}>
      {tasks.slice(0, 3).map((task) => {
        const eta = formatProgressEta(task.etaSeconds);
        const pct = task.percent;
        const isDone = task.state === "completed";
        const isError = task.state === "error";
        const widthPct: `${number}%` = `${pct !== null ? Math.max(2, Math.min(100, Math.round(pct))) : 35}%`;
        return (
          <View
            key={task.id}
            layout={{ gap: 6, padding: 10, borderWidth: 1 }}
            style={{
              background: theme.screen,
              borderColor: theme.borderSubtle,
              cornerRadius: 10,
            }}
          >
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View layout={{ flex: 1 }}>
                <Text fontSize={13} color={theme.foreground} numberOfLines={1}>
                  {task.detail ? `${task.label} · ${task.detail}` : task.label}
                </Text>
              </View>
              {pct !== null ? (
                <Text fontSize={12} color={theme.muted}>
                  {`${Math.round(pct)}%`}
                </Text>
              ) : null}
              {eta && !isDone ? (
                <Text fontSize={12} color={theme.muted}>
                  {`${m(msg("ETA"))} ${eta}`}
                </Text>
              ) : null}
              <Pressable
                onPress={() => {
                  void runAtomCommand(appAtomRegistry, serverEnvironment.dismissProgressTask, {
                    environmentId: props.environmentId,
                    input: { id: task.id },
                  });
                }}
              >
                <Icon name="xmark" size={12} color={theme.muted} />
              </Pressable>
            </View>
            <View
              layout={{ height: 5, width: "100%", overflow: "hidden" }}
              style={{ background: theme.borderSubtle, cornerRadius: 999 }}
            >
              <View
                layout={{ height: 5, width: widthPct }}
                style={{
                  background: isError ? theme.danger : isDone ? theme.done : theme.primary,
                  cornerRadius: 999,
                }}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}
