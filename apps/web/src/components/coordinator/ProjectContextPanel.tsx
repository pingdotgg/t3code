import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatPinnedProjectMemoriesForPrompt,
  PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_CONTENT_MAX_CHARS,
  PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS,
  PROJECT_MEMORY_TITLE_MAX_CHARS,
  type EnvironmentId,
  type ProjectContextSnapshot,
  type ProjectId,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
  type ProjectMemorySourceKind,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BookTextIcon,
  BrainIcon,
  CheckIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { projectContextEnvironment } from "~/state/projectContext";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const MEMORY_CATEGORY_LABELS: Readonly<Record<ProjectMemoryCategory, string>> = {
  decision: msg("Decision"),
  convention: msg("Convention"),
  context: msg("Context"),
};

const MEMORY_CATEGORY_ORDER: ReadonlyArray<ProjectMemoryCategory> = [
  "decision",
  "convention",
  "context",
];

const MEMORY_SOURCE_LABELS: Readonly<Record<ProjectMemorySourceKind, string>> = {
  user: msg("User"),
  coordinator: msg("Coordinator"),
  subagent: msg("Subagent"),
  mcp: msg("Agent"),
};

function InstructionsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly savedInstructions: string;
  readonly updatedAt: string | null;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.savedInstructions);
  const [saving, setSaving] = useState(false);
  const setInstructionsCommand = useAtomCommand(projectContextEnvironment.setInstructions, {
    reportFailure: false,
  });

  const normalizedDraft = draft.trim();
  const normalizedSaved = props.savedInstructions.trim();
  const isDirty = normalizedDraft !== normalizedSaved;
  const overInjectBudget = normalizedDraft.length > PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS;
  const overStorageLimit = draft.length > PROJECT_INSTRUCTIONS_MAX_CHARS;

  const handleSave = async () => {
    if (!props.canOperate || saving || !isDirty || overStorageLimit) return;
    setSaving(true);
    const result = await setInstructionsCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        instructions: draft,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(result.value.instructions);
      toastManager.add({
        type: "success",
        title: gt`Project instructions saved`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save project instructions`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <section
      data-testid="project-instructions-section"
      className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-card/65 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <BookTextIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-xs font-medium text-foreground">
              <T>Project instructions</T>
            </h3>
            {normalizedSaved.length > 0 ? (
              <Badge size="sm" variant="secondary">
                <T>Auto-injected</T>
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
            <T>
              Automatically injected into this project&apos;s Coordinator and all delegated child
              tasks (including linked environments).
            </T>
          </p>
        </div>
      </div>

      <Textarea
        aria-label={gt`Project instructions`}
        size="sm"
        rows={5}
        disabled={!props.canOperate || saving}
        maxLength={PROJECT_INSTRUCTIONS_MAX_CHARS}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={gt`Architecture rules, preferred tools, review expectations, or repo-specific constraints…`}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn("tabular-nums", overInjectBudget && "text-warning-foreground")}>
            <T>
              <Var>{normalizedDraft.length}</Var> /{" "}
              <Var>{PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS}</Var> prompt chars
            </T>
          </span>
          {props.updatedAt !== null ? (
            <span className="tabular-nums">
              <T>
                Updated{" "}
                <Var>
                  <RelativeTime timestamp={props.updatedAt} />
                </Var>
              </T>
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {isDirty ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => setDraft(props.savedInstructions)}
            >
              <RotateCcwIcon aria-hidden />
              <T>Reset</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            disabled={!props.canOperate || saving || !isDirty || overStorageLimit}
            onClick={() => void handleSave()}
          >
            {saving ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
            <T>Save</T>
          </Button>
        </div>
      </div>

      {overInjectBudget ? (
        <p className="text-2xs text-warning-foreground">
          <T>
            Instructions longer than <Var>{PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS}</Var> characters
            are truncated when injected into prompts.
          </T>
        </p>
      ) : null}
    </section>
  );
}

function MemoryEditorForm(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly initialEntry: ProjectMemoryEntry | null;
  readonly canOperate: boolean;
  readonly onCancel: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [category, setCategory] = useState<ProjectMemoryCategory>(
    props.initialEntry?.category ?? "decision",
  );
  const [title, setTitle] = useState(props.initialEntry?.title ?? "");
  const [content, setContent] = useState(props.initialEntry?.content ?? "");
  const [pinned, setPinned] = useState(props.initialEntry?.pinned ?? false);
  const [saving, setSaving] = useState(false);
  const upsertMemoryCommand = useAtomCommand(projectContextEnvironment.upsertMemory, {
    reportFailure: false,
  });

  const canSubmit =
    props.canOperate && !saving && title.trim().length > 0 && content.trim().length > 0;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    const result = await upsertMemoryCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        ...(props.initialEntry === null ? {} : { memoryId: props.initialEntry.id }),
        category,
        title: title.trim(),
        content: content.trim(),
        pinned,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: props.initialEntry === null ? gt`Memory added` : gt`Memory updated`,
      });
      props.onSaved();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save memory`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/80 p-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-32 shrink-0">
          <Select
            value={category}
            onValueChange={(value) => {
              if (value === "decision" || value === "convention" || value === "context") {
                setCategory(value);
              }
            }}
            disabled={saving}
          >
            <SelectTrigger size="xs">
              <SelectValue>{m(MEMORY_CATEGORY_LABELS[category])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {MEMORY_CATEGORY_ORDER.map((item) => (
                <SelectItem key={item} value={item}>
                  {m(MEMORY_CATEGORY_LABELS[item])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="min-w-0 flex-1">
          <Input
            aria-label={gt`Memory title`}
            size="sm"
            disabled={saving}
            maxLength={PROJECT_MEMORY_TITLE_MAX_CHARS}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt`Short title (e.g. Use SQLite for project context)`}
          />
        </div>
      </div>

      <Textarea
        aria-label={gt`Memory content`}
        size="sm"
        rows={3}
        disabled={saving}
        maxLength={PROJECT_MEMORY_CONTENT_MAX_CHARS}
        value={content}
        onChange={(event) => setContent(event.target.value)}
        placeholder={gt`Record the decision, convention, or background detail…`}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant={pinned ? "secondary" : "outline"}
            disabled={saving}
            aria-pressed={pinned}
            onClick={() => setPinned((current) => !current)}
          >
            <PinIcon aria-hidden />
            {pinned ? <T>Pinned to L0</T> : <T>Pin to L0</T>}
          </Button>
          <span className="tabular-nums">
            <T>
              <Var>{content.trim().length}</Var> / <Var>{PROJECT_MEMORY_CONTENT_MAX_CHARS}</Var>{" "}
              chars
            </T>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" disabled={saving} onClick={props.onCancel}>
            <XIcon aria-hidden />
            <T>Cancel</T>
          </Button>
          <Button size="xs" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {saving ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
            {props.initialEntry === null ? <T>Add memory</T> : <T>Update</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}

function SharedMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [filterCategory, setFilterCategory] = useState<ProjectMemoryCategory | "all">("all");
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);

  const setMemoryStatusCommand = useAtomCommand(projectContextEnvironment.setMemoryStatus, {
    reportFailure: false,
  });
  const setMemoryPinnedCommand = useAtomCommand(projectContextEnvironment.setMemoryPinned, {
    reportFailure: false,
  });

  const activeMemories = props.memories.filter((entry) => entry.status === "active");
  const archivedCount = props.memories.length - activeMemories.length;
  const pinnedBudget = formatPinnedProjectMemoriesForPrompt(props.memories);

  const visibleMemories = props.memories.filter(
    (entry) =>
      (showArchived || entry.status === "active") &&
      (filterCategory === "all" || entry.category === filterCategory),
  );

  const handleTogglePinned = async (entry: ProjectMemoryEntry) => {
    if (!props.canOperate || pinningId !== null || entry.status !== "active") return;
    const nextPinned = !entry.pinned;
    setPinningId(entry.id);
    const result = await setMemoryPinnedCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        memoryId: entry.id,
        pinned: nextPinned,
      },
    });
    setPinningId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: nextPinned ? gt`Pinned to L0 context` : gt`Unpinned to L1 index`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update L0 pin state`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const handleToggleStatus = async (entry: ProjectMemoryEntry) => {
    if (!props.canOperate || togglingId !== null) return;
    const nextStatus = entry.status === "active" ? "archived" : "active";
    setTogglingId(entry.id);
    const result = await setMemoryStatusCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        memoryId: entry.id,
        status: nextStatus,
      },
    });
    setTogglingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: nextStatus === "archived" ? gt`Memory archived` : gt`Memory restored`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update memory status`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <section
      data-testid="project-memory-section"
      className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-card/65 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <BrainIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-xs font-medium text-foreground">
              <T>Shared memory</T>
            </h3>
            <Badge size="sm" variant="secondary">
              {activeMemories.length}
            </Badge>
            {pinnedBudget.totalPinnedCount > 0 ? (
              <Badge size="sm" variant="info">
                <T>
                  L0: <Var>{pinnedBudget.totalPinnedCount}</Var>
                </T>
              </Badge>
            ) : null}
            {pinnedBudget.omittedCount > 0 ? (
              <Badge size="sm" variant="warning">
                <T>
                  +<Var>{pinnedBudget.omittedCount}</Var> over L0 budget
                </T>
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
            <T>
              Pinned entries stay in L0 and re-anchor on long sessions. Other entries load as a
              compact L1 index and expand on demand.
            </T>
          </p>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!props.canOperate || adding}
          onClick={() => {
            setEditingId(null);
            setAdding(true);
          }}
        >
          <PlusIcon aria-hidden />
          <T>Add</T>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setFilterCategory("all")}
            className={cn(
              "inline-flex h-5.5 cursor-pointer items-center rounded-full px-2 text-2xs font-medium transition-colors",
              filterCategory === "all"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>All</T>
          </button>
          {MEMORY_CATEGORY_ORDER.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setFilterCategory(cat)}
              className={cn(
                "inline-flex h-5.5 cursor-pointer items-center rounded-full px-2 text-2xs font-medium transition-colors",
                filterCategory === cat
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {m(MEMORY_CATEGORY_LABELS[cat])}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 text-2xs text-muted-foreground">
          <span className="tabular-nums">
            <T>
              L0 <Var>{pinnedBudget.charCount}</Var> /{" "}
              <Var>{PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS}</Var> chars
            </T>
          </span>
          {archivedCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowArchived((current) => !current)}
              className="cursor-pointer text-2xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {showArchived ? (
                <T>Hide archived</T>
              ) : (
                <T>
                  Archived (<Var>{archivedCount}</Var>)
                </T>
              )}
            </button>
          ) : null}
        </div>
      </div>

      {adding ? (
        <MemoryEditorForm
          key="new-memory"
          environmentId={props.environmentId}
          projectId={props.projectId}
          initialEntry={null}
          canOperate={props.canOperate}
          onCancel={() => setAdding(false)}
          onSaved={() => setAdding(false)}
        />
      ) : null}

      {visibleMemories.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/60 px-3 py-5 text-center text-2xs text-muted-foreground">
          <T>
            No shared memories yet. Add one here or let agents append entries via{" "}
            <code className="font-mono text-foreground">t3_project_memory_upsert</code>.
          </T>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleMemories.map((entry) =>
            editingId === entry.id ? (
              <MemoryEditorForm
                key={`edit:${entry.id}:${entry.revision}`}
                environmentId={props.environmentId}
                projectId={props.projectId}
                initialEntry={entry}
                canOperate={props.canOperate}
                onCancel={() => setEditingId(null)}
                onSaved={() => setEditingId(null)}
              />
            ) : (
              <article
                key={entry.id}
                className={cn(
                  "flex flex-col gap-1.5 rounded-lg border border-border/55 bg-background/65 p-2.5",
                  entry.status === "archived" && "opacity-65",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Badge
                      size="sm"
                      variant={
                        entry.category === "decision"
                          ? "info"
                          : entry.category === "convention"
                            ? "secondary"
                            : "outline"
                      }
                    >
                      {m(MEMORY_CATEGORY_LABELS[entry.category])}
                    </Badge>
                    {entry.pinned && entry.status === "active" ? (
                      <Badge size="sm" variant="info">
                        <T>L0 Pinned</T>
                      </Badge>
                    ) : null}
                    <span className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">
                      {entry.title}
                    </span>
                    {entry.status === "archived" ? (
                      <Badge size="sm" variant="outline">
                        <T>Archived</T>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {entry.status === "active" ? (
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-micro"
                            variant={entry.pinned ? "secondary" : "ghost-muted"}
                            aria-label={
                              entry.pinned
                                ? gt`Unpin memory from L0 context`
                                : gt`Pin memory to L0 context`
                            }
                            aria-pressed={entry.pinned}
                            disabled={!props.canOperate || pinningId !== null}
                            onClick={() => void handleTogglePinned(entry)}
                          >
                            {pinningId === entry.id ? (
                              <Spinner size="xs" />
                            ) : entry.pinned ? (
                              <PinOffIcon aria-hidden />
                            ) : (
                              <PinIcon aria-hidden />
                            )}
                          </Button>
                        }
                        label={
                          entry.pinned ? gt`Unpin from L0 (move to L1)` : gt`Pin to L0 (always-on)`
                        }
                        side="bottom"
                      />
                    ) : null}
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={gt`Edit memory`}
                          disabled={!props.canOperate}
                          onClick={() => {
                            setAdding(false);
                            setEditingId(entry.id);
                          }}
                        >
                          <PencilIcon aria-hidden />
                        </Button>
                      }
                      label={gt`Edit`}
                      side="bottom"
                    />
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={
                            entry.status === "active" ? gt`Archive memory` : gt`Restore memory`
                          }
                          disabled={!props.canOperate || togglingId !== null}
                          onClick={() => void handleToggleStatus(entry)}
                        >
                          {togglingId === entry.id ? (
                            <Spinner size="xs" />
                          ) : entry.status === "active" ? (
                            <ArchiveIcon aria-hidden />
                          ) : (
                            <ArchiveRestoreIcon aria-hidden />
                          )}
                        </Button>
                      }
                      label={entry.status === "active" ? gt`Archive` : gt`Restore`}
                      side="bottom"
                    />
                  </div>
                </div>

                <p className="whitespace-pre-wrap text-2xs leading-relaxed text-muted-foreground">
                  {entry.content}
                </p>

                <div className="flex flex-wrap items-center gap-2 text-3xs text-muted-foreground">
                  <span>
                    {m(MEMORY_SOURCE_LABELS[entry.updatedBy.kind])}
                    {entry.updatedBy.label ? ` · ${entry.updatedBy.label}` : ""}
                  </span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">
                    <T>
                      v<Var>{entry.revision}</Var>
                    </T>
                  </span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">
                    <RelativeTime timestamp={entry.updatedAt} />
                  </span>
                </div>
              </article>
            ),
          )}
        </div>
      )}
    </section>
  );
}

export interface ProjectContextPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly snapshot: ProjectContextSnapshot | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly canOperate: boolean;
  readonly onRefresh: () => void;
}

export function ProjectContextPanel(props: ProjectContextPanelProps) {
  const gt = useGT();

  if (props.environmentId === null || props.projectId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        <T>Select an active project environment to manage project context.</T>
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="flex flex-col gap-3 p-3">
        {props.error !== null ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-2xs text-destructive-foreground">
            <span className="min-w-0 flex-1">{props.error}</span>
            <Button size="micro" variant="outline" onClick={props.onRefresh}>
              <RefreshCwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}

        {props.snapshot === null && props.isPending ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Spinner size="xs" />
            <span>{gt`Loading project context…`}</span>
          </div>
        ) : (
          <>
            <InstructionsEditor
              key={`${props.environmentId}:${props.projectId}:${props.snapshot?.instructionsUpdatedAt ?? "empty"}`}
              environmentId={props.environmentId}
              projectId={props.projectId}
              savedInstructions={props.snapshot?.instructions ?? ""}
              updatedAt={props.snapshot?.instructionsUpdatedAt ?? null}
              canOperate={props.canOperate}
            />
            <SharedMemorySection
              environmentId={props.environmentId}
              projectId={props.projectId}
              memories={props.snapshot?.memories ?? []}
              canOperate={props.canOperate}
            />
          </>
        )}
      </div>
    </ScrollArea>
  );
}
