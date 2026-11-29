import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotMemoryFile, BotWithLiveState, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  FileTextIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { isImeComposingEnter } from "../../lib/modernWeb";
import { cn } from "../../lib/utils";
import { botsEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { detectMemoryWriteConflict, sanitizeBotSlugInput } from "./botUiHelpers";

export function BotMemoryTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
}) {
  const gt = useGT();
  const listQuery = useEnvironmentQuery(
    botsEnvironment.memoryList({ environmentId, input: { botId: bot.id } }),
  );
  const writeMemory = useAtomCommand(botsEnvironment.memoryWrite, { reportFailure: false });
  const deleteMemory = useAtomCommand(botsEnvironment.memoryDelete, { reportFailure: false });
  const canWriteMemory = useAtomValue(botsEnvironment.memoryWrite.permissionAtom(environmentId));
  const canDeleteMemory = useAtomValue(botsEnvironment.memoryDelete.permissionAtom(environmentId));

  const files = listQuery.data?.files ?? [];
  const [selectedPath, setSelectedPath] = useState<string>("IDENTITY.md");
  const activeFile: BotMemoryFile | null =
    files.find((file) => file.relativePath === selectedPath) ?? files[0] ?? null;

  const [draftByPath, setDraftByPath] = useState<Readonly<Record<string, string>>>({});
  const [baseShaByPath, setBaseShaByPath] = useState<Readonly<Record<string, string>>>({});
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newTopicName, setNewTopicName] = useState("");
  const [creatingTopic, setCreatingTopic] = useState(false);

  const activePath = activeFile?.relativePath ?? selectedPath;
  const activeDraft =
    draftByPath[activePath] !== undefined ? draftByPath[activePath] : (activeFile?.content ?? "");
  const activeExpectedSha = baseShaByPath[activePath] ?? activeFile?.sha256 ?? null;
  const isDirty = activeFile !== null && activeDraft !== activeFile.content;
  const canDeleteActive = activeFile !== null && activeFile.kind === "topic";

  const handleSelectFile = (file: BotMemoryFile) => {
    setSelectedPath(file.relativePath);
    setConflictMessage(null);
    setBaseShaByPath((current) => ({ ...current, [file.relativePath]: file.sha256 }));
  };

  const handleEditDraft = (value: string) => {
    if (activeFile && baseShaByPath[activeFile.relativePath] === undefined) {
      setBaseShaByPath((current) => ({
        ...current,
        [activeFile.relativePath]: activeFile.sha256,
      }));
    }
    setDraftByPath((current) => ({ ...current, [activePath]: value }));
  };

  const handleSave = async (forceOverwrite = false) => {
    if (!activePath || saving) return;
    setSaving(true);
    setConflictMessage(null);
    const result = await writeMemory({
      environmentId,
      input: {
        botId: bot.id,
        relativePath: activePath,
        content: activeDraft,
        ...(forceOverwrite
          ? {}
          : activeExpectedSha !== null
            ? { expectedSha256: activeExpectedSha }
            : {}),
      },
    });
    setSaving(false);

    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const conflict = detectMemoryWriteConflict(failure);
      if (conflict.isConflict) {
        setConflictMessage(
          conflict.message ||
            gt("This file changed on disk since you opened it. Reload or overwrite."),
        );
        return;
      }
      toastManager.add({
        type: "error",
        title: gt("Failed to save memory file"),
        description: failure instanceof Error ? failure.message : gt("Write failed."),
      });
      return;
    }

    const saved = result.value.file;
    setBaseShaByPath((current) => ({ ...current, [saved.relativePath]: saved.sha256 }));
    setDraftByPath((current) => {
      const next = { ...current };
      delete next[saved.relativePath];
      return next;
    });
    toastManager.add({
      type: "success",
      title: gt("Saved {path}", { path: saved.relativePath }),
    });
  };

  const handleReloadLatest = () => {
    setConflictMessage(null);
    setDraftByPath((current) => {
      const next = { ...current };
      delete next[activePath];
      return next;
    });
    setBaseShaByPath((current) => {
      const next = { ...current };
      delete next[activePath];
      return next;
    });
    listQuery.refresh();
  };

  const handleCreateTopic = async () => {
    const slug = sanitizeBotSlugInput(newTopicName);
    if (slug.length === 0 || creatingTopic) return;
    const relativePath = `topics/${slug}.md`;
    setCreatingTopic(true);
    const result = await writeMemory({
      environmentId,
      input: {
        botId: bot.id,
        relativePath,
        content: `# ${newTopicName.trim()}\n\n`,
      },
    });
    setCreatingTopic(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to create topic"),
        description: failure instanceof Error ? failure.message : gt("Create failed."),
      });
      return;
    }
    setNewTopicName("");
    setSelectedPath(relativePath);
    setBaseShaByPath((current) => ({
      ...current,
      [relativePath]: result.value.file.sha256,
    }));
  };

  const handleDeleteTopic = async () => {
    if (!canDeleteActive || !activeFile || saving) return;
    setSaving(true);
    const result = await deleteMemory({
      environmentId,
      input: { botId: bot.id, relativePath: activeFile.relativePath },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to delete topic"),
        description: failure instanceof Error ? failure.message : gt("Delete failed."),
      });
      return;
    }
    setSelectedPath("IDENTITY.md");
    toastManager.add({
      type: "success",
      title: gt("Deleted {path}", { path: activeFile.relativePath }),
    });
  };

  const handleNewTopicKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEnter(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void handleCreateTopic();
    }
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">
            <T>Memory Files</T>
          </span>
          {bot.identityDrift ? (
            <Badge size="sm" variant="warning">
              <AlertTriangleIcon />
              <T>Identity drift</T>
            </Badge>
          ) : null}
        </div>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt("Refresh memory files")}
          onClick={() => listQuery.refresh()}
        >
          <RefreshCwIcon />
        </Button>
      </div>

      <div className="flex gap-1.5">
        <div className="min-w-0 flex-1">
          <Input
            size="sm"
            value={newTopicName}
            disabled={!canWriteMemory}
            onChange={(event) => setNewTopicName(event.target.value)}
            onKeyDown={handleNewTopicKeyDown}
            placeholder={gt("New topic name (e.g. deployment-notes)")}
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={
            !canWriteMemory || creatingTopic || sanitizeBotSlugInput(newTopicName).length === 0
          }
          onClick={() => void handleCreateTopic()}
        >
          <PlusIcon />
          <T>Topic</T>
        </Button>
      </div>

      <ul className="max-h-36 space-y-1 overflow-y-auto rounded-lg border p-1.5">
        {files.map((file) => {
          const isSelected = activeFile?.relativePath === file.relativePath;
          return (
            <li
              key={file.relativePath}
              className="list-none [content-visibility:auto] [contain-intrinsic-block-size:auto_32px]"
            >
              <button
                type="button"
                onClick={() => handleSelectFile(file)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs",
                  isSelected
                    ? "bg-primary/10 font-medium text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <FileTextIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-mono">{file.relativePath}</span>
                <span className="shrink-0 text-3xs opacity-70">
                  {Math.max(1, Math.round(file.byteLength / 1024))} KB
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {conflictMessage !== null ? (
        <div
          role="alert"
          className="space-y-2 rounded-lg border border-warning/40 bg-warning-surface p-3 text-xs"
        >
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <AlertTriangleIcon className="size-3.5 text-warning-foreground" />
            <T>Concurrent edit conflict (SHA-256 mismatch)</T>
          </div>
          <p className="text-muted-foreground">{conflictMessage}</p>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="xs" onClick={handleReloadLatest}>
              <RefreshCwIcon />
              <T>Reload latest</T>
            </Button>
            <Button
              variant="warning-outline"
              size="xs"
              disabled={saving || !canWriteMemory}
              onClick={() => void handleSave(true)}
            >
              <SaveIcon />
              <T>Overwrite with my edits</T>
            </Button>
          </div>
        </div>
      ) : null}

      {activeFile !== null ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="truncate font-mono">{activeFile.relativePath}</span>
            <span className="shrink-0 font-mono">sha256:{activeFile.sha256.slice(0, 8)}</span>
          </div>

          <Textarea
            className="min-h-48 flex-1"
            value={activeDraft}
            disabled={!canWriteMemory}
            onChange={(event) => handleEditDraft(event.target.value)}
            placeholder={gt("Write Markdown notes for this bot...")}
          />

          <div className="flex items-center justify-between gap-2">
            <div>
              {canDeleteActive ? (
                <Button
                  variant="destructive-outline"
                  size="xs"
                  disabled={saving || !canDeleteMemory}
                  onClick={() => void handleDeleteTopic()}
                >
                  <Trash2Icon />
                  <T>Delete topic</T>
                </Button>
              ) : null}
            </div>
            <Button
              size="xs"
              disabled={saving || !canWriteMemory || !isDirty}
              onClick={() => void handleSave(false)}
            >
              <SaveIcon />
              {saving ? <T>Saving...</T> : <T>Save file</T>}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Select a memory file to view or edit.</T>
        </p>
      )}
    </div>
  );
}
