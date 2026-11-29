import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  BotId,
  BotInboxItem,
  EnvironmentId,
  ProviderApprovalDecision,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, ExternalLinkIcon, SendIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { isImeComposingEnter } from "../../lib/modernWeb";
import { botsEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

export function BotInboxStrip({
  environmentId,
  botId,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const inboxQuery = useEnvironmentQuery(
    botsEnvironment.inboxList({
      environmentId,
      input: { botId, status: "pending", limit: 20 },
    }),
  );
  const respond = useAtomCommand(botsEnvironment.inboxRespond, { reportFailure: false });
  const dismiss = useAtomCommand(botsEnvironment.inboxDismiss, { reportFailure: false });
  const canRespond = useAtomValue(botsEnvironment.inboxRespond.permissionAtom(environmentId));
  const canDismiss = useAtomValue(botsEnvironment.inboxDismiss.permissionAtom(environmentId));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [answersByItemId, setAnswersByItemId] = useState<Readonly<Record<string, string>>>({});

  const items = inboxQuery.data?.items ?? [];
  if (items.length === 0) {
    return null;
  }

  const handleDecision = async (item: BotInboxItem, decision: ProviderApprovalDecision) => {
    setBusyId(item.id);
    const result = await respond({
      environmentId,
      input: { botId, itemId: item.id, decision },
    });
    setBusyId(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to respond to inbox item"),
        description: failure instanceof Error ? failure.message : gt("Request failed."),
      });
    }
  };

  const handleAnswer = async (item: BotInboxItem) => {
    const answerText = (answersByItemId[item.id] ?? "").trim();
    if (answerText.length === 0) return;
    setBusyId(item.id);
    const result = await respond({
      environmentId,
      input: {
        botId,
        itemId: item.id,
        answers: { answer: answerText },
      },
    });
    setBusyId(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to submit answer"),
        description: failure instanceof Error ? failure.message : gt("Request failed."),
      });
      return;
    }
    setAnswersByItemId((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
  };

  const handleDismiss = async (item: BotInboxItem) => {
    setBusyId(item.id);
    const result = await dismiss({
      environmentId,
      input: { botId, itemId: item.id },
    });
    setBusyId(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to dismiss inbox item"),
        description: failure instanceof Error ? failure.message : gt("Request failed."),
      });
    }
  };

  const handleAnswerKeyDown = (event: KeyboardEvent<HTMLInputElement>, item: BotInboxItem) => {
    if (isImeComposingEnter(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void handleAnswer(item);
    }
  };

  return (
    <section aria-label={gt("Bot inbox")} className="shrink-0 border-b bg-muted/35 px-4 py-2.5">
      <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-foreground">
        <ShieldAlertIcon className="size-3.5 text-warning-foreground" aria-hidden="true" />
        <T>Pending Inbox</T>
        <Badge size="sm" variant="warning">
          {items.length}
        </Badge>
      </div>
      <ul className="space-y-2">
        {items.map((item) => {
          const isBusy = busyId === item.id;
          const answerValue = answersByItemId[item.id] ?? "";
          return (
            <li
              key={item.id}
              className="flex flex-col gap-2 rounded-lg border bg-background px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <Badge
                    size="sm"
                    variant={
                      item.kind === "run_failed"
                        ? "error"
                        : item.kind === "permission_approval" || item.kind === "user_question"
                          ? "warning"
                          : "secondary"
                    }
                  >
                    {item.kind.replaceAll("_", " ")}
                  </Badge>
                  <span className="truncate font-medium text-foreground">{item.title}</span>
                </div>
                {item.summary ? (
                  <p className="line-clamp-2 text-muted-foreground">{item.summary}</p>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {item.kind === "permission_approval" ? (
                  <>
                    <Button
                      size="xs"
                      disabled={isBusy || !canRespond}
                      onClick={() => void handleDecision(item, "accept")}
                    >
                      <CheckIcon />
                      <T>Approve</T>
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={isBusy || !canRespond}
                      onClick={() => void handleDecision(item, "decline")}
                    >
                      <XIcon />
                      <T>Decline</T>
                    </Button>
                  </>
                ) : item.kind === "user_question" ? (
                  <div className="flex items-center gap-1.5">
                    <div className="w-44 sm:w-56">
                      <Input
                        size="sm"
                        value={answerValue}
                        disabled={isBusy || !canRespond}
                        placeholder={gt("Type an answer...")}
                        onChange={(event) =>
                          setAnswersByItemId((current) => ({
                            ...current,
                            [item.id]: event.target.value,
                          }))
                        }
                        onKeyDown={(event) => handleAnswerKeyDown(event, item)}
                      />
                    </div>
                    <Button
                      size="xs"
                      disabled={isBusy || !canRespond || answerValue.trim().length === 0}
                      onClick={() => void handleAnswer(item)}
                    >
                      <SendIcon />
                      <T>Send</T>
                    </Button>
                  </div>
                ) : null}

                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt("Open thread")}
                  onClick={() => onOpenThread(item.threadId)}
                >
                  <ExternalLinkIcon />
                </Button>
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={isBusy || !canDismiss}
                  aria-label={gt("Dismiss")}
                  onClick={() => void handleDismiss(item)}
                >
                  <XIcon />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
