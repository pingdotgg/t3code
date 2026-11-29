import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_HANDLE_PATTERN,
  type BotId,
  type BotWithLiveState,
  type EnvironmentId,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { isImeComposingEnter } from "../../lib/modernWeb";
import { cn } from "../../lib/utils";
import { botsEnvironment, useBotEditorDialogStore } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { BotAvatar } from "./BotAvatar";
import { BOT_AVATAR_COLOR_PRESETS, buildBotAvatar, sanitizeBotHandleInput } from "./botUiHelpers";

const RUNTIME_MODE_DEFAULT = "__default__";

export function BotEditorDialogHost() {
  const state = useBotEditorDialogStore((store) => store.state);
  const close = useBotEditorDialogStore((store) => store.close);

  if (!state.open) {
    return null;
  }

  return (
    <BotEditorDialog
      key={
        state.mode === "edit"
          ? `edit:${state.environmentId}:${state.botId}`
          : `create:${state.environmentId}`
      }
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      environmentId={state.environmentId}
      botId={state.mode === "edit" ? state.botId : null}
    />
  );
}

function BotEditorDialog({
  open,
  onOpenChange,
  environmentId,
  botId,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botId: BotId | null;
}) {
  const existingQuery = useEnvironmentQuery(
    botId === null ? null : botsEnvironment.get({ environmentId, input: { botId } }),
  );
  const existingBot = existingQuery.data?.bot ?? null;

  if (botId !== null && existingBot === null) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Edit Bot</T>
            </DialogTitle>
            <DialogDescription>
              {existingQuery.error ? existingQuery.error : <T>Loading bot details...</T>}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              <T>Close</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }

  return (
    <BotEditorDialogForm
      key={existingBot ? `${existingBot.id}:${existingBot.updatedAt}` : "new"}
      open={open}
      onOpenChange={onOpenChange}
      environmentId={environmentId}
      existingBot={existingBot}
    />
  );
}

function BotEditorDialogForm({
  open,
  onOpenChange,
  environmentId,
  existingBot,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly existingBot: BotWithLiveState | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setSidebarMode = useUiStateStore((store) => store.setSidebarMode);
  const allProjects = useProjects();
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);

  const createBot = useAtomCommand(botsEnvironment.create, { reportFailure: false });
  const updateBot = useAtomCommand(botsEnvironment.update, { reportFailure: false });
  const archiveBot = useAtomCommand(botsEnvironment.archive, { reportFailure: false });
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });
  const deleteBot = useAtomCommand(botsEnvironment.delete, { reportFailure: false });
  const ensureMainThread = useAtomCommand(botsEnvironment.ensureMainThread, {
    reportFailure: false,
  });
  const canCreateBot = useAtomValue(botsEnvironment.create.permissionAtom(environmentId));
  const canUpdateBot = useAtomValue(botsEnvironment.update.permissionAtom(environmentId));
  const canArchiveBot = useAtomValue(botsEnvironment.archive.permissionAtom(environmentId));
  const canRestoreBot = useAtomValue(botsEnvironment.restore.permissionAtom(environmentId));
  const canDeleteBot = useAtomValue(botsEnvironment.delete.permissionAtom(environmentId));
  const canSaveForm = existingBot === null ? canCreateBot : canUpdateBot;
  const canToggleArchive =
    existingBot === null ? false : existingBot.archivedAt === null ? canArchiveBot : canRestoreBot;

  const [name, setName] = useState(existingBot?.name ?? "");
  const [handle, setHandle] = useState(existingBot?.handle ?? "");
  const [handleTouched, setHandleTouched] = useState(existingBot !== null);
  const [description, setDescription] = useState(existingBot?.description ?? "");
  const [rolePrompt, setRolePrompt] = useState(existingBot?.rolePrompt ?? "");
  const [avatarEmoji, setAvatarEmoji] = useState(
    existingBot?.avatar.kind === "emoji" ? existingBot.avatar.value : "",
  );
  const [avatarColor, setAvatarColor] = useState(
    existingBot?.avatar.color ?? BOT_AVATAR_COLOR_PRESETS[0],
  );
  const [defaultRuntimeMode, setDefaultRuntimeMode] = useState<string>(
    existingBot?.defaultRuntimeMode ?? RUNTIME_MODE_DEFAULT,
  );
  const [assignedProjectIds, setAssignedProjectIds] = useState<ReadonlyArray<ProjectId>>(
    existingBot?.assignedProjectIds ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const effectiveHandle = sanitizeBotHandleInput(handleTouched ? handle : name);
  const handleValid = effectiveHandle.length > 0 && BOT_HANDLE_PATTERN.test(effectiveHandle);
  const canSubmit = canSaveForm && name.trim().length > 0 && handleValid && !saving;

  const previewAvatar = buildBotAvatar({
    emoji: avatarEmoji,
    name: name.trim() || gt("Bot"),
    handle: effectiveHandle || "bot",
    color: avatarColor,
  });

  const toggleProject = (projectId: ProjectId) => {
    setAssignedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    );
  };

  const handleSave = async () => {
    if (!canSubmit) {
      setFormError(gt("Enter a name and a valid handle (letters, numbers, hyphens, underscores)."));
      return;
    }
    setSaving(true);
    setFormError(null);

    const resolvedRuntimeMode: RuntimeMode | null =
      defaultRuntimeMode === RUNTIME_MODE_DEFAULT ? null : (defaultRuntimeMode as RuntimeMode);
    const avatar = buildBotAvatar({
      emoji: avatarEmoji,
      name: name.trim(),
      handle: effectiveHandle,
      color: avatarColor,
    });

    if (existingBot === null) {
      const created = await createBot({
        environmentId,
        input: {
          name: name.trim(),
          handle: effectiveHandle,
          description: description.trim() || undefined,
          rolePrompt: rolePrompt.trim(),
          avatar,
          defaultRuntimeMode: resolvedRuntimeMode,
          assignedProjectIds: [...assignedProjectIds],
        },
      });
      if (created._tag === "Failure") {
        setSaving(false);
        const failure = squashAtomCommandFailure(created);
        setFormError(failure instanceof Error ? failure.message : gt("Failed to create bot."));
        return;
      }
      const createdBotId = created.value.bot.id;
      const ensured = await ensureMainThread({
        environmentId,
        input: { botId: createdBotId },
      });
      setSaving(false);
      onOpenChange(false);
      setSidebarMode("bots");
      void navigate({
        to: "/bots/$botId",
        params: { botId: createdBotId },
        search: {
          env: environmentId,
          ...(ensured._tag === "Success" ? { thread: ensured.value.threadId } : {}),
        },
      });
      return;
    }

    const updated = await updateBot({
      environmentId,
      input: {
        botId: existingBot.id,
        name: name.trim(),
        handle: effectiveHandle,
        description: description.trim() || null,
        rolePrompt: rolePrompt.trim(),
        avatar,
        defaultRuntimeMode: resolvedRuntimeMode,
        assignedProjectIds: [...assignedProjectIds],
      },
    });
    setSaving(false);
    if (updated._tag === "Failure") {
      const failure = squashAtomCommandFailure(updated);
      setFormError(failure instanceof Error ? failure.message : gt("Failed to save bot."));
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Bot updated"),
    });
    onOpenChange(false);
  };

  const handleToggleArchive = async () => {
    if (existingBot === null || saving) return;
    setSaving(true);
    const result =
      existingBot.archivedAt === null
        ? await archiveBot({ environmentId, input: { botId: existingBot.id } })
        : await restoreBot({ environmentId, input: { botId: existingBot.id } });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setFormError(
        failure instanceof Error ? failure.message : gt("Failed to update archive state."),
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: existingBot.archivedAt === null ? gt("Bot archived") : gt("Bot restored"),
    });
    onOpenChange(false);
  };

  const handleDelete = async () => {
    if (existingBot === null || saving) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    const result = await deleteBot({ environmentId, input: { botId: existingBot.id } });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setFormError(failure instanceof Error ? failure.message : gt("Failed to delete bot."));
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Bot deleted"),
    });
    onOpenChange(false);
    void navigate({ to: "/bots", search: { env: environmentId } });
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEnter(event)) return;
    if (event.key === "Enter" && canSubmit) {
      event.preventDefault();
      void handleSave();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <BotAvatar
              avatar={previewAvatar}
              name={name.trim() || gt("Bot")}
              handle={effectiveHandle || "bot"}
              size="lg"
            />
            <div className="min-w-0 flex-1">
              <DialogTitle>{existingBot === null ? <T>New Bot</T> : <T>Edit Bot</T>}</DialogTitle>
              <DialogDescription>
                {existingBot === null ? (
                  <T>Configure identity, role prompt, and assigned projects.</T>
                ) : (
                  `@${existingBot.handle}`
                )}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <DialogPanel>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-name">
                <T>Name</T>
              </Label>
              <Input
                id="bot-editor-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={gt("Release Captain")}
                autoFocus
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-handle">
                <T>Handle</T>
              </Label>
              <Input
                id="bot-editor-handle"
                value={handleTouched ? handle : effectiveHandle}
                onChange={(event) => {
                  setHandleTouched(true);
                  setHandle(sanitizeBotHandleInput(event.target.value));
                }}
                onKeyDown={handleInputKeyDown}
                placeholder={gt("release-captain")}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-emoji">
                <T>Avatar emoji (optional)</T>
              </Label>
              <Input
                id="bot-editor-emoji"
                value={avatarEmoji}
                onChange={(event) => setAvatarEmoji(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={gt("Leave blank for monogram")}
              />
            </div>

            <div className="space-y-1.5">
              <Label>
                <T>Accent color</T>
              </Label>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {BOT_AVATAR_COLOR_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    aria-label={preset}
                    aria-pressed={avatarColor === preset}
                    onClick={() => setAvatarColor(preset)}
                    className={cn(
                      "size-6 cursor-pointer rounded-full border transition-transform",
                      avatarColor === preset
                        ? "scale-110 ring-2 ring-ring ring-offset-2 ring-offset-background"
                        : "opacity-80 hover:opacity-100",
                    )}
                    style={{ backgroundColor: preset, borderColor: preset }}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bot-editor-description">
              <T>Description</T>
            </Label>
            <Input
              id="bot-editor-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={gt("Reviews PRs, monitors CI, and prepares release notes")}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bot-editor-role">
              <T>Role prompt</T>
            </Label>
            <Textarea
              id="bot-editor-role"
              value={rolePrompt}
              onChange={(event) => setRolePrompt(event.target.value)}
              rows={4}
              placeholder={gt("Describe this bot's responsibilities, style, and boundaries...")}
            />
          </div>

          <div className="space-y-1.5">
            <Label>
              <T>Default runtime mode</T>
            </Label>
            <Select
              value={defaultRuntimeMode}
              onValueChange={(value) => {
                if (value !== null) setDefaultRuntimeMode(value);
              }}
            >
              <SelectTrigger>
                <SelectValue>
                  {defaultRuntimeMode === RUNTIME_MODE_DEFAULT ? (
                    <T>Inherit environment default</T>
                  ) : defaultRuntimeMode === "approval-required" ? (
                    <T>Approval required</T>
                  ) : (
                    <T>Full access</T>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={RUNTIME_MODE_DEFAULT}>
                  <T>Inherit environment default</T>
                </SelectItem>
                <SelectItem value="approval-required">
                  <T>Approval required</T>
                </SelectItem>
                <SelectItem value="full-access">
                  <T>Full access</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label>
                <T>Assigned projects</T>
              </Label>
              <span className="text-xs text-muted-foreground">
                {gt("{count} selected", { count: assignedProjectIds.length })}
              </span>
            </div>
            {envProjects.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">
                <T>No projects in this environment yet.</T>
              </p>
            ) : (
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2">
                {envProjects.map((project) => {
                  const checked = assignedProjectIds.includes(project.id);
                  return (
                    <label
                      key={project.id}
                      className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggleProject(project.id)}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{project.title}</span>
                      <span className="max-w-44 truncate text-xs text-muted-foreground">
                        {project.workspaceRoot}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {formError ? (
            <p className="text-xs text-destructive" role="alert">
              {formError}
            </p>
          ) : null}
        </DialogPanel>

        <DialogFooter>
          {existingBot !== null ? (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={saving || !canToggleArchive}
                onClick={() => void handleToggleArchive()}
              >
                {existingBot.archivedAt === null ? (
                  <>
                    <ArchiveIcon />
                    <T>Archive</T>
                  </>
                ) : (
                  <>
                    <RotateCcwIcon />
                    <T>Restore</T>
                  </>
                )}
              </Button>
              <Button
                variant={confirmDelete ? "destructive" : "destructive-outline"}
                size="sm"
                disabled={saving || !canDeleteBot}
                onClick={() => void handleDelete()}
              >
                <Trash2Icon />
                {confirmDelete ? <T>Confirm delete</T> : <T>Delete</T>}
              </Button>
            </div>
          ) : null}
          <Button variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canSubmit} onClick={() => void handleSave()}>
            {existingBot === null ? <T>Create Bot</T> : <T>Save changes</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
