import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useScratchProject } from "../../hooks/useScratchProject";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { newMessageId, newThreadId } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  useAllEnvironmentShellsBootstrapped,
  useAssistantMessageText,
  useQuietThreadShell,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveDefaultModelSettingsPresentation } from "../settings/ProjectDefaultsSettings.logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useKanbanStore } from "./kanbanStore";

const ACTIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export interface KanbanAssistantReply {
  readonly id: string;
  readonly text: string;
}

/**
 * The board AI's hidden thread for `slot`: created on the first message in the scratch project,
 * with the model the user picked, and read back for its latest finished reply.
 */
export function useKanbanAssistant(slot: string, title: string) {
  const thread = useKanbanStore((state) => state.assistantThreads[slot] ?? null);
  const model = useKanbanStore((state) => state.assistantModel);
  const setAssistantThread = useKanbanStore((state) => state.setAssistantThread);
  const threadRef =
    thread === null
      ? null
      : scopeThreadRef(thread.environmentId as EnvironmentId, thread.threadId as ThreadId);
  const shell = useQuietThreadShell(threadRef);
  const live = shell !== null && shell.archivedAt === null && shell.deletedAt === null;
  const items = useTimelineVisibleTurnItems(live ? threadRef : null);
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();

  const lastUser = items.findLastIndex((row) => row.item.type === "user_message");
  const replyItem = items.findLast(
    (row, index) => index > lastUser && row.item.type === "assistant_message",
  )?.item;
  const liveText = useAssistantMessageText(live ? threadRef : null, replyItem?.id);
  const running = sending || (live && ACTIVE_RUN.has(shell.latestRun?.status ?? ""));
  const reply: KanbanAssistantReply | null =
    replyItem?.type === "assistant_message" && !running
      ? { id: replyItem.id, text: liveText ?? replyItem.text }
      : null;

  const send = async (input: {
    readonly request: string;
    readonly context: string;
    readonly instructions: string;
  }): Promise<boolean> => {
    if (model === null || sending || !bootstrapped) return false;
    setSending(true);
    setError(null);
    try {
      const createdAt = new Date().toISOString();
      let target = live ? threadRef : null;
      let projectId = null;
      if (target === null) {
        const environmentId = scratchEnvironmentId(primaryEnvironmentId);
        const project = environmentId === null ? null : await openScratchProject(environmentId);
        if (project === null) {
          setError(gt`No environment can hold the assistant's thread.`);
          return false;
        }
        target = scopeThreadRef(project.environmentId, newThreadId());
        projectId = project.id;
      }
      const text = [projectId === null ? null : input.instructions, input.context, input.request]
        .filter((part) => part !== null)
        .join("\n\n");
      const result = await startTurn({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          modelSelection: model,
          // The assistant only answers; a tool that asks for approval waits in its thread.
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
          ...(projectId === null
            ? {}
            : {
                bootstrap: {
                  createThread: {
                    projectId,
                    title,
                    modelSelection: model,
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    createdAt,
                  },
                },
              }),
        },
      });
      if (result._tag === "Failure") {
        setError(gt`The message did not reach the assistant.`);
        return false;
      }
      if (projectId !== null) {
        setAssistantThread(slot, {
          environmentId: target.environmentId,
          threadId: target.threadId,
          handledReplyId: null,
        });
      }
      return true;
    } finally {
      setSending(false);
    }
  };

  return {
    threadRef: live ? threadRef : null,
    threadKey: threadRef === null ? null : scopedThreadKey(threadRef),
    model,
    running,
    reply,
    error,
    send,
  };
}

/** The model the board's AI answers with. Nothing is picked for the user. */
export function KanbanAssistantModelPicker() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(primaryEnvironmentId);
  if (environmentId === null) return null;
  return <ModelPickerFor environmentId={environmentId} chooseLabel={gt`Choose a model`} />;
}

function ModelPickerFor(props: { environmentId: EnvironmentId; chooseLabel: string }) {
  const messages = useMessages();
  const model = useKanbanStore((state) => state.assistantModel);
  const setAssistantModel = useKanbanStore((state) => state.setAssistantModel);
  const settings = useEnvironmentSettings(props.environmentId);
  const providers = useEnvironmentProviders().get(props.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  // Only places the picker; the assistant waits for the user's own pick.
  const placement =
    model ??
    resolveDefaultModelSettingsPresentation(
      { entries, providers, settings, projectId: null },
      messages,
    ).selection;
  if (placement === null) return null;
  return (
    <ProviderModelPicker
      environmentId={props.environmentId}
      activeInstanceId={placement.instanceId}
      model={placement.model}
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(
        settings,
        providers,
        placement.instanceId,
        placement.model,
      )}
      {...(model === null ? { triggerLabel: props.chooseLabel } : {})}
      onInstanceModelChange={(instanceId, picked) =>
        setAssistantModel(pickModelSelection(model, instanceId, picked))
      }
    />
  );
}

/** Opens the assistant's hidden thread, for a reply that needs more than the bar shows. */
export function OpenAssistantThreadButton(props: { threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { threadRef } = props;
  if (threadRef === null) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt`Open the assistant's thread`}
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      <ExternalLinkIcon />
    </Button>
  );
}

/** The input every assistant shares: a text box, the model, and a send button. */
export function KanbanAssistantInput(props: {
  readonly placeholder: string;
  readonly model: unknown;
  readonly running: boolean;
  readonly onSend: (request: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const canSend = draft.trim().length > 0 && props.model !== null && !props.running;
  const submit = () => {
    if (!canSend) return;
    const request = draft.trim();
    void props.onSend(request).then((sent) => {
      if (sent) setDraft((current) => (current.trim() === request ? "" : current));
    });
  };
  return (
    <div className="flex items-end gap-2">
      <Textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          submit();
        }}
        placeholder={props.placeholder}
        rows={1}
        className="max-h-32 min-h-8 flex-1 resize-none"
      />
      <KanbanAssistantModelPicker />
      <Button
        size="icon-sm"
        aria-label={gt`Send to the assistant`}
        disabled={!canSend}
        onClick={submit}
      >
        {props.running ? <Spinner /> : <ArrowUpIcon />}
      </Button>
    </div>
  );
}
