import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  PROJECT_PROMPT_MAX_LENGTH,
  type EnvironmentId,
  type ProjectAction,
  type ProjectScriptIcon,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { ScriptIcon } from "./ProjectActionIcon";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import React, { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import {
  keybindingValueForCommand,
  decodeProjectScriptKeybindingRule,
} from "~/lib/projectScriptKeybindings";
import { keybindingFromKeyboardEvent } from "~/components/settings/KeybindingsSettings.logic";
import {
  commandForProjectScript,
  nextProjectScriptId,
  projectActionInput,
  type ProjectActionInput,
} from "~/projectScripts";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useComposerMenuState } from "./chat/useComposerMenuState";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

const SCRIPT_ICONS: Array<{ id: ProjectScriptIcon; label: string }> = [
  { id: "play", label: msg("Play") },
  { id: "test", label: msg("Test") },
  { id: "lint", label: msg("Lint") },
  { id: "configure", label: msg("Configure") },
  { id: "build", label: msg("Build") },
  { id: "debug", label: msg("Debug") },
];

export type NewProjectScriptInput = ProjectActionInput & {
  /** Omit to preserve the current shortcut when the form did not edit it. */
  keybinding?: string | null;
};

export type ProjectScriptActionResult = AtomCommandResult<void, unknown>;

export const EMPTY_PROJECT_SCRIPT_INPUT: NewProjectScriptInput = {
  name: "",
  command: "",
  icon: "play",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  stopOnSettle: false,
  keybinding: null,
  previewUrl: null,
  autoOpenPreview: false,
};

/**
 * `onActionCreated` reports a new action's ID once its settings are saved, so a
 * retry after a later failure (such as the shortcut write) updates that action
 * instead of creating another.
 */
export type ProjectScriptSubmit = (
  scriptId: string | null,
  input: NewProjectScriptInput,
  onActionCreated: (scriptId: string) => void,
  retryingCreation: boolean,
) => Promise<ProjectScriptActionResult>;

export interface ProjectScriptEditorRequest {
  scriptId: string | null;
  initial: NewProjectScriptInput;
  createdScriptId?: string;
  error?: string;
}

export function editorRequestForScript(
  script: ProjectAction,
  keybindings: ResolvedKeybindingsConfig,
): ProjectScriptEditorRequest {
  return {
    scriptId: script.id,
    initial: {
      ...projectActionInput(script),
      keybinding: keybindingValueForCommand(keybindings, commandForProjectScript(script.id)),
    },
  };
}

export function ProjectScriptEditorDialog({
  environmentId,
  editScope = AuthOrchestrationOperateScope,
  supportsPromptActions = false,
  request,
  scripts,
  onSubmit,
  onDelete,
  onClose,
}: {
  environmentId: EnvironmentId;
  editScope?: typeof AuthOrchestrationOperateScope | typeof AuthSettingsWriteScope;
  request: ProjectScriptEditorRequest | null;
  scripts: ReadonlyArray<ProjectAction>;
  supportsPromptActions?: boolean;
  onSubmit: ProjectScriptSubmit;
  onDelete: (scriptId: string) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const canEditActions = useEnvironmentScope(environmentId, editScope);
  // Scope errors by request so late saves cannot overwrite a newer request's error.
  const [errorState, setErrorState] = useState<{
    readonly request: ProjectScriptEditorRequest;
    readonly message: string | null;
  } | null>(null);
  const validationError =
    request === null
      ? null
      : errorState?.request === request
        ? errorState.message
        : (request.error ?? null);
  const setValidationError = (message: string | null) => {
    if (request !== null) setErrorState({ request, message });
  };
  // The last opened request stays shown while the dialog animates closed. Each
  // new request mounts a fresh form, which drops the previous request's save.
  const [shown, setShown] = useState<{
    readonly request: ProjectScriptEditorRequest;
    readonly key: number;
  } | null>(request === null ? null : { request, key: 0 });
  if (request !== null && request !== shown?.request) {
    setShown({ request, key: (shown?.key ?? 0) + 1 });
  }
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useComposerMenuState(!canEditActions);
  const [deleteName, setDeleteName] = useState("");

  return (
    <>
      <Dialog
        open={request !== null}
        // A stray click outside would discard the unsaved draft; Escape and Cancel still close it.
        disablePointerDismissal
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        {/* The form owns its fields so a keystroke re-renders it, not the dialog chrome. */}
        <DialogPopup>
          {shown ? (
            <ProjectScriptEditorForm
              key={shown.key}
              environmentId={environmentId}
              editScope={editScope}
              supportsPromptActions={supportsPromptActions}
              request={shown.request}
              scripts={scripts}
              validationError={validationError}
              onValidationError={setValidationError}
              onSubmit={onSubmit}
              onRequestDelete={(name) => {
                setDeleteName(name);
                setDeleteConfirmOpen(true);
              }}
              onClose={onClose}
            />
          ) : null}
        </DialogPopup>
      </Dialog>

      <AlertDialog open={deleteConfirmOpen && canEditActions} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete action "<Var>{deleteName}</Var>"?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>This action cannot be undone.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canEditActions}
              onClick={() => {
                if (!request?.scriptId) return;
                if (!readEnvironmentScope(environmentId, editScope)) {
                  setValidationError(gt("This connection cannot change project actions."));
                  return;
                }
                setDeleteConfirmOpen(false);
                onClose();
                onDelete(request.scriptId);
              }}
            >
              <T>Delete action</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function ProjectScriptEditorForm({
  environmentId,
  editScope,
  supportsPromptActions,
  request,
  scripts,
  validationError,
  onValidationError: setValidationError,
  onSubmit,
  onRequestDelete,
  onClose,
}: {
  environmentId: EnvironmentId;
  editScope: typeof AuthOrchestrationOperateScope | typeof AuthSettingsWriteScope;
  request: ProjectScriptEditorRequest;
  scripts: ReadonlyArray<ProjectAction>;
  supportsPromptActions: boolean;
  validationError: string | null;
  onValidationError: (error: string | null) => void;
  onSubmit: ProjectScriptSubmit;
  onRequestDelete: (name: string) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canEditActions = useEnvironmentScope(environmentId, editScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const formId = React.useId();
  const initial = request.initial;
  const initialCommand = "command" in initial ? initial : null;
  const initialPrompt = "prompt" in initial ? initial : null;
  const [name, setName] = useState(initial.name);
  const [kind, setKind] = useState<"command" | "prompt">(initialPrompt ? "prompt" : "command");
  const [command, setCommand] = useState(initialCommand?.command ?? "");
  const [prompt, setPrompt] = useState(initialPrompt?.prompt ?? "");
  const [insertOnly, setInsertOnly] = useState(initialPrompt?.insertOnly ?? false);
  const [icon, setIcon] = useState<ProjectScriptIcon>(request.initial.icon);
  const [iconPickerOpen, setIconPickerOpen] = useComposerMenuState(!canEditActions);
  const [runOnWorktreeCreate, setRunOnWorktreeCreate] = useState(
    initialCommand?.runOnWorktreeCreate ?? false,
  );
  const [waitForSetup, setWaitForSetup] = useState(initialCommand?.waitForSetup ?? false);
  const [runOnSettle, setRunOnSettle] = useState(initialCommand?.runOnSettle ?? false);
  const [stopOnSettle, setStopOnSettle] = useState(initialCommand?.stopOnSettle ?? false);
  const [keybinding, setKeybinding] = useState(request.initial.keybinding ?? "");
  const [previewUrl, setPreviewUrl] = useState(initialCommand?.previewUrl ?? "");
  const [autoOpenPreview, setAutoOpenPreview] = useState(initialCommand?.autoOpenPreview ?? false);
  const [isSaving, setIsSaving] = useState(false);
  const createdScriptIdRef = useRef(request.createdScriptId ?? null);
  const pendingSubmissionRef = useRef<object | null>(null);
  // A save that settles after this form is replaced must not close or error
  // the request that replaced it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the pending save on unmount so a late result cannot close or fail the next request
  useEffect(
    () => () => {
      pendingSubmissionRef.current = null;
    },
    [],
  );

  const isEditing = request.scriptId != null;

  const close = () => {
    pendingSubmissionRef.current = null;
    setIsSaving(false);
    setIconPickerOpen(false);
    onClose();
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!readEnvironmentScope(environmentId, editScope)) return;
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") return;
    // Leave bare Escape unhandled so it keeps dismissing the dialog.
    if (
      event.key === "Escape" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Backspace" || event.key === "Delete") {
      setKeybinding("");
      return;
    }
    const next = keybindingFromKeyboardEvent(event, navigator.platform);
    if (!next) return;
    setKeybinding(next);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pendingSubmissionRef.current !== null) return;
    if (!readEnvironmentScope(environmentId, editScope)) {
      setValidationError(gt("This connection cannot change project actions."));
      return;
    }
    const changesKeybinding =
      (keybinding.trim() || null) !== (request.initial.keybinding?.trim() || null);
    const canChangeKeybinding = readEnvironmentScope(environmentId, AuthSettingsWriteScope);
    if (changesKeybinding && !canChangeKeybinding) {
      setValidationError(gt("This connection cannot change keyboard shortcuts."));
      return;
    }
    const trimmedName = name.trim();
    const trimmedCommand = command.trim();
    const trimmedPrompt = prompt.trim();
    if (trimmedName.length === 0) {
      setValidationError(gt("Name is required."));
      return;
    }
    if (kind === "prompt" && (!supportsPromptActions || !canChangeKeybinding)) {
      setValidationError(gt("This connection cannot save prompt actions."));
      return;
    }
    if (kind === "prompt" && trimmedPrompt.length === 0) {
      setValidationError(gt("Prompt text is required."));
      return;
    }
    if (kind === "command" && trimmedCommand.length === 0) {
      setValidationError(gt("Command is required."));
      return;
    }

    setValidationError(null);
    const createdScriptId = createdScriptIdRef.current;
    const scriptId = request.scriptId ?? createdScriptId;
    let payload: NewProjectScriptInput;
    try {
      const scriptIdForValidation =
        scriptId ??
        nextProjectScriptId(
          trimmedName,
          scripts.map((script) => script.id),
        );
      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding,
        command: commandForProjectScript(scriptIdForValidation),
      });
      const trimmedPreviewUrl = previewUrl.trim();
      payload = {
        name: trimmedName,
        icon,
        ...((request.scriptId === null && canChangeKeybinding) || changesKeybinding
          ? { keybinding: keybindingRule?.key ?? null }
          : {}),
        ...(kind === "prompt"
          ? { prompt: trimmedPrompt, insertOnly }
          : {
              command: trimmedCommand,
              runOnWorktreeCreate,
              waitForSetup: runOnWorktreeCreate && waitForSetup,
              runOnSettle,
              stopOnSettle,
              previewUrl: trimmedPreviewUrl.length > 0 ? trimmedPreviewUrl : null,
              autoOpenPreview: trimmedPreviewUrl.length > 0 ? autoOpenPreview : false,
            }),
      } satisfies NewProjectScriptInput;
    } catch (error) {
      setValidationError(thrownErrorMessage(error, m) ?? gt("Failed to save action."));
      return;
    }

    const submission = {};
    pendingSubmissionRef.current = submission;
    setIsSaving(true);
    setIconPickerOpen(false);
    try {
      const result = await onSubmit(
        scriptId,
        payload,
        (id) => {
          if (pendingSubmissionRef.current === submission) {
            createdScriptIdRef.current = id;
          }
        },
        createdScriptId !== null,
      );
      if (pendingSubmissionRef.current === submission) {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            setValidationError(thrownErrorMessage(error, m) ?? gt("Failed to save action."));
          }
        } else {
          close();
        }
      }
    } catch (error) {
      if (pendingSubmissionRef.current === submission) {
        setValidationError(thrownErrorMessage(error, m) ?? gt("Failed to save action."));
      }
    }
    if (pendingSubmissionRef.current === submission) {
      pendingSubmissionRef.current = null;
      setIsSaving(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isEditing ? <T>Edit Action</T> : <T>Add Action</T>}</DialogTitle>
        <DialogDescription>
          <T>Run an action from the thread details panel or assign it a shortcut.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form id={formId} onSubmit={submit}>
          <fieldset className="space-y-4" disabled={isSaving || !canEditActions}>
            <div className="space-y-1.5">
              <Label htmlFor="script-name">
                <T>Name</T>
              </Label>
              <div className="flex items-center gap-2">
                <Popover onOpenChange={setIconPickerOpen} open={iconPickerOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        className="size-9 shrink-0"
                        aria-label={gt("Choose icon")}
                      />
                    }
                  >
                    <ScriptIcon icon={icon} prompt={kind === "prompt"} className="size-4.5" />
                  </PopoverTrigger>
                  <PopoverPopup align="start">
                    <div className="grid grid-cols-3 gap-2">
                      {SCRIPT_ICONS.map((entry) => {
                        const isSelected = entry.id === icon;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            className={`relative flex flex-col items-center gap-2 rounded-md border px-2 py-2 text-xs dark:border-transparent ${
                              isSelected
                                ? "border-primary/70 bg-primary/10 ring-inset dark:ring-1 dark:ring-primary/30"
                                : "border-border/70 hover:bg-accent/60 dark:bg-white/[0.035]"
                            }`}
                            onClick={() => {
                              setIcon(entry.id);
                              setIconPickerOpen(false);
                            }}
                          >
                            <ScriptIcon
                              icon={entry.id}
                              prompt={kind === "prompt"}
                              className="size-4"
                            />
                            <span>{m(entry.label)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </PopoverPopup>
                </Popover>
                <Input
                  id="script-name"
                  autoFocus
                  placeholder={gt("Test", { $context: "example action name" })}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>
            {supportsPromptActions && (canWriteSettings || initialPrompt !== null) ? (
              <div className="flex flex-col gap-1.5">
                <Label id="script-kind-label">
                  <T>Action type</T>
                </Label>
                <ToggleGroup
                  aria-labelledby="script-kind-label"
                  disabled={isSaving || !canEditActions}
                  value={[kind]}
                  onValueChange={(values) => {
                    const value = values[0];
                    if (value === "command" || value === "prompt") {
                      setKind(value);
                      setValidationError(null);
                    }
                  }}
                >
                  <ToggleGroupItem value="command">
                    <T context="project action type">Command</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="prompt">
                    <T context="project action type">Prompt</T>
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="script-keybinding">
                <T>Keybinding</T>
              </Label>
              <Input
                data-keybinding-capture=""
                disabled={!canWriteSettings}
                id="script-keybinding"
                placeholder={gt("Press shortcut")}
                value={keybinding}
                readOnly
                onKeyDown={captureKeybinding}
              />
              <p className="text-xs text-muted-foreground">
                <T>
                  Press a shortcut. Use <code>Backspace</code> to clear. Shortcuts are
                  environment-wide. Projects using the same action share its shortcut.
                </T>
              </p>
            </div>
            {kind === "prompt" ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="action-prompt">
                    <T>Prompt text</T>
                  </Label>
                  <Textarea
                    id="action-prompt"
                    rows={5}
                    maxLength={PROJECT_PROMPT_MAX_LENGTH}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    aria-describedby="action-prompt-hint"
                  />
                  <p id="action-prompt-hint" className="text-xs text-muted-foreground">
                    <T>
                      Send this to the current thread. If there’s a draft, append it for review.
                    </T>
                  </p>
                </div>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span>
                    <T>Always review before sending</T>
                  </span>
                  <Switch checked={insertOnly} onCheckedChange={setInsertOnly} />
                </label>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="script-command">
                    <T>Command</T>
                  </Label>
                  <Textarea
                    id="script-command"
                    data-script-command-input
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
                    placeholder="bun test"
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="script-preview-url">
                    <T>Preview URL (optional)</T>
                  </Label>
                  <Input
                    id="script-preview-url"
                    placeholder="http://localhost:5173"
                    value={previewUrl}
                    onChange={(event) => setPreviewUrl(event.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    <T>Open this URL in the in-app preview when this action runs.</T>
                  </p>
                </div>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span>
                    <T>Run automatically on worktree creation</T>
                  </span>
                  <Switch
                    checked={runOnWorktreeCreate}
                    onCheckedChange={(checked) => setRunOnWorktreeCreate(Boolean(checked))}
                  />
                </label>
                <label
                  className={`flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035] ${
                    runOnWorktreeCreate ? "" : "opacity-60"
                  }`}
                >
                  <span>
                    <T>Wait for it to finish before the agent starts</T>
                  </span>
                  <Switch
                    checked={waitForSetup}
                    disabled={!runOnWorktreeCreate}
                    onCheckedChange={(checked) => setWaitForSetup(Boolean(checked))}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span>
                    <T>Run in the thread's worktree when the thread settles</T>
                  </span>
                  <Switch
                    checked={runOnSettle}
                    onCheckedChange={(checked) => setRunOnSettle(Boolean(checked))}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span>
                    <T>Stop this action when the thread settles</T>
                  </span>
                  <Switch
                    checked={stopOnSettle}
                    onCheckedChange={(checked) => setStopOnSettle(Boolean(checked))}
                  />
                </label>
                <label
                  className={`flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035] ${
                    previewUrl.trim().length === 0 ? "opacity-60" : ""
                  }`}
                >
                  <span>
                    <T>Open preview automatically when this action runs</T>
                  </span>
                  <Switch
                    checked={autoOpenPreview}
                    disabled={previewUrl.trim().length === 0}
                    onCheckedChange={(checked) => setAutoOpenPreview(Boolean(checked))}
                  />
                </label>
              </div>
            )}
            {validationError && (
              <p role="alert" className="text-sm text-destructive">
                {validationError}
              </p>
            )}
          </fieldset>
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        {isEditing && (
          <Button
            type="button"
            variant="destructive-outline"
            className="mr-auto"
            disabled={isSaving || !canEditActions}
            onClick={() => onRequestDelete(name)}
          >
            <T context="verb, delete the action">Delete</T>
          </Button>
        )}
        <Button type="button" variant="outline" onClick={close}>
          <T>Cancel</T>
        </Button>
        <Button form={formId} type="submit" disabled={isSaving || !canEditActions}>
          {isSaving ? <T>Saving…</T> : isEditing ? <T>Save changes</T> : <T>Save action</T>}
        </Button>
      </DialogFooter>
    </>
  );
}
