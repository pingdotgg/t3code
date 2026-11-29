import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  BotPlaybook,
  BotWithLiveState,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookOpenIcon, PlayIcon, PlusIcon, SaveIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { botsEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { sanitizeBotSlugInput } from "./botUiHelpers";

const DEFAULT_PROJECT_VALUE = "__default__";

export function BotPlaybooksTab({
  environmentId,
  bot,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const playbooksQuery = useEnvironmentQuery(
    botsEnvironment.playbooksList({ environmentId, input: { botId: bot.id } }),
  );
  const savePlaybook = useAtomCommand(botsEnvironment.playbooksSave, { reportFailure: false });
  const deletePlaybook = useAtomCommand(botsEnvironment.playbooksDelete, { reportFailure: false });
  const launchThread = useAtomCommand(botsEnvironment.threadsLaunch, { reportFailure: false });
  const canSavePlaybook = useAtomValue(botsEnvironment.playbooksSave.permissionAtom(environmentId));
  const canDeletePlaybook = useAtomValue(
    botsEnvironment.playbooksDelete.permissionAtom(environmentId),
  );
  const canRunPlaybook =
    useAtomValue(botsEnvironment.threadsLaunch.permissionAtom(environmentId)) &&
    bot.archivedAt === null;
  const allProjects = useProjects();

  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const assignedProjects =
    bot.assignedProjectIds.length > 0
      ? envProjects.filter((project) => bot.assignedProjectIds.includes(project.id))
      : envProjects;
  const selectableProjects = assignedProjects.length > 0 ? assignedProjects : envProjects;

  const playbooks = playbooksQuery.data?.playbooks ?? [];
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [slugInput, setSlugInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [descriptionInput, setDescriptionInput] = useState("");
  const [contentInput, setContentInput] = useState("");
  const [runProjectId, setRunProjectId] = useState<string | null>(null);
  const effectiveRunProjectId =
    runProjectId !== null &&
    (runProjectId === DEFAULT_PROJECT_VALUE ||
      selectableProjects.some((project) => project.id === runProjectId))
      ? runProjectId
      : (selectableProjects[0]?.id ?? DEFAULT_PROJECT_VALUE);
  const [saving, setSaving] = useState(false);
  const [runningSlug, setRunningSlug] = useState<string | null>(null);

  const openEditor = (playbook: BotPlaybook | null) => {
    if (playbook === null) {
      setEditingSlug("__new__");
      setSlugInput("");
      setTitleInput("");
      setDescriptionInput("");
      setContentInput("# Steps\n\n1. ");
      return;
    }
    setEditingSlug(playbook.slug);
    setSlugInput(playbook.slug);
    setTitleInput(playbook.title);
    setDescriptionInput(playbook.description ?? "");
    setContentInput(playbook.content);
  };

  const handleSave = async () => {
    const cleanSlug = sanitizeBotSlugInput(slugInput || titleInput);
    if (cleanSlug.length === 0 || titleInput.trim().length === 0 || saving) {
      toastManager.add({
        type: "error",
        title: gt("Enter a playbook title and valid slug"),
      });
      return;
    }
    setSaving(true);
    const existing = playbooks.find((item) => item.slug === cleanSlug) ?? null;
    const result = await savePlaybook({
      environmentId,
      input: {
        botId: bot.id,
        slug: cleanSlug,
        title: titleInput.trim(),
        description: descriptionInput.trim() || null,
        content: contentInput,
        ...(existing !== null ? { expectedSha256: existing.sha256 } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to save playbook"),
        description: failure instanceof Error ? failure.message : gt("Save failed."),
      });
      return;
    }
    setEditingSlug(null);
    toastManager.add({
      type: "success",
      title: gt("Saved playbook {title}", { title: result.value.playbook.title }),
    });
  };

  const handleDelete = async (slug: string) => {
    if (saving) return;
    setSaving(true);
    const result = await deletePlaybook({
      environmentId,
      input: { botId: bot.id, slug },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to delete playbook"),
        description: failure instanceof Error ? failure.message : gt("Delete failed."),
      });
      return;
    }
    if (editingSlug === slug) {
      setEditingSlug(null);
    }
    toastManager.add({ type: "success", title: gt("Playbook deleted") });
  };

  const handleRunNow = async (playbook: BotPlaybook) => {
    if (runningSlug !== null || !canRunPlaybook) return;
    setRunningSlug(playbook.slug);
    const result = await launchThread({
      environmentId,
      input: {
        botId: bot.id,
        title: playbook.title,
        playbookSlug: playbook.slug,
        ...(effectiveRunProjectId !== DEFAULT_PROJECT_VALUE
          ? { projectId: effectiveRunProjectId as ProjectId }
          : {}),
        ...(bot.mainThreadId !== null ? { parentThreadId: bot.mainThreadId } : {}),
      },
    });
    setRunningSlug(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to run playbook"),
        description: failure instanceof Error ? failure.message : gt("Launch failed."),
      });
      return;
    }
    onSelectThread(result.value.threadId);
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          <T>Playbooks</T>
        </span>
        <Button
          variant="outline"
          size="xs"
          disabled={!canSavePlaybook}
          onClick={() => openEditor(null)}
        >
          <PlusIcon />
          <T>New playbook</T>
        </Button>
      </div>

      {selectableProjects.length > 1 ? (
        <div className="space-y-1">
          <Label htmlFor="bot-playbook-run-project">
            <T>Run target project</T>
          </Label>
          <Select
            value={effectiveRunProjectId}
            onValueChange={(value) => {
              if (value !== null) setRunProjectId(value);
            }}
          >
            <SelectTrigger id="bot-playbook-run-project" size="sm">
              <SelectValue>
                {selectableProjects.find((project) => project.id === effectiveRunProjectId)
                  ?.title ?? <T>Bot default workspace</T>}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={DEFAULT_PROJECT_VALUE}>
                <T>Bot default workspace</T>
              </SelectItem>
              {selectableProjects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}

      {editingSlug !== null ? (
        <div className="space-y-2.5 rounded-xl border bg-muted/20 p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              size="sm"
              value={titleInput}
              onChange={(event) => {
                setTitleInput(event.target.value);
                if (editingSlug === "__new__") {
                  setSlugInput(sanitizeBotSlugInput(event.target.value));
                }
              }}
              placeholder={gt("Playbook title")}
            />
            <Input
              size="sm"
              value={slugInput}
              disabled={editingSlug !== "__new__"}
              onChange={(event) => setSlugInput(sanitizeBotSlugInput(event.target.value))}
              placeholder={gt("slug-name")}
            />
          </div>
          <Input
            size="sm"
            value={descriptionInput}
            onChange={(event) => setDescriptionInput(event.target.value)}
            placeholder={gt("Short description (optional)")}
          />
          <Textarea
            rows={7}
            value={contentInput}
            onChange={(event) => setContentInput(event.target.value)}
            placeholder={gt("Markdown instructions...")}
          />
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" size="xs" onClick={() => setEditingSlug(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={saving || !canSavePlaybook}
              onClick={() => void handleSave()}
            >
              <SaveIcon />
              {saving ? <T>Saving...</T> : <T>Save playbook</T>}
            </Button>
          </div>
        </div>
      ) : null}

      {playbooks.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">
          <T>No playbooks yet. Create a Markdown playbook to reuse across routines and runs.</T>
        </p>
      ) : (
        <ul className="space-y-2">
          {playbooks.map((playbook) => {
            const isEditing = editingSlug === playbook.slug;
            return (
              <li
                key={playbook.id}
                className={cn(
                  "list-none rounded-lg border p-3 text-xs [content-visibility:auto] [contain-intrinsic-block-size:auto_76px]",
                  isEditing && "border-primary",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => openEditor(playbook)}
                    className="min-w-0 flex-1 cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{playbook.title}</span>
                    </div>
                    <p className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                      {playbook.relativePath}
                    </p>
                    {playbook.description ? (
                      <p className="mt-1 line-clamp-2 text-muted-foreground">
                        {playbook.description}
                      </p>
                    ) : null}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={runningSlug !== null || !canRunPlaybook}
                      onClick={() => void handleRunNow(playbook)}
                    >
                      <PlayIcon />
                      <T>Run now</T>
                    </Button>
                    <Button
                      variant="ghost-destructive"
                      size="icon-xs"
                      disabled={!canDeletePlaybook}
                      aria-label={gt("Delete playbook")}
                      onClick={() => void handleDelete(playbook.slug)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
