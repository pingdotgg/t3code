import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotWithLiveState, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveIcon, PencilIcon, RotateCcwIcon, SaveIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment, useBotEditorDialogStore } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Separator } from "../ui/separator";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

export function BotSettingsTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openEdit = useBotEditorDialogStore((store) => store.openEdit);
  const allProjects = useProjects();
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);

  const settingsQuery = useEnvironmentQuery(
    botsEnvironment.settingsGet({ environmentId, input: {} }),
  );
  const updateBot = useAtomCommand(botsEnvironment.update, { reportFailure: false });
  const archiveBot = useAtomCommand(botsEnvironment.archive, { reportFailure: false });
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });
  const deleteBot = useAtomCommand(botsEnvironment.delete, { reportFailure: false });
  const updateSettings = useAtomCommand(botsEnvironment.settingsUpdate, { reportFailure: false });
  const canUpdateBot = useAtomValue(botsEnvironment.update.permissionAtom(environmentId));
  const canArchiveBot = useAtomValue(botsEnvironment.archive.permissionAtom(environmentId));
  const canRestoreBot = useAtomValue(botsEnvironment.restore.permissionAtom(environmentId));
  const canDeleteBot = useAtomValue(botsEnvironment.delete.permissionAtom(environmentId));
  const canUpdateSettings = useAtomValue(
    botsEnvironment.settingsUpdate.permissionAtom(environmentId),
  );
  const canToggleArchive = bot.archivedAt === null ? canArchiveBot : canRestoreBot;

  const serverSettings = settingsQuery.data?.settings ?? null;
  const [maxRunsDraft, setMaxRunsDraft] = useState<string | null>(null);
  const [silentDraft, setSilentDraft] = useState<boolean | null>(null);
  const [savingProjects, setSavingProjects] = useState(false);
  const [savingGlobal, setSavingGlobal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const effectiveMaxRuns =
    maxRunsDraft ?? (serverSettings ? String(serverSettings.maxAutonomousRunsPerHour) : "30");
  const effectiveSilent = silentDraft ?? serverSettings?.silentNoUpdateEnabled ?? true;

  const handleToggleProject = async (projectId: ProjectId) => {
    if (savingProjects) return;
    setSavingProjects(true);
    const nextIds = bot.assignedProjectIds.includes(projectId)
      ? bot.assignedProjectIds.filter((id) => id !== projectId)
      : [...bot.assignedProjectIds, projectId];
    const result = await updateBot({
      environmentId,
      input: { botId: bot.id, assignedProjectIds: nextIds },
    });
    setSavingProjects(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to update assigned projects"),
        description: failure instanceof Error ? failure.message : gt("Update failed."),
      });
    }
  };

  const handleSaveGlobalSettings = async () => {
    const parsed = Number(effectiveMaxRuns);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500 || savingGlobal) {
      toastManager.add({
        type: "error",
        title: gt("Autonomous runs per hour must be between 1 and 500"),
      });
      return;
    }
    setSavingGlobal(true);
    const result = await updateSettings({
      environmentId,
      input: {
        maxAutonomousRunsPerHour: parsed,
        silentNoUpdateEnabled: effectiveSilent,
      },
    });
    setSavingGlobal(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to save global bot settings"),
        description: failure instanceof Error ? failure.message : gt("Save failed."),
      });
      return;
    }
    setMaxRunsDraft(null);
    setSilentDraft(null);
    toastManager.add({ type: "success", title: gt("Global bot settings saved") });
  };

  const handleArchiveToggle = async () => {
    const result =
      bot.archivedAt === null
        ? await archiveBot({ environmentId, input: { botId: bot.id } })
        : await restoreBot({ environmentId, input: { botId: bot.id } });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to update archive state"),
        description: failure instanceof Error ? failure.message : gt("Update failed."),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: bot.archivedAt === null ? gt("Bot archived") : gt("Bot restored"),
    });
  };

  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const result = await deleteBot({ environmentId, input: { botId: bot.id } });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to delete bot"),
        description: failure instanceof Error ? failure.message : gt("Delete failed."),
      });
      return;
    }
    toastManager.add({ type: "success", title: gt("Bot deleted") });
    void navigate({ to: "/bots", search: { env: environmentId } });
  };

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 text-xs">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            <T>Bot Profile</T>
          </span>
          <Button
            variant="outline"
            size="xs"
            disabled={!canUpdateBot}
            onClick={() => openEdit(environmentId, bot.id)}
          >
            <PencilIcon />
            <T>Edit profile</T>
          </Button>
        </div>
        <p className="text-muted-foreground">
          {bot.description || <T>No description configured.</T>}
        </p>
      </div>

      <Separator />

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-foreground">
            <T>Assigned Projects</T>
          </span>
          <span className="text-muted-foreground">
            {gt("{count} selected", { count: bot.assignedProjectIds.length })}
          </span>
        </div>
        {envProjects.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No projects in this environment.</T>
          </p>
        ) : (
          <div className="space-y-1 rounded-lg border p-2">
            {envProjects.map((project) => {
              const checked = bot.assignedProjectIds.includes(project.id);
              return (
                <label
                  key={project.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50"
                >
                  <Checkbox
                    checked={checked}
                    disabled={savingProjects || !canUpdateBot}
                    onCheckedChange={() => void handleToggleProject(project.id)}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {project.title}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <Separator />

      <div className="space-y-2.5">
        <span className="font-semibold text-foreground">
          <T>Environment Autonomy Guards</T>
        </span>

        <div className="space-y-1">
          <Label htmlFor="bots-max-runs-per-hour">
            <T>Max autonomous runs per hour (1–500)</T>
          </Label>
          <Input
            id="bots-max-runs-per-hour"
            size="sm"
            type="number"
            min={1}
            max={500}
            disabled={!canUpdateSettings}
            value={effectiveMaxRuns}
            onChange={(event) => setMaxRunsDraft(event.target.value)}
          />
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2">
          <span className="font-medium text-foreground">
            <T>Silent no-update runs</T>
          </span>
          <Switch
            size="sm"
            checked={effectiveSilent}
            disabled={!canUpdateSettings}
            onCheckedChange={(checked) => setSilentDraft(checked)}
          />
        </label>

        <Button
          size="xs"
          disabled={savingGlobal || !canUpdateSettings}
          onClick={() => void handleSaveGlobalSettings()}
        >
          <SaveIcon />
          {savingGlobal ? <T>Saving...</T> : <T>Save environment settings</T>}
        </Button>
      </div>

      <Separator />

      <div className="space-y-2">
        <span className="font-semibold text-foreground">
          <T>Lifecycle</T>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="xs"
            disabled={!canToggleArchive}
            onClick={() => void handleArchiveToggle()}
          >
            {bot.archivedAt === null ? (
              <>
                <ArchiveIcon />
                <T>Archive bot</T>
              </>
            ) : (
              <>
                <RotateCcwIcon />
                <T>Restore bot</T>
              </>
            )}
          </Button>
          <Button
            variant={confirmDelete ? "destructive" : "destructive-outline"}
            size="xs"
            disabled={!canDeleteBot}
            onClick={() => void handleDelete()}
          >
            <Trash2Icon />
            {confirmDelete ? <T>Confirm delete</T> : <T>Delete bot</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
