import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { useScratchProject } from "../../hooks/useScratchProject";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { textGenerate } from "../../state/textGeneration";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveDefaultModelSettingsPresentation } from "../settings/ProjectDefaultsSettings.logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useKanbanStore } from "./kanbanStore";

export interface KanbanAssistantReply {
  readonly id: string;
  readonly text: string;
}

/** The latest reply per slot and the one already acted on, kept while the app runs. */
const useAssistantReplies = create<{
  readonly replies: Readonly<Record<string, KanbanAssistantReply>>;
  readonly handled: Readonly<Record<string, string>>;
}>()(() => ({ replies: {}, handled: {} }));

export function markKanbanAssistantReplyHandled(slot: string, replyId: string) {
  useAssistantReplies.setState((state) => ({ handled: { ...state.handled, [slot]: replyId } }));
}

/**
 * The board AI for `slot`: each request goes straight to the model the user picked, as one text
 * generation with no thread, so nothing shows in the sidebar.
 */
export function useKanbanAssistant(slot: string) {
  const gt = useGT();
  const messages = useMessages();
  const model = useKanbanStore((state) => state.assistantModel);
  const reply = useAssistantReplies((state) => state.replies[slot] ?? null);
  const handledReplyId = useAssistantReplies((state) => state.handled[slot] ?? null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId } = useScratchProject();
  const generate = useAtomCommand(textGenerate, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (input: {
    readonly request: string;
    readonly context: string;
    readonly instructions: string;
  }): Promise<boolean> => {
    if (model === null || running) return false;
    const environmentId = scratchEnvironmentId(primaryEnvironmentId);
    if (environmentId === null) {
      setError(gt`No environment can answer right now.`);
      return false;
    }
    setRunning(true);
    setError(null);
    const result = await generate({
      environmentId,
      input: {
        prompt: [input.instructions, input.context, input.request].join("\n\n"),
        modelSelection: model,
      },
    });
    setRunning(false);
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`The assistant could not answer.`,
      );
      return false;
    }
    const answered = { id: randomUUID(), text: result.value.text };
    useAssistantReplies.setState((state) => ({ replies: { ...state.replies, [slot]: answered } }));
    return true;
  };

  return { model, running, reply, handledReplyId, error, send };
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
