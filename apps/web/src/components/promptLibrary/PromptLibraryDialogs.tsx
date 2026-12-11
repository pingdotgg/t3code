import {
  type EnvironmentId,
  type MessageClosing,
  type MessageClosingMode,
  type MessageClosingScope,
  PROMPT_LIBRARY_NAME_MAX_LENGTH,
  PROMPT_LIBRARY_TEXT_MAX_LENGTH,
  type PromptLibraryItemId,
  type ProjectId,
  type SavedPrompt,
  type SavedPromptScope,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { cn, randomUUID } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useUpdatePromptLibrary } from "../../state/promptLibrary";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export type SavedPromptDraft = Pick<SavedPrompt, "name" | "text" | "scope"> & {
  readonly id?: PromptLibraryItemId;
};

export type MessageClosingDraft = Pick<MessageClosing, "name" | "text" | "scope" | "mode"> & {
  readonly id?: PromptLibraryItemId;
  readonly enabled?: boolean;
};

const newItemId = () => randomUUID() as PromptLibraryItemId;

function Field({
  label,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

export function useEnvironmentProjectChoices(environmentId: EnvironmentId) {
  return useProjects().filter(
    (project) => project.environmentId === environmentId && project.isScratch !== true,
  );
}

export function SavedPromptDialog({
  environmentId,
  draft,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: SavedPromptDraft | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {draft ? (
        <SavedPromptDialogPopup
          key={draft.id ?? "new"}
          environmentId={environmentId}
          draft={draft}
          onClose={onClose}
        />
      ) : null}
    </Dialog>
  );
}

function SavedPromptDialogPopup({
  environmentId,
  draft,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: SavedPromptDraft;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const update = useUpdatePromptLibrary(environmentId);
  const [name, setName] = useState(draft.name);
  const [text, setText] = useState(draft.text);
  const [scope, setScope] = useState<SavedPromptScope>(draft.scope);
  const [busy, setBusy] = useState(false);
  const valid = name.trim().length > 0 && text.trim().length > 0;

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const saved = await update({
      _tag: "upsertPrompt",
      prompt: { id: draft.id ?? newItemId(), name: name.trim(), text, scope },
    });
    setBusy(false);
    if (saved) onClose();
  };

  return (
    <DialogPopup showCloseButton={!busy} className="max-w-xl">
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {draft.id === undefined ? <T>New prompt</T> : <T>Edit prompt</T>}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <Field label={gt`Name`} htmlFor="saved-prompt-name">
              <Input
                id="saved-prompt-name"
                autoFocus
                disabled={busy}
                maxLength={PROMPT_LIBRARY_NAME_MAX_LENGTH}
                placeholder={gt`Code review`}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={gt`Prompt`} htmlFor="saved-prompt-text">
              <Textarea
                id="saved-prompt-text"
                className="max-h-72 overflow-y-auto"
                disabled={busy}
                maxLength={PROMPT_LIBRARY_TEXT_MAX_LENGTH}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            <Field label={gt`Available in`}>
              <Select
                value={scope}
                onValueChange={(value) => {
                  if (value !== null) setScope(value);
                }}
              >
                <SelectTrigger aria-label={gt`Available in`} disabled={busy}>
                  <SelectValue>{scope === "all" ? gt`All profiles` : gt`This profile`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="profile">
                    <T>This profile</T>
                  </SelectItem>
                  <SelectItem value="all">
                    <T>All profiles</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </Field>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={busy || !valid}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}

export function MessageClosingDialog({
  environmentId,
  draft,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: MessageClosingDraft | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {draft ? (
        <MessageClosingDialogPopup
          key={draft.id ?? "new"}
          environmentId={environmentId}
          draft={draft}
          onClose={onClose}
        />
      ) : null}
    </Dialog>
  );
}

function MessageClosingDialogPopup({
  environmentId,
  draft,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: MessageClosingDraft;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const update = useUpdatePromptLibrary(environmentId);
  const projects = useEnvironmentProjectChoices(environmentId);
  const [name, setName] = useState(draft.name);
  const [text, setText] = useState(draft.text);
  const [scopeKind, setScopeKind] = useState<MessageClosingScope["kind"]>(draft.scope.kind);
  const [projectId, setProjectId] = useState<ProjectId | null>(
    draft.scope.kind === "project" ? draft.scope.projectId : (projects[0]?.id ?? null),
  );
  const [mode, setMode] = useState<MessageClosingMode>(draft.mode);
  const [busy, setBusy] = useState(false);
  const scope: MessageClosingScope | null =
    scopeKind === "project"
      ? projectId === null
        ? null
        : { kind: "project", projectId }
      : { kind: scopeKind };
  const valid = name.trim().length > 0 && text.trim().length > 0 && scope !== null;
  const scopeLabels: Record<MessageClosingScope["kind"], string> = {
    general: gt`Every chat, in all profiles`,
    profile: gt`This profile`,
    project: gt`One project`,
  };
  const projectTitle = (id: ProjectId | null) =>
    projects.find((project) => project.id === id)?.title ?? gt`Unknown project`;

  const save = async () => {
    if (!valid || busy || scope === null) return;
    setBusy(true);
    const saved = await update({
      _tag: "upsertClosing",
      closing: {
        id: draft.id ?? newItemId(),
        name: name.trim(),
        text,
        scope,
        mode,
        enabled: draft.enabled ?? true,
      },
    });
    setBusy(false);
    if (saved) onClose();
  };

  return (
    <DialogPopup showCloseButton={!busy} className="max-w-xl">
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {draft.id === undefined ? <T>New closing</T> : <T>Edit closing</T>}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <Field label={gt`Name`} htmlFor="message-closing-name">
              <Input
                id="message-closing-name"
                autoFocus
                disabled={busy}
                maxLength={PROMPT_LIBRARY_NAME_MAX_LENGTH}
                placeholder={gt`Work signature`}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={gt`Text added at the end of the message`} htmlFor="message-closing-text">
              <Textarea
                id="message-closing-text"
                className="max-h-72 overflow-y-auto"
                disabled={busy}
                maxLength={PROMPT_LIBRARY_TEXT_MAX_LENGTH}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={gt`Applies to`}>
                <Select
                  value={scopeKind}
                  onValueChange={(value) => {
                    if (value !== null) setScopeKind(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Applies to`} disabled={busy}>
                    <SelectValue>{scopeLabels[scopeKind]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(["general", "profile", "project"] as const).map((kind) => (
                      <SelectItem
                        key={kind}
                        value={kind}
                        disabled={kind === "project" && projects.length === 0}
                      >
                        {scopeLabels[kind]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              {scopeKind === "project" ? (
                <Field label={gt`Project`}>
                  <Select
                    value={projectId}
                    onValueChange={(value) => {
                      if (value !== null) setProjectId(value);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Project`} disabled={busy}>
                      <SelectValue>{projectTitle(projectId)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}
            </div>
            <Field label={gt`When it is added`}>
              <RadioGroup
                aria-label={gt`When it is added`}
                disabled={busy}
                value={mode}
                onValueChange={(value) => setMode(value as MessageClosingMode)}
                className="grid grid-cols-1 sm:grid-cols-2"
              >
                {(["auto", "manual"] as const).map((choice) => (
                  <label
                    key={choice}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-lg border p-2.5 text-sm",
                      choice === mode ? "border-ring/60 bg-accent/40" : "border-border",
                    )}
                  >
                    <Radio value={choice} />
                    <span className="min-w-0 space-y-0.5">
                      <span className="block font-medium">
                        {choice === "auto" ? <T>Automatic</T> : <T>On request</T>}
                      </span>
                      <span className="block text-muted-foreground text-xs">
                        {choice === "auto" ? (
                          <T>Every message starts with it. Remove it from one with a click.</T>
                        ) : (
                          <T>Messages start without it. Add it with a click.</T>
                        )}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </Field>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={busy || !valid}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}
