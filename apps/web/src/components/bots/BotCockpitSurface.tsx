import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BotTriggerId,
  type BotDecisionId,
  type BotDecisionResolveInput,
  type BotProfile,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { newMessageId } from "~/lib/utils";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "~/types";
import { toastManager } from "../ui/toast";
import { BotCockpitPanel } from "./BotCockpitPanel";
import {
  useBotSessionForThread,
  useMarkBotReadWhenUnread,
  useTrackBotUsage,
} from "./useBotPlatform";

const COCKPIT_DECISIONS_LIMIT = 100;

function ConnectedBotCockpit({
  environmentId,
  targetThreadId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly bot: BotProfile;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busyDecisionId, setBusyDecisionId] = useState<BotDecisionId | null>(null);

  useMarkBotReadWhenUnread(environmentId, bot);

  const threadShell = useQuietThreadShell(scopeThreadRef(environmentId, targetThreadId));
  const cockpitQuery = useEnvironmentQuery(
    botPlatformEnvironment.cockpitRead({ environmentId, input: { botId: bot.id } }),
  );
  const decisionsQuery = useEnvironmentQuery(
    botPlatformEnvironment.decisionsList({
      environmentId,
      input: { botId: bot.id, limit: COCKPIT_DECISIONS_LIMIT },
    }),
  );
  const policyQuery = useEnvironmentQuery(
    botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: bot.id } }),
  );

  const canResolveDecision = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(environmentId),
  );
  const canRunTrigger = useAtomValue(
    botPlatformEnvironment.triggersRunNow.permissionAtom(environmentId),
  );

  const resolveDecision = useAtomCommand(botPlatformEnvironment.decisionsResolve);
  const runTrigger = useAtomCommand(botPlatformEnvironment.triggersRunNow);
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const trackUsage = useTrackBotUsage();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cockpit.opened telemetry when the surface mounts
  useEffect(() => {
    trackUsage(environmentId, {
      category: "cockpit",
      eventType: "cockpit.opened",
      botId: bot.id,
      threadId: targetThreadId,
    });
  }, [environmentId, targetThreadId, bot.id, trackUsage]);

  const handleRefresh = () => {
    cockpitQuery.refresh();
    decisionsQuery.refresh();
    policyQuery.refresh();
    trackUsage(environmentId, {
      category: "cockpit",
      eventType: "cockpit.refreshed",
      botId: bot.id,
      threadId: targetThreadId,
    });
  };

  const handleSendPrompt = async (prompt: string) => {
    const text = prompt.trim();
    if (text.length === 0) return;
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: targetThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: threadShell?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: threadShell?.interactionMode ?? DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    trackUsage(environmentId, {
      category: "cockpit",
      eventType: "cockpit.prompt_sent",
      botId: bot.id,
      threadId: targetThreadId,
      outcome: result._tag === "Success" ? "ok" : "error",
      payload: { chars: text.length },
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const detail = errorDisplayMessage(squashAtomCommandFailure(result), m);
      toastManager.add({
        type: "error",
        title: gt("Couldn't send message to {name}", { name: bot.name }),
        ...(detail !== null ? { description: detail } : {}),
      });
    }
  };

  const handleResolveDecision = async (input: BotDecisionResolveInput) => {
    if (!canResolveDecision || busyDecisionId !== null) return;
    setBusyDecisionId(input.decisionId);
    await resolveDecision({ environmentId, input });
    setBusyDecisionId(null);
  };

  const handleTriggerRun = async (triggerId?: string) => {
    if (!canRunTrigger) return;
    const trimmedTriggerId = triggerId?.trim() ?? "";
    const result = await runTrigger({
      environmentId,
      input:
        trimmedTriggerId.length > 0
          ? { botId: bot.id, triggerId: BotTriggerId.make(trimmedTriggerId) }
          : { botId: bot.id },
    });
    trackUsage(environmentId, {
      category: "cockpit",
      eventType: "cockpit.run_triggered",
      botId: bot.id,
      threadId: targetThreadId,
      outcome: result._tag === "Success" ? "ok" : "error",
      ...(result._tag === "Success" ? { payload: { status: result.value.run.status } } : {}),
    });
    if (result._tag !== "Success") return;
    if (result.value.run.status === "started") {
      toastManager.add({
        type: "info",
        title: gt("Loop run started"),
        description: gt("{name} is running this trigger in the background.", { name: bot.name }),
      });
    } else if (result.value.run.status === "skipped_cooldown") {
      toastManager.add({
        type: "info",
        title: gt("Trigger is cooling down"),
        description: gt("Wait for the cooldown window before running this loop again."),
      });
    } else if (result.value.run.status === "skipped_budget") {
      toastManager.add({
        type: "warning",
        title: gt("Daily run cap reached"),
        description: gt("Raise the max runs per day in Bot details to run more loops today."),
      });
    }
  };

  return (
    <BotCockpitPanel
      bot={bot}
      snapshot={cockpitQuery.data}
      decisions={decisionsQuery.data?.decisions ?? []}
      loading={cockpitQuery.isPending}
      onRefresh={handleRefresh}
      onSendPrompt={(prompt) => void handleSendPrompt(prompt)}
      onResolveDecision={(input) => void handleResolveDecision(input)}
      {...(canRunTrigger ? { onTriggerRun: (triggerId) => void handleTriggerRun(triggerId) } : {})}
      busyDecisionId={busyDecisionId}
      {...(policyQuery.data !== null
        ? { protectedDomains: policyQuery.data.policy.protectedDomains }
        : {})}
    />
  );
}

export function BotCockpitSurface({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const match = useBotSessionForThread(environmentId, threadId);
  if (match === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>This thread does not belong to a bot.</T>
      </p>
    );
  }
  const activeThreadId =
    match.mainSessions.find((candidate) => candidate.endedAt === null)?.threadId ?? threadId;
  return (
    <ConnectedBotCockpit
      environmentId={environmentId}
      targetThreadId={activeThreadId}
      bot={match.bot}
    />
  );
}
