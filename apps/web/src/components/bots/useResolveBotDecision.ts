import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotDecision,
  BotDecisionId,
  BotDecisionResolveInput,
  BotId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { newMessageId } from "~/lib/utils";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "~/types";
import { toastManager } from "../ui/toast";
import { useTrackBotUsage } from "./useBotPlatform";

export interface ResolveBotDecisionTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly botName: string;
  readonly targetThreadId: ThreadId;
  readonly decisions: ReadonlyArray<BotDecision>;
}

export function useResolveBotDecision(target: ResolveBotDecisionTarget | null) {
  const gt = useGT();
  const m = useMessages();
  const [busyDecisionId, setBusyDecisionId] = useState<BotDecisionId | null>(null);
  const threadShell = useQuietThreadShell(
    target === null ? null : scopeThreadRef(target.environmentId, target.targetThreadId),
  );
  const canResolve = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(target?.environmentId ?? null),
  );
  const resolveDecision = useAtomCommand(botPlatformEnvironment.decisionsResolve, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const trackUsage = useTrackBotUsage();

  const resolve = async (input: BotDecisionResolveInput) => {
    if (target === null || !canResolve || busyDecisionId !== null) return false;
    const { environmentId, botId, botName, targetThreadId, decisions } = target;
    setBusyDecisionId(input.decisionId);
    const result = await resolveDecision({ environmentId, input });
    setBusyDecisionId(null);

    const decision = decisions.find((entry) => entry.id === input.decisionId);
    trackUsage(environmentId, {
      category: "ui",
      eventType: "ui.decision_resolved",
      botId,
      threadId: targetThreadId,
      outcome: result._tag === "Success" ? "ok" : "error",
      payload: { resolution: input.resolution },
    });

    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        const detail = errorDisplayMessage(squashAtomCommandFailure(result), m);
        toastManager.add({
          type: "error",
          title: gt("Couldn't update approval"),
          ...(detail !== null ? { description: detail } : {}),
        });
      }
      return false;
    }

    if (input.resolution === "tweak") {
      const note = input.note?.trim() ?? "";
      if (note.length > 0) {
        const title = decision?.title ?? gt("pending action");
        const prompt = `Tweak requested for "${title}": ${note}`;
        const turnResult = await startThreadTurn({
          environmentId,
          input: {
            threadId: targetThreadId,
            message: { messageId: newMessageId(), role: "user", text: prompt, attachments: [] },
            runtimeMode: threadShell?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
            interactionMode: threadShell?.interactionMode ?? DEFAULT_INTERACTION_MODE,
            dispatchMode: "queue",
          },
        });
        if (turnResult._tag !== "Success" && !isAtomCommandInterrupted(turnResult)) {
          const detail = errorDisplayMessage(squashAtomCommandFailure(turnResult), m);
          toastManager.add({
            type: "error",
            title: gt("Couldn't send message to {name}", { name: botName }),
            ...(detail !== null ? { description: detail } : {}),
          });
        }
      }
      return true;
    }

    if (input.resolution === "approve" || input.resolution === "approve_auto") {
      toastManager.add({
        type: "success",
        title: input.resolution === "approve_auto" ? gt("Approved & auto-allowed") : gt("Approved"),
        ...(decision !== undefined ? { description: decision.title } : {}),
      });
    }

    return true;
  };

  return { busyDecisionId, canResolve, resolve };
}
