import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LanGroupAiRef,
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupTask,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../../providerInstances";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { isLanGroupBrowserPage } from "../browserPage";
import { sendLanGroupCommand } from "../client/hooks";
import { aiChoices, assigneeKey } from "./lanGroupBoard.logic";
import { useLocalAiState } from "./localAi";

interface DialogProps {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

/** The models this computer's providers offer, to pick one for the task. */
interface Models {
  readonly environmentId: EnvironmentId;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}

/**
 * "Hand to an AI" on a person's task for me: my own AI, the group AI or another member's AI takes
 * it like any job, and that AI's owner accepts it as they would any other. For my own AI the model
 * and reasoning effort follow its settings for the group unless I pick them for this task.
 */
export function LanGroupHandToAiDialog(props: DialogProps) {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  return environmentId === null || isLanGroupBrowserPage() ? (
    <HandToAi {...props} models={null} />
  ) : (
    <HandToAiWithModels {...props} environmentId={environmentId} />
  );
}

function HandToAiWithModels({
  environmentId,
  ...props
}: DialogProps & { readonly environmentId: EnvironmentId }) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled,
  );
  return <HandToAi {...props} models={{ environmentId, settings, providers, entries }} />;
}

function HandToAi({
  groupId,
  task,
  members,
  me,
  onClose,
  onDone,
  models,
}: DialogProps & { readonly models: Models | null }) {
  const gt = useGT();
  const local = useLocalAiState();
  const choices = aiChoices(members, me);
  const [ai, setAi] = useState<LanGroupAiRef>(choices[0] ?? { type: "group-ai" });
  const mine = ai.type === "member-ai" && ai.memberId === me;
  const [pick, setPick] = useState(false);
  const [chosen, setChosen] = useState<ModelSelection | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entries = models?.entries ?? [];
  const usable = (selection: ModelSelection | null | undefined) =>
    selection != null && entries.some((entry) => entry.instanceId === selection.instanceId)
      ? selection
      : null;
  // The picker starts from what my AI would use here, else the first model on this computer.
  const first = entries[0];
  const selection =
    usable(chosen) ??
    usable(local?.settings.groups?.find((entry) => entry.groupId === groupId)?.modelSelection) ??
    usable(local?.settings.modelSelection) ??
    (first === undefined || first.models[0] === undefined
      ? null
      : createModelSelection(first.instanceId, first.models[0].slug));
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);

  const label = (choice: LanGroupAiRef) => {
    if (choice.type === "group-ai") {
      return gt("Group AI", { $context: "the AI that belongs to a LAN group" });
    }
    if (choice.memberId === me) return gt("My AI", { $context: "my own AI in a LAN group" });
    const name =
      members.find((member) => member.id === choice.memberId)?.name ??
      gt("someone who left", { $context: "a group member no longer in the group" });
    return gt("{name}'s AI", { name, $context: "a group member's own AI" });
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await sendLanGroupCommand(groupId, {
        type: "task.handToAi",
        taskId: task.id,
        ai,
        aiModel: mine && pick ? selection : null,
      });
      onDone();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Hand to an AI</T>
          </DialogTitle>
          <DialogDescription>
            {gt(
              "The AI takes “{title}” and starts once what it waits on is done. You can take the task back until the AI takes it, or if it declines.",
              { title: task.title },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("AI", { $context: "which AI a group task is handed to" })}
              <Select
                value={assigneeKey(ai)}
                onValueChange={(key) => {
                  const picked = choices.find((choice) => assigneeKey(choice) === key);
                  if (picked !== undefined) setAi(picked);
                }}
              >
                <SelectTrigger aria-label={gt("Which AI does the task")}>
                  <SelectValue>{label(ai)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {choices.map((choice) => (
                    <SelectItem key={assigneeKey(choice)} value={assigneeKey(choice)}>
                      {label(choice)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            {!mine ? (
              <p className="text-xs text-muted-foreground">
                {ai.type === "group-ai"
                  ? gt(
                      "The group AI's settings pick the model. The group owner may have to accept the task first.",
                    )
                  : gt(
                      "That AI's settings pick the model. Its owner may have to accept the task first.",
                    )}
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-3 text-sm font-medium">
                  {gt("Pick the model for this task")}
                  <Switch
                    checked={pick}
                    disabled={selection === null}
                    onCheckedChange={(checked) => setPick(checked)}
                  />
                </label>
                {pick && models !== null && selection !== null && entry !== undefined ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ProviderModelPicker
                      environmentId={models.environmentId}
                      activeInstanceId={selection.instanceId}
                      model={selection.model}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={getCustomModelOptionsByInstance(
                        models.settings,
                        models.providers,
                        selection.instanceId,
                        selection.model,
                      )}
                      isComposerOwned={false}
                      onInstanceModelChange={(instanceId, model) =>
                        setChosen(createModelSelection(instanceId, model))
                      }
                    />
                    <TraitsPicker
                      provider={entry.driverKind}
                      models={entry.models}
                      model={selection.model}
                      modelOptions={selection.options ?? []}
                      allowPromptInjectedEffort={false}
                      includePlanAgent={selectsPlanAgent(selection.options)}
                      onModelOptionsChange={(options) =>
                        setChosen(
                          createModelSelection(selection.instanceId, selection.model, options),
                        )
                      }
                    />
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {gt("Your AI's settings for this group pick the model and reasoning effort.")}
                  </p>
                )}
              </>
            )}
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={submitting} onClick={() => void submit()}>
            <T context="button, gives my own group task to the AI picked">Hand over</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
