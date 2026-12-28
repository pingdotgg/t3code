import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotBrainFileEntry, BotBrainFileTier } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, Var, msg, useGT, useMessages, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  BrainIcon,
  FileTextIcon,
  LayersIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
} from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const TIER_ORDER: ReadonlyArray<BotBrainFileTier> = ["core", "notes", "journal", "scratch"];

const TIER_LABELS: Record<BotBrainFileTier, string | Msg> = {
  core: msg({ context: "bot brain file tier" })`Core`,
  notes: msg({ context: "bot brain file tier" })`Notes`,
  journal: msg({ context: "bot brain file tier" })`Journal`,
  scratch: msg({ context: "bot brain file tier" })`Scratch`,
};

const NOTE_PATH_INVALID_SEGMENT = /(?:^|\/)\.\.(?:\/|$)|\\/;
const ISO_DATE_STEM = /^\d{4}-\d{2}-\d{2}$/;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function normalizeNewNotePath(raw: string): string | null {
  let cleaned = raw.trim().replace(/^\.?\//, "");
  if (cleaned === "" || NOTE_PATH_INVALID_SEGMENT.test(cleaned)) return null;
  if (!cleaned.includes("/")) {
    cleaned = `notes/${cleaned}`;
  }
  if (!cleaned.endsWith(".md")) {
    cleaned = `${cleaned}.md`;
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function titleFromNotePath(path: string, fallbackTitle: string): string {
  const base = path.split("/").at(-1) ?? path;
  const stem = base.replace(/\.md$/i, "").trim();
  if (ISO_DATE_STEM.test(stem)) return stem;
  const words = stem.replace(/[-_]+/g, " ").trim();
  if (words === "") return fallbackTitle;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function displayFileLabel(entry: BotBrainFileEntry): string {
  if (entry.tier === "notes" && entry.path.startsWith("notes/")) {
    return entry.path.slice("notes/".length);
  }
  if (entry.tier === "journal" && entry.path.startsWith("journal/")) {
    return entry.path.slice("journal/".length);
  }
  if (entry.tier === "scratch" && entry.path.startsWith("scratch/")) {
    return entry.path.slice("scratch/".length);
  }
  return entry.path;
}

/** Auditable & editable view of a bot's dedicated brain workspace (MEMORY.md, BRAIN.md, notes, journal, scratch). */
export function BotBrainPanel({
  environmentId,
  bot,
  onUseBrainFolder,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onUseBrainFolder?: () => void;
}) {
  if (bot.brainPath === undefined) {
    return (
      <div className="rounded-lg border border-border/70">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BrainIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Attached to a project</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                This bot is attached to a project instead of a dedicated brain folder. Move it to a
                brain folder to inspect and edit <code>AGENTS.md</code>, <code>MEMORY.md</code>,
                notes, and journal files here.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          {onUseBrainFolder ? (
            <EmptyContent>
              <Button size="sm" variant="outline" onClick={onUseBrainFolder}>
                <BrainIcon className="size-3.5" />
                <T>Move to brain folder</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      </div>
    );
  }

  return (
    <BotBrainPanelBody
      key={`${environmentId}:${bot.id}`}
      environmentId={environmentId}
      bot={bot}
      brainPath={bot.brainPath}
    />
  );
}

function BotBrainPanelBody({
  environmentId,
  bot,
  brainPath,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly brainPath: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useAtomValue(botsEnvironment.writeBrainFile.permissionAtom(environmentId));
  const writeBrainFile = useAtomCommand(botsEnvironment.writeBrainFile, {
    label: "write bot brain file",
    reportFailure: false,
  });
  const brainFilesQuery = useEnvironmentQuery(
    botsEnvironment.brainFiles({ environmentId, input: { botId: bot.id } }),
    messages,
  );

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [creatingNote, setCreatingNote] = useState(false);
  const [newNoteInput, setNewNoteInput] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [liveEditorBytes, setLiveEditorBytes] = useState<{
    readonly path: string;
    readonly bytes: number;
  } | null>(null);

  const files = brainFilesQuery.data?.files ?? [];
  const resolvedBrainPath = brainFilesQuery.data?.brainPath ?? brainPath;
  const coreMemoryMaxBytes = brainFilesQuery.data?.coreMemoryMaxBytes ?? 0;

  const defaultPath =
    files.find((entry) => entry.path === "AGENTS.md")?.path ??
    files.find((entry) => entry.path === "MEMORY.md")?.path ??
    files.find((entry) => entry.alwaysInContext)?.path ??
    files[0]?.path ??
    null;
  const activePath = selectedPath ?? defaultPath;
  const activeEntry = files.find((entry) => entry.path === activePath) ?? null;

  const alwaysInContextEntries = files.filter((entry) => entry.alwaysInContext);
  const coreContextBytes = alwaysInContextEntries.reduce((sum, entry) => {
    if (liveEditorBytes !== null && liveEditorBytes.path === entry.path) {
      return sum + liveEditorBytes.bytes;
    }
    return sum + entry.sizeBytes;
  }, 0);
  const totalCoreBudgetBytes = coreMemoryMaxBytes * Math.max(1, alwaysInContextEntries.length);
  const overBudget =
    coreMemoryMaxBytes > 0 &&
    (coreContextBytes > totalCoreBudgetBytes ||
      alwaysInContextEntries.some((entry) => {
        const bytes =
          liveEditorBytes !== null && liveEditorBytes.path === entry.path
            ? liveEditorBytes.bytes
            : entry.sizeBytes;
        return bytes > coreMemoryMaxBytes;
      }));

  const groupedTiers = TIER_ORDER.map((tier) => ({
    tier,
    entries: files.filter((entry) => entry.tier === tier),
  })).filter((group) => group.entries.length > 0);

  const selectFile = (path: string) => {
    setSelectedPath(path);
    setLiveEditorBytes(null);
  };

  const submitNewNote = async () => {
    if (!canWrite || creating) return;
    const normalized = normalizeNewNotePath(newNoteInput);
    if (normalized === null) {
      setCreateError(gt`Enter a valid note name like notes/meeting-notes.md.`);
      return;
    }
    setCreateError(null);
    setCreating(true);
    const title = titleFromNotePath(normalized, gt`Note`);
    const result = await writeBrainFile({
      environmentId,
      input: { botId: bot.id, path: normalized, content: `# ${title}\n\n` },
    });
    setCreating(false);
    if (result._tag !== "Success") {
      setCreateError(botFailure(squashAtomCommandFailure(result)) ?? gt`Could not create note.`);
      return;
    }
    setNewNoteInput("");
    setCreatingNote(false);
    selectFile(normalized);
    toastManager.add({
      type: "success",
      title: gt`Created ${{ path: normalized }}`,
    });
  };

  const handleNewNoteKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submitNewNote();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setCreatingNote(false);
      setCreateError(null);
      setNewNoteInput("");
    }
  };

  return (
    <div className="@container space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <BrainIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <SharedTooltipTrigger
            label={resolvedBrainPath}
            render={<code className="truncate font-mono text-xs text-muted-foreground" />}
          >
            {resolvedBrainPath}
          </SharedTooltipTrigger>
        </div>
        {coreMemoryMaxBytes > 0 ? (
          <div
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
              overBudget ? "bg-warning/15 text-warning" : "bg-muted text-muted-foreground",
            )}
          >
            {overBudget ? (
              <AlertTriangleIcon aria-hidden className="size-3 shrink-0" />
            ) : (
              <LayersIcon aria-hidden className="size-3 shrink-0 text-info" />
            )}
            <span>
              <T>
                Core context budget: <Var>{formatBytes(coreContextBytes)}</Var> /{" "}
                <Var>{formatBytes(totalCoreBudgetBytes)}</Var> always in context
              </T>
            </span>
          </div>
        ) : null}
      </div>

      {brainFilesQuery.data === null && brainFilesQuery.isPending ? (
        <div className="grid gap-4 @[36rem]:grid-cols-[14rem_minmax(0,1fr)]">
          <div className="space-y-2 rounded-lg border border-border/70 p-3">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
          <div className="space-y-3 rounded-lg border border-border/70 p-3">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-56 w-full" />
          </div>
        </div>
      ) : brainFilesQuery.data === null ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 px-3 py-3">
          <p role="alert" className="text-sm text-destructive">
            {brainFilesQuery.error ?? gt`Could not load brain files.`}
          </p>
          <Button size="xs" variant="outline" onClick={brainFilesQuery.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 @[36rem]:grid-cols-[14.5rem_minmax(0,1fr)]">
          <aside className="flex flex-col gap-3 rounded-lg border border-border/70 p-2.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Brain files</T>
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canWrite}
                onClick={() => {
                  setCreatingNote((open) => !open);
                  setCreateError(null);
                }}
              >
                <PlusIcon className="size-3.5" />
                <T>New note</T>
              </Button>
            </div>

            {creatingNote ? (
              <div className="space-y-2 rounded-md border border-border/70 bg-muted/25 p-2">
                <Input
                  size="sm"
                  aria-label={gt`New note filename`}
                  placeholder="notes/meeting-notes.md"
                  disabled={creating || !canWrite}
                  value={newNoteInput}
                  onChange={(event) => {
                    setNewNoteInput(event.currentTarget.value);
                    setCreateError(null);
                  }}
                  onKeyDown={handleNewNoteKeyDown}
                />
                {createError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {createError}
                  </p>
                ) : null}
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={creating}
                    onClick={() => {
                      setCreatingNote(false);
                      setCreateError(null);
                      setNewNoteInput("");
                    }}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    size="xs"
                    disabled={creating || !canWrite || newNoteInput.trim() === ""}
                    onClick={() => void submitNewNote()}
                  >
                    {creating ? <T>Creating…</T> : <T>Create</T>}
                  </Button>
                </div>
              </div>
            ) : null}

            {groupedTiers.length === 0 ? (
              <p className="px-1 py-4 text-xs text-muted-foreground">
                <T>No files in this brain folder yet.</T>
              </p>
            ) : (
              <nav aria-label={gt`Brain files`} className="space-y-3">
                {groupedTiers.map(({ tier, entries }) => (
                  <div key={tier} className="space-y-1">
                    <p className="px-1.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                      {messages(TIER_LABELS[tier])}
                    </p>
                    <ul className="space-y-0.5">
                      {entries.map((entry) => {
                        const isSelected = entry.path === activePath;
                        return (
                          <li key={entry.path}>
                            <button
                              type="button"
                              aria-current={isSelected ? "page" : undefined}
                              onClick={() => selectFile(entry.path)}
                              className={cn(
                                "flex w-full cursor-pointer flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors",
                                isSelected
                                  ? "bg-accent text-accent-foreground"
                                  : "text-foreground hover:bg-muted/60",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <FileTextIcon
                                  aria-hidden
                                  className="size-3.5 shrink-0 text-muted-foreground"
                                />
                                <span className="truncate font-mono text-xs">
                                  {displayFileLabel(entry)}
                                </span>
                              </span>
                              {entry.alwaysInContext ? (
                                <span className="ps-5">
                                  <Badge variant="info" size="sm">
                                    <T>Always in context</T>
                                  </Badge>
                                </span>
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </nav>
            )}
          </aside>

          <div className="min-w-0 rounded-lg border border-border/70 p-3">
            {activePath === null ? (
              <div className="flex h-full min-h-48 items-center justify-center text-xs text-muted-foreground">
                <T>Select a file to view or edit it.</T>
              </div>
            ) : (
              <BotBrainFileEditor
                key={activePath}
                environmentId={environmentId}
                bot={bot}
                path={activePath}
                entry={activeEntry}
                coreMemoryMaxBytes={coreMemoryMaxBytes}
                canWrite={canWrite}
                onLiveBytesChange={(bytes) => setLiveEditorBytes({ path: activePath, bytes })}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function BotBrainFileEditor({
  environmentId,
  bot,
  path,
  entry,
  coreMemoryMaxBytes,
  canWrite,
  onLiveBytesChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly path: string;
  readonly entry: BotBrainFileEntry | null;
  readonly coreMemoryMaxBytes: number;
  readonly canWrite: boolean;
  readonly onLiveBytesChange: (bytes: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const fileQuery = useEnvironmentQuery(
    botsEnvironment.brainFile({ environmentId, input: { botId: bot.id, path } }),
    messages,
  );
  const writeBrainFile = useAtomCommand(botsEnvironment.writeBrainFile, {
    label: "save bot brain file",
    reportFailure: false,
  });

  const [draft, setDraft] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState<{
    readonly baseServerContent: string;
    readonly content: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  if (fileQuery.data === null && fileQuery.isPending) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }

  if (fileQuery.data === null) {
    return (
      <div className="flex items-center justify-between gap-3 py-4">
        <p role="alert" className="text-sm text-destructive">
          {fileQuery.error ?? gt`Could not read this file.`}
        </p>
        <Button size="xs" variant="outline" onClick={fileQuery.refresh}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  const serverContent = fileQuery.data.content;
  const baselineContent =
    lastSaved !== null && lastSaved.baseServerContent === serverContent
      ? lastSaved.content
      : serverContent;
  const value = draft ?? baselineContent;
  const isDirty = draft !== null && draft !== baselineContent;
  const tier = fileQuery.data.tier ?? entry?.tier ?? "notes";
  const alwaysInContext = fileQuery.data.alwaysInContext ?? entry?.alwaysInContext ?? false;
  const sizeBytes = isDirty ? utf8ByteLength(value) : fileQuery.data.sizeBytes;
  const overBudget = alwaysInContext && coreMemoryMaxBytes > 0 && sizeBytes > coreMemoryMaxBytes;

  const handleChange = (nextValue: string) => {
    setDraft(nextValue);
    setSavedNotice(false);
    setSaveError(null);
    if (alwaysInContext) {
      onLiveBytesChange(utf8ByteLength(nextValue));
    }
  };

  const revert = () => {
    setDraft(null);
    setSaveError(null);
    setSavedNotice(false);
    if (alwaysInContext) {
      onLiveBytesChange(utf8ByteLength(baselineContent));
    }
  };

  const save = async () => {
    if (!canWrite || !isDirty || saving) return;
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);
    const result = await writeBrainFile({
      environmentId,
      input: { botId: bot.id, path, content: value },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setSaveError(botFailure(squashAtomCommandFailure(result)) ?? gt`Could not save file.`);
      return;
    }
    setLastSaved({ baseServerContent: serverContent, content: value });
    setDraft(null);
    setSavedNotice(true);
    if (alwaysInContext) {
      onLiveBytesChange(result.value.sizeBytes);
    }
    toastManager.add({
      type: "success",
      title: gt`Saved ${{ path }}`,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <code className="truncate font-mono text-sm font-medium text-foreground">{path}</code>
          <Badge variant="outline" size="sm">
            {messages(TIER_LABELS[tier])}
          </Badge>
          {alwaysInContext ? (
            <Badge variant="info" size="sm">
              <T>Always in context</T>
            </Badge>
          ) : null}
        </div>
        <span
          className={cn(
            "shrink-0 font-mono text-xs",
            overBudget ? "font-medium text-warning" : "text-muted-foreground",
          )}
        >
          {formatBytes(sizeBytes)}
        </span>
      </div>

      {overBudget ? (
        <p className="flex items-center gap-1.5 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
          <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
          <span>
            <T>
              Exceeds the <Var>{formatBytes(coreMemoryMaxBytes)}</Var> core context budget. Move
              longer details into <code>notes/</code> so every turn stays focused.
            </T>
          </span>
        </p>
      ) : null}

      <div className="rounded-lg border border-input bg-background font-mono text-xs leading-relaxed text-foreground transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/24 dark:bg-input/32">
        <Textarea
          unstyled
          rows={14}
          aria-label={gt`Contents of ${{ path }}`}
          disabled={!canWrite || saving}
          value={value}
          onChange={(event) => handleChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>

      {saveError ? (
        <p role="alert" className="text-xs text-destructive">
          {saveError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs">
          {!canWrite ? (
            <span className="text-muted-foreground">
              <T>Read-only on this environment</T>
            </span>
          ) : isDirty ? (
            <span className="text-warning">
              <T>Unsaved changes</T>
            </span>
          ) : savedNotice ? (
            <span className="text-muted-foreground">
              <T>Saved</T>
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" disabled={!isDirty || saving} onClick={revert}>
            <RotateCcwIcon className="size-3.5" />
            <T>Revert</T>
          </Button>
          <Button size="xs" disabled={!canWrite || !isDirty || saving} onClick={() => void save()}>
            <SaveIcon className="size-3.5" />
            {saving ? <T>Saving…</T> : <T>Save</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
