import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  clampManagedRuntimeMode,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { Maximize2Icon, Minimize2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn, newMessageId, newThreadId } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { setLocalStorageItem } from "../../hooks/useLocalStorage";
import { buildManagerPrompt, StoredSpec, taskSpecStorageKey } from "./tasks.logic";
import { TaskSpecInput } from "./TaskSpecInput";

function Field(props: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={props.htmlFor}>{props.label}</Label>
      {props.children}
    </div>
  );
}

const projectKey = (project: EnvironmentProject) => `${project.environmentId}:${project.id}`;

interface FormProps {
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly maximized: boolean;
  readonly onToggleMaximized: () => void;
  readonly onClose: () => void;
  readonly onCreated: (task: ScopedThreadRef) => void;
}

export function NewTaskDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (task: ScopedThreadRef) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [maximized, setMaximized] = useState(false);
  return (
    <Dialog
      open={props.open}
      // A stray click outside would lose the spec; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!saving) props.onOpenChange(open);
      }}
    >
      <DialogPopup
        className={cn("sm:w-[max(60rem,85vw)] sm:max-w-full", maximized && "sm:h-full sm:w-full")}
      >
        {props.open ? (
          <NewTaskForm
            saving={saving}
            onSavingChange={setSaving}
            maximized={maximized}
            onToggleMaximized={() => setMaximized((value) => !value)}
            onClose={() => props.onOpenChange(false)}
            onCreated={props.onCreated}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function NewTaskForm(props: FormProps) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connectedIds = new Set(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
  );
  // Pinned first; only projects on a connected environment can start a thread.
  const projects = useProjects()
    .filter((project) => project.archivedAt == null && connectedIds.has(project.environmentId))
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const [pickedProjectKey, setPickedProjectKey] = useState<string | null>(null);
  const project =
    projects.find((entry) => projectKey(entry) === pickedProjectKey) ?? projects[0] ?? null;
  const [title, setTitle] = useState("");
  const [spec, setSpec] = useState("");
  const multipleEnvironments = new Set(projects.map((entry) => entry.environmentId)).size > 1;

  const projectField = (
    <Field label={gt("Project")} htmlFor="new-task-project">
      <Select
        value={project === null ? null : projectKey(project)}
        onValueChange={setPickedProjectKey}
        disabled={project === null}
      >
        <SelectTrigger id="new-task-project" size="sm">
          <SelectValue>{project === null ? gt("No connected project") : project.title}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {projects.map((entry) => (
            <SelectItem key={projectKey(entry)} value={projectKey(entry)}>
              <span className="truncate">{entry.title}</span>
              {multipleEnvironments ? (
                <span className="ms-2 text-muted-foreground text-xs">
                  {environments.find((candidate) => candidate.environmentId === entry.environmentId)
                    ?.label ?? entry.environmentId}
                </span>
              ) : null}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
  const fields = (modelField: ReactNode) => (
    <>
      <div className="grid min-w-0 gap-5 sm:grid-cols-2">
        {projectField}
        {modelField}
      </div>
      <Field label={gt("Title")} htmlFor="new-task-title">
        <Input
          id="new-task-title"
          dir="auto"
          value={title}
          placeholder={gt("Named from the spec when empty")}
          onChange={(event) => setTitle(event.target.value)}
        />
      </Field>
    </>
  );

  return project === null ? (
    <NewTaskFrame {...props} canCreate={false} onSubmit={() => undefined}>
      {fields(null)}
      <p className="text-muted-foreground text-sm">
        <T>Add a project on a connected environment to start a task.</T>
      </p>
    </NewTaskFrame>
  ) : (
    <NewTaskProjectForm
      key={projectKey(project)}
      {...props}
      project={project}
      title={title}
      spec={spec}
      onSpecChange={setSpec}
      fields={fields}
    />
  );
}

function NewTaskProjectForm(
  props: FormProps & {
    readonly project: EnvironmentProject;
    readonly title: string;
    readonly spec: string;
    readonly onSpecChange: (spec: string) => void;
    readonly fields: (modelField: ReactNode) => ReactNode;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { project } = props;
  const environment = useEnvironment(project.environmentId);
  const settings = useEnvironmentSettings(project.environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(project.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, project.id);
  const [pickedModel, setPickedModel] = useState<ModelSelection | null>(null);
  const modelSelection =
    pickedModel !== null &&
    instanceEntries.some((entry) => entry.instanceId === pickedModel.instanceId && entry.enabled)
      ? pickedModel
      : scheduledTaskDefaultModel(settings, project, instanceEntries);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const canCreate = !props.saving && modelSelection !== null && props.spec.trim().length > 0;

  const submit = async () => {
    if (!canCreate || modelSelection === null) return;
    props.onSavingChange(true);
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const typedTitle = props.title.trim();
    const threadTitle =
      typedTitle || deriveThreadTitleSeed({ text: props.spec, attachments: [] }, m);
    const runtimeMode =
      clampManagedRuntimeMode(
        environment?.serverConfig?.managedPolicy,
        settings.defaultRuntimeMode,
      ) ?? settings.defaultRuntimeMode;
    const result = await startTurn({
      environmentId: project.environmentId,
      input: {
        threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: buildManagerPrompt(props.spec),
          attachments: [],
        },
        modelSelection,
        // A typed title stays; otherwise the server may name the thread from the spec.
        ...(typedTitle ? {} : { titleSeed: threadTitle }),
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        bootstrap: {
          createThread: {
            projectId: project.id,
            title: threadTitle,
            modelSelection,
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    });
    props.onSavingChange(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not start the task"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
          actionProps: { children: gt("Retry"), onClick: () => void submit() },
        }),
      );
      return;
    }
    const ref = scopeThreadRef(project.environmentId, threadId);
    setLocalStorageItem(taskSpecStorageKey(ref), props.spec.trim(), StoredSpec);
    toastManager.add(stackedThreadToast({ type: "success", title: gt("Task started") }));
    props.onClose();
    props.onCreated(ref);
  };

  const shownInstanceId = modelSelection?.instanceId ?? instanceEntries[0]?.instanceId;
  const modelField = (
    <Field label={gt("Model")}>
      <div>
        {shownInstanceId === undefined ? (
          <p className="text-muted-foreground text-sm">
            <T>No model is available on this environment.</T>
          </p>
        ) : (
          <ProviderModelPicker
            environmentId={project.environmentId}
            workspaceCwd={project.workspaceRoot}
            disabled={props.saving}
            activeInstanceId={shownInstanceId}
            model={modelSelection?.model ?? ""}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              shownInstanceId,
              modelSelection?.model ?? "",
            )}
            isComposerOwned={false}
            onInstanceModelChange={(instanceId, model) =>
              setPickedModel(createModelSelection(instanceId, model))
            }
          />
        )}
      </div>
    </Field>
  );

  return (
    <NewTaskFrame {...props} canCreate={canCreate} onSubmit={() => void submit()}>
      {props.fields(modelField)}
      <Field label={gt("Spec")} htmlFor="new-task-spec">
        <TaskSpecInput
          id="new-task-spec"
          value={props.spec}
          onChange={props.onSpecChange}
          onSubmit={() => void submit()}
        />
      </Field>
    </NewTaskFrame>
  );
}

function NewTaskFrame(
  props: FormProps & {
    readonly canCreate: boolean;
    readonly onSubmit: () => void;
    readonly children: ReactNode;
  },
) {
  const gt = useGT();
  const sizeLabel = props.maximized ? gt("Restore size") : gt("Maximize");
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>New task</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            A manager thread splits the spec into sub-tasks and runs each one in a worker thread.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <fieldset disabled={props.saving} className="min-w-0 space-y-5">
          {props.children}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" size="sm" disabled={!props.canCreate}>
          {props.saving ? <T>Starting…</T> : <T>Start task</T>}
        </Button>
      </DialogFooter>
      {/* After the fields in DOM order, so the dialog opens focused on the first field. */}
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="absolute end-11 top-2 max-sm:hidden"
            aria-label={sizeLabel}
            onClick={props.onToggleMaximized}
          />
        }
        label={sizeLabel}
      >
        {props.maximized ? <Minimize2Icon /> : <Maximize2Icon />}
      </SharedTooltipTrigger>
    </form>
  );
}
