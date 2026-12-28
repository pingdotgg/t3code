import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import type { Bot } from "@t3tools/contracts/bots";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";

import { serverEnvironment } from "~/state/server";
import type { BotSpriteState } from "./botPresentation";

export function useRunningBotRoutines(environmentId: EnvironmentId) {
  const result = useAtomValue(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
  const titles = new Map<BotId, string>();
  if (AsyncResult.isSuccess(result)) {
    for (const task of result.value.tasks) {
      if (task.botId !== undefined && task.lastRunStatus === "running") {
        titles.set(task.botId, task.title);
      }
    }
  }
  return titles;
}

export function useBotActivity({
  bot,
  thread,
  routine,
  subagentsWorking,
  subagentRequest,
  unread = false,
}: {
  bot: Bot;
  thread: EnvironmentThreadShell | null;
  routine: string | undefined;
  subagentsWorking: boolean;
  subagentRequest: "approval" | "user_input" | null;
  unread?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const approval = thread?.hasPendingApprovals || subagentRequest === "approval";
  const needsYou = Boolean(
    approval || thread?.hasPendingUserInput || subagentRequest === "user_input",
  );
  const working =
    (thread !== null && isThreadWorking(thread)) || subagentsWorking || routine !== undefined;
  const state: BotSpriteState = !bot.enabled
    ? "off"
    : needsYou
      ? "ready"
      : working
        ? "working"
        : unread
          ? "ready"
          : "idle";

  function activityLabel() {
    if (!bot.enabled) return gt`Off`;
    if (approval) return gt`Waiting for approval`;
    if (needsYou) return gt`Waiting for input`;
    const starting = thread?.latestRun?.providerStartingLabelMsg;
    if (starting !== undefined) return messages(starting);
    if (!working && thread?.runtime?.lastError) {
      return thread.runtime.lastErrorClass === "usage_limit"
        ? gt`Usage limit reached`
        : gt`Error occurred`;
    }
    if (routine) return routine;
    const objective = thread?.goal?.objective.trim();
    if (working && objective) return objective;
    // BotActivity writes a live summary at turn start and a result at completion.
    const title = thread?.title.trim();
    if (title && title !== bot.name && title !== "New thread") return title;
    return working ? gt({ context: "bot activity" })`Working…` : gt`Idle`;
  }

  return { state, needsYou, label: activityLabel() };
}

export function pendingBotSubagentRequest(children: readonly OrchestrationV2ThreadShell[]) {
  return children.reduce<"approval" | "user_input" | null>((acc, shell) => {
    if (acc === "approval") return acc;
    const kind = subagentRequest(shell);
    return kind === "approval" ? "approval" : (acc ?? kind);
  }, null);
}
