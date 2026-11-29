import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotHandoff, BotWithLiveState, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowRightLeftIcon, ExternalLinkIcon, SendIcon, XCircleIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment, useBotSummaries } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

export function BotHandoffsTab({
  environmentId,
  bot,
  activeThreadId,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly activeThreadId: ThreadId | null;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const handoffsQuery = useEnvironmentQuery(
    botsEnvironment.handoffsList({ environmentId, input: { botId: bot.id, limit: 50 } }),
  );
  const allBots = useBotSummaries(environmentId, false);
  const createHandoff = useAtomCommand(botsEnvironment.handoffsCreate, { reportFailure: false });
  const cancelHandoff = useAtomCommand(botsEnvironment.handoffsCancel, { reportFailure: false });
  const canCreateHandoff =
    useAtomValue(botsEnvironment.handoffsCreate.permissionAtom(environmentId)) &&
    bot.archivedAt === null;
  const canCancelHandoff = useAtomValue(
    botsEnvironment.handoffsCancel.permissionAtom(environmentId),
  );

  const peerBots = allBots.filter((candidate) => candidate.id !== bot.id);
  const botById = new Map(allBots.map((candidate) => [candidate.id, candidate] as const));
  const handoffs = handoffsQuery.data?.handoffs ?? [];

  const [targetHandle, setTargetHandle] = useState<string>("");
  const effectiveTargetHandle =
    targetHandle && peerBots.some((peer) => peer.handle === targetHandle)
      ? targetHandle
      : (peerBots[0]?.handle ?? "");
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const sourceThreadId = activeThreadId ?? bot.mainThreadId;

  const handleCreate = async () => {
    if (
      submitting ||
      !canCreateHandoff ||
      effectiveTargetHandle.length === 0 ||
      prompt.trim().length === 0
    ) {
      return;
    }
    if (sourceThreadId === null) {
      toastManager.add({
        type: "error",
        title: gt("Start the bot's main thread before creating a handoff"),
      });
      return;
    }
    setSubmitting(true);
    const result = await createHandoff({
      environmentId,
      input: {
        fromBotId: bot.id,
        toBotIdOrHandle: effectiveTargetHandle,
        sourceThreadId,
        prompt: prompt.trim(),
      },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to create handoff"),
        description: failure instanceof Error ? failure.message : gt("Handoff failed."),
      });
      return;
    }
    setPrompt("");
    toastManager.add({ type: "success", title: gt("Handoff dispatched") });
  };

  const handleCancel = async (handoff: BotHandoff) => {
    if (cancellingId !== null) return;
    setCancellingId(handoff.id);
    const result = await cancelHandoff({
      environmentId,
      input: { handoffId: handoff.id },
    });
    setCancellingId(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to cancel handoff"),
        description: failure instanceof Error ? failure.message : gt("Cancel failed."),
      });
      return;
    }
    toastManager.add({ type: "success", title: gt("Handoff cancelled") });
  };

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <div className="space-y-2.5 rounded-xl border bg-muted/20 p-3">
        <div className="text-xs font-semibold text-foreground">
          <T>Trigger handoff</T>
        </div>

        {peerBots.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>Create another bot to delegate work via handoffs.</T>
          </p>
        ) : (
          <div className="grid gap-2">
            <div className="space-y-1">
              <Label>
                <T>Target bot</T>
              </Label>
              <Select
                value={effectiveTargetHandle}
                onValueChange={(value) => {
                  if (value !== null) setTargetHandle(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {(() => {
                      const peer = peerBots.find((entry) => entry.handle === effectiveTargetHandle);
                      return peer ? `${peer.name} (@${peer.handle})` : effectiveTargetHandle;
                    })()}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {peerBots.map((peer) => (
                    <SelectItem key={peer.id} value={peer.handle}>
                      {peer.name} (@{peer.handle})
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <Textarea
              rows={3}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={gt("Describe the task to delegate to this bot...")}
            />

            <Button
              size="sm"
              disabled={
                submitting ||
                !canCreateHandoff ||
                effectiveTargetHandle.length === 0 ||
                prompt.trim().length === 0 ||
                sourceThreadId === null
              }
              onClick={() => void handleCreate()}
            >
              <SendIcon />
              {submitting ? <T>Sending...</T> : <T>Send handoff</T>}
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
          <T>Handoff History</T>
          <Badge size="sm" variant="secondary">
            {handoffs.length}
          </Badge>
        </div>

        {handoffs.length === 0 ? (
          <p className="py-4 text-xs text-muted-foreground">
            <T>No handoffs yet.</T>
          </p>
        ) : (
          <ul className="space-y-2">
            {handoffs.map((handoff) => {
              const fromBot = botById.get(handoff.fromBotId);
              const toBot = botById.get(handoff.toBotId);
              const isActive = handoff.status === "pending" || handoff.status === "working";
              return (
                <li
                  key={handoff.id}
                  className="list-none space-y-1.5 rounded-lg border p-3 text-xs [content-visibility:auto] [contain-intrinsic-block-size:auto_92px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <ArrowRightLeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        @{fromBot?.handle ?? handoff.fromBotId} → @
                        {toBot?.handle ?? handoff.toBotId}
                      </span>
                    </div>
                    <Badge
                      size="sm"
                      variant={
                        handoff.status === "completed"
                          ? "success"
                          : handoff.status === "failed"
                            ? "error"
                            : isActive
                              ? "info"
                              : "secondary"
                      }
                    >
                      {handoff.status}
                    </Badge>
                  </div>

                  <p className="line-clamp-3 text-muted-foreground">{handoff.prompt}</p>
                  {handoff.summary ? (
                    <p className="rounded bg-muted/40 px-2 py-1 text-2xs text-foreground">
                      {handoff.summary}
                    </p>
                  ) : null}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-2xs text-muted-foreground">
                      {gt("Depth {depth}", { depth: handoff.depth })}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {handoff.targetThreadId !== null ? (
                        <Button
                          variant="ghost-muted"
                          size="xs"
                          onClick={() => onSelectThread(handoff.targetThreadId!)}
                        >
                          <ExternalLinkIcon />
                          <T>Thread</T>
                        </Button>
                      ) : null}
                      {isActive ? (
                        <Button
                          variant="destructive-outline"
                          size="xs"
                          disabled={cancellingId === handoff.id || !canCancelHandoff}
                          onClick={() => void handleCancel(handoff)}
                        >
                          <XCircleIcon />
                          <T>Cancel</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
