import { useAtomValue } from "@effect/atom-react";
import type {
  BoardColumn,
  BoardSessionMode,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { useProviderWorkspaceSnapshotRefresh } from "~/components/chat/useProviderWorkspaceSnapshotRefresh";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { BoardInstructionField } from "./BoardInstructionField";
import { reportBoardFailure } from "./boardFailure";

/** Edits `column`, or adds a stage at the end of the board when it is null. */
export function BoardColumnSettingsDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly column: BoardColumn | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { column, environmentId, projectId } = props;
  const [name, setName] = useState(column?.name ?? "");
  const [instruction, setInstruction] = useState(column?.instruction ?? "");
  const [sessionMode, setSessionMode] = useState<BoardSessionMode>(column?.sessionMode ?? "new");
  const [trackerState, setTrackerState] = useState(column?.trackerState ?? "");
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(
    column?.modelSelection ?? null,
  );
  const [saving, setSaving] = useState(false);
  const upsert = useAtomCommand(serverEnvironment.boardUpsertColumn, {
    label: "board column upsert",
  });
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, projectId);
  const instanceId =
    modelSelection?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const model = modelSelection?.model ?? "";
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const skillScan = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: props.workspaceRoot,
    instanceId: provider?.instanceId,
  });

  const save = async () => {
    setSaving(true);
    const result = await upsert({
      environmentId,
      input: {
        projectId,
        ...(column === null ? {} : { id: column.id }),
        name: name.trim(),
        instruction: instruction.trim() || null,
        sessionMode,
        trackerState: trackerState.trim() || null,
        modelSelection,
        runtimeMode: column?.runtimeMode ?? null,
        interactionMode: column?.interactionMode ?? null,
      },
    });
    setSaving(false);
    if (result._tag === "Success") return props.onClose();
    reportBoardFailure(result, gt`Could not save the stage`);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {column === null ? gt`New stage` : gt`${{ name: column.name }} stage`}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-1.5">
            <Label htmlFor="board-stage-name">
              <T context="label, name of a board column">Name</T>
            </Label>
            <Input
              id="board-stage-name"
              value={name}
              maxLength={60}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>
              <T>Instruction for the agent</T>
            </Label>
            <BoardInstructionField
              ariaLabel={gt`Instruction for the agent`}
              value={instruction}
              provider={provider?.driver}
              skills={
                provider === undefined
                  ? []
                  : resolveProviderSkillsForCwd(provider, props.workspaceRoot)
              }
              slashCommands={
                provider === undefined
                  ? []
                  : resolveProviderSlashCommandsForCwd(provider, props.workspaceRoot)
              }
              loading={skillScan.scanning}
              onChange={setInstruction}
            />
            <p className="text-muted-foreground text-xs">
              <T>
                Sent with the issue title, link and description. Leave empty to only move the card.
              </T>{" "}
              <T>Type / to add a skill. The agent can send the card on or back with a note.</T>
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label>
              <T>When a card arrives</T>
            </Label>
            <ToggleGroup
              aria-label={gt`When a card arrives`}
              value={[sessionMode]}
              onValueChange={(values) => {
                if (values[0] === "new" || values[0] === "continue") setSessionMode(values[0]);
              }}
            >
              <Toggle value="new">
                <T>New session</T>
              </Toggle>
              <Toggle value="continue">
                <T>Continue last session</T>
              </Toggle>
            </ToggleGroup>
            <p className="text-muted-foreground text-xs">
              {sessionMode === "new" ? (
                <T>Fresh agent, same branch</T>
              ) : (
                <T>Message the latest agent</T>
              )}
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="board-stage-tracker-state">
              <T>Set tracker state</T>
            </Label>
            <Input
              id="board-stage-tracker-state"
              value={trackerState}
              placeholder={gt`e.g. In Progress`}
              onChange={(event) => setTrackerState(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>
              <T>Model</T>
            </Label>
            <div className="flex flex-wrap items-center gap-1.5">
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={instanceId}
                model={model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  instanceId,
                  model,
                )}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                {...(modelSelection === null ? { triggerLabel: gt`Project default` } : {})}
                onInstanceModelChange={(nextInstanceId, nextModel) =>
                  setModelSelection(createModelSelection(nextInstanceId, nextModel))
                }
              />
              {modelSelection !== null ? (
                <Button size="xs" variant="ghost" onClick={() => setModelSelection(null)}>
                  <T>Use project default</T>
                </Button>
              ) : null}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={saving} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={saving || name.trim() === ""} onClick={() => void save()}>
            <T>Save stage</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
