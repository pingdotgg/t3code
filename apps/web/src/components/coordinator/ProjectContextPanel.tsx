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
  type ProjectMemoryAuditReport,
  type ProjectMemoryAuditSuggestion,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
  type ProjectMemorySourceKind,
} from "@t3tools/contracts";
import { msg, Plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BookTextIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  LayersIcon,
  ListChecksIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { projectContextEnvironment } from "~/state/projectContext";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  buildAuditApplyActions,
  computeMemoryAuditReminder,
  computeMemoryUsageState,
  defaultSelectedAuditSuggestionIds,
} from "./projectContextMemory.logic";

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

  const isArchivedEntry = props.initialEntry?.status === "archived";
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
        pinned: isArchivedEntry ? false : pinned,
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
          {!isArchivedEntry ? (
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
          ) : null}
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

function MemoryAuditSuggestionCard(props: {
  readonly suggestion: ProjectMemoryAuditSuggestion;
  readonly memoryById: ReadonlyMap<string, ProjectMemoryEntry>;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: (checked: boolean) => void;
}) {
  const m = useMessages();
  const { suggestion, memoryById } = props;

  if (suggestion.kind === "merge") {
    const sources = suggestion.sourceMemoryIds
      .map((id) => memoryById.get(id))
      .filter((entry): entry is ProjectMemoryEntry => entry !== undefined);
    return (
      <label
        data-testid={`memory-audit-suggestion-${suggestion.id}`}
        className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/60 bg-background/80 p-2.5 transition-colors hover:border-border"
      >
        <span className="mt-0.5 shrink-0">
          <Checkbox
            checked={props.checked}
            disabled={props.disabled}
            onCheckedChange={(next) => props.onToggle(next === true)}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant="info">
              <LayersIcon aria-hidden />
              <T>
                Merge <Var>{suggestion.sourceMemoryIds.length}</Var> → 1
              </T>
            </Badge>
            <Badge size="sm" variant="outline">
              {m(MEMORY_CATEGORY_LABELS[suggestion.mergedCategory])}
            </Badge>
            {suggestion.mergedPinned ? (
              <Badge size="sm" variant="info">
                <T>L0 Pinned</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-2xs leading-relaxed text-muted-foreground">{suggestion.reason}</p>
          <div className="flex flex-col gap-1 rounded-md border border-border/50 bg-muted/35 p-2 text-2xs">
            <span className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
              <T>Before (sources to archive)</T>
            </span>
            <ul className="flex flex-col gap-1">
              {sources.map((source) => (
                <li key={source.id} className="min-w-0">
                  <span className="font-medium text-foreground">{source.title}</span>
                  <span className="text-muted-foreground">: {source.content}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-col gap-1 rounded-md border border-info/30 bg-info/6 p-2 text-2xs">
            <span className="text-3xs font-medium uppercase tracking-wide text-info-foreground">
              <T>After (consolidated memory)</T>
            </span>
            <p className="font-medium text-foreground">{suggestion.mergedTitle}</p>
            <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">
              {suggestion.mergedContent}
            </p>
          </div>
        </div>
      </label>
    );
  }

  const target = memoryById.get(suggestion.memoryId);
  const isDelete = suggestion.kind === "delete";
  return (
    <label
      data-testid={`memory-audit-suggestion-${suggestion.id}`}
      className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/60 bg-background/80 p-2.5 transition-colors hover:border-border"
    >
      <span className="mt-0.5 shrink-0">
        <Checkbox
          checked={props.checked}
          disabled={props.disabled}
          onCheckedChange={(next) => props.onToggle(next === true)}
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge size="sm" variant={isDelete ? "error" : "secondary"}>
            {isDelete ? <T>Delete permanently</T> : <T>Archive</T>}
          </Badge>
          {target?.pinned ? (
            <Badge size="sm" variant="info">
              <T>L0 Pinned</T>
            </Badge>
          ) : null}
          <span className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">
            {target?.title ?? suggestion.memoryId}
          </span>
        </div>
        <p className="text-2xs leading-relaxed text-muted-foreground">{suggestion.reason}</p>
        {target !== undefined ? (
          <p className="line-clamp-2 text-3xs leading-relaxed text-muted-foreground/85">
            {target.content}
          </p>
        ) : null}
      </div>
    </label>
  );
}

function MemoryAuditReviewPanel(props: {
  readonly report: ProjectMemoryAuditReport;
  readonly memoryById: ReadonlyMap<string, ProjectMemoryEntry>;
  readonly selectedIds: ReadonlySet<string>;
  readonly applying: boolean;
  readonly canOperate: boolean;
  readonly onToggleId: (id: string, checked: boolean) => void;
  readonly onSelectAll: () => void;
  readonly onClearAll: () => void;
  readonly onApply: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { report, selectedIds } = props;
  const totalCount = report.suggestions.length;
  const selectedCount = report.suggestions.filter((item) => selectedIds.has(item.id)).length;

  return (
    <div
      data-testid="memory-audit-panel"
      className="flex flex-col gap-2.5 rounded-lg border border-info/35 bg-info/5 p-2.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <ListChecksIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
            <h4 className="text-xs font-medium text-foreground">
              <T>Memory audit</T>
            </h4>
            {report.mode === "llm" ? (
              <Badge size="sm" variant="info">
                {report.modelLabel !== null ? (
                  <T>
                    AI · <Var>{report.modelLabel}</Var>
                  </T>
                ) : (
                  <T>AI</T>
                )}
              </Badge>
            ) : (
              <Badge size="sm" variant="warning">
                <T>Rule-based</T>
              </Badge>
            )}
          </div>
          {report.fallbackReason === "no_model_available" ? (
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
              <T>
                No lightweight model is available right now. Suggestions were generated with local
                cold-memory and duplicate rules.
              </T>
            </p>
          ) : report.fallbackReason === "model_failed" ? (
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
              <T>
                Model audit failed; fell back to local cold-memory and duplicate rules. Review items
                below before applying.
              </T>
            </p>
          ) : (
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
              <T>
                Nothing changes until you confirm. Review and check the suggestions you want to
                apply.
              </T>
            </p>
          )}
        </div>
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={gt`Close memory audit`}
          disabled={props.applying}
          onClick={props.onClose}
        >
          <XIcon aria-hidden />
        </Button>
      </div>

      {totalCount === 0 ? (
        <div className="rounded-md border border-dashed border-border/60 bg-background/60 px-3 py-3 text-center text-2xs text-muted-foreground">
          <T>All active memories look healthy. No cleanup suggestions right now.</T>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="tabular-nums">
              <T>
                Selected <Var>{selectedCount}</Var> of <Var>{totalCount}</Var>
              </T>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="micro"
                variant="ghost"
                disabled={props.applying || selectedCount === totalCount}
                onClick={props.onSelectAll}
              >
                <T>Select all</T>
              </Button>
              <Button
                size="micro"
                variant="ghost"
                disabled={props.applying || selectedCount === 0}
                onClick={props.onClearAll}
              >
                <T>Clear</T>
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {report.suggestions.map((suggestion) => (
              <MemoryAuditSuggestionCard
                key={suggestion.id}
                suggestion={suggestion}
                memoryById={props.memoryById}
                checked={selectedIds.has(suggestion.id)}
                disabled={props.applying || !props.canOperate}
                onToggle={(checked) => props.onToggleId(suggestion.id, checked)}
              />
            ))}
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        <Button size="xs" variant="ghost" disabled={props.applying} onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={!props.canOperate || props.applying} onClick={props.onApply}>
          {props.applying ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
          {selectedCount > 0 ? (
            <T>
              Apply selected (<Var>{selectedCount}</Var>)
            </T>
          ) : (
            <T>Mark audit complete</T>
          )}
        </Button>
      </div>
    </div>
  );
}

function SharedMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly lastMemoryAuditAt: string | null;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [nowMs] = useState(() => Date.now());
  const [filterCategory, setFilterCategory] = useState<ProjectMemoryCategory | "all">("all");
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProjectMemoryEntry | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [reminderDismissed, setReminderDismissed] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [auditReport, setAuditReport] = useState<ProjectMemoryAuditReport | null>(null);
  const [selectedSuggestionIds, setSelectedSuggestionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [applyingAudit, setApplyingAudit] = useState(false);

  const setMemoryStatusCommand = useAtomCommand(projectContextEnvironment.setMemoryStatus, {
    reportFailure: false,
  });
  const setMemoryPinnedCommand = useAtomCommand(projectContextEnvironment.setMemoryPinned, {
    reportFailure: false,
  });
  const removeMemoryCommand = useAtomCommand(projectContextEnvironment.removeMemory, {
    reportFailure: false,
  });
  const runMemoryAuditCommand = useAtomCommand(projectContextEnvironment.runMemoryAudit, {
    reportFailure: false,
  });
  const applyMemoryAuditCommand = useAtomCommand(projectContextEnvironment.applyMemoryAudit, {
    reportFailure: false,
  });

  const activeMemories = props.memories.filter((entry) => entry.status === "active");
  const archivedMemories = props.memories.filter((entry) => entry.status === "archived");
  const memoryById = new Map(props.memories.map((entry) => [entry.id, entry] as const));
  const pinnedBudget = formatPinnedProjectMemoriesForPrompt(activeMemories);

  const visibleActiveMemories = activeMemories.filter(
    (entry) => filterCategory === "all" || entry.category === filterCategory,
  );
  const visibleArchivedMemories = archivedMemories.filter(
    (entry) => filterCategory === "all" || entry.category === filterCategory,
  );

  const auditReminder = computeMemoryAuditReminder({
    activeMemories,
    lastMemoryAuditAt: props.lastMemoryAuditAt,
    nowMs,
  });
  const showAuditReminder =
    props.canOperate && !reminderDismissed && auditReport === null && auditReminder.shouldRemind;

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

  const handleConfirmDelete = async () => {
    if (!props.canOperate || pendingDelete === null || deletingId !== null) return;
    const target = pendingDelete;
    setDeletingId(target.id);
    const result = await removeMemoryCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        memoryId: target.id,
      },
    });
    setDeletingId(null);
    if (result._tag === "Success") {
      setPendingDelete(null);
      toastManager.add({
        type: "success",
        title: gt`Memory permanently deleted`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete memory`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const handleRunAudit = async () => {
    if (!props.canOperate || auditing || activeMemories.length === 0) return;
    setAuditing(true);
    const result = await runMemoryAuditCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
      },
    });
    setAuditing(false);
    if (result._tag === "Success") {
      setAuditReport(result.value);
      setSelectedSuggestionIds(defaultSelectedAuditSuggestionIds(result.value.suggestions));
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not run memory audit`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const handleApplyAudit = async () => {
    if (!props.canOperate || applyingAudit || auditReport === null) return;
    const actions = buildAuditApplyActions(auditReport.suggestions, selectedSuggestionIds);
    setApplyingAudit(true);
    const result = await applyMemoryAuditCommand({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        actions,
      },
    });
    setApplyingAudit(false);
    if (result._tag === "Success") {
      const { archivedCount, mergedCount, deletedCount } = result.value;
      const totalChanges = archivedCount + mergedCount + deletedCount;
      setAuditReport(null);
      setSelectedSuggestionIds(new Set());
      setReminderDismissed(true);
      toastManager.add({
        type: "success",
        title: totalChanges > 0 ? gt`Memory audit applied` : gt`Memory audit marked complete`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not apply memory audit`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const renderActiveCard = (entry: ProjectMemoryEntry) => {
    const usage = computeMemoryUsageState(entry, nowMs);
    return editingId === entry.id ? (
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
        data-testid={`memory-card-${entry.id}`}
        className="flex flex-col gap-1.5 rounded-lg border border-border/55 bg-background/65 p-2.5"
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
            {entry.pinned ? (
              <Badge size="sm" variant="info">
                <T>L0 Pinned</T>
              </Badge>
            ) : null}
            <span className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">
              {entry.title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant={entry.pinned ? "secondary" : "ghost-muted"}
                  aria-label={
                    entry.pinned ? gt`Unpin memory from L0 context` : gt`Pin memory to L0 context`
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
              label={entry.pinned ? gt`Unpin from L0 (move to L1)` : gt`Pin to L0 (always-on)`}
              side="bottom"
            />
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
                  aria-label={gt`Archive memory`}
                  disabled={!props.canOperate || togglingId !== null}
                  onClick={() => void handleToggleStatus(entry)}
                >
                  {togglingId === entry.id ? <Spinner size="xs" /> : <ArchiveIcon aria-hidden />}
                </Button>
              }
              label={gt`Archive`}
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
          <span aria-hidden>·</span>
          <span
            data-testid={`memory-usage-${entry.id}`}
            className={cn("tabular-nums", usage.isCold && "text-warning-foreground")}
          >
            {usage.isCold ? (
              <T>
                Cold · unused <Var>{usage.idleDays}</Var>d
              </T>
            ) : usage.hitCount > 0 ? (
              <T>
                <Plural
                  n={usage.hitCount}
                  one={
                    <>
                      <Var>{usage.hitCount}</Var> hit
                    </>
                  }
                >
                  <Var>{usage.hitCount}</Var> hits
                </Plural>
              </T>
            ) : (
              <T>0 hits</T>
            )}
          </span>
        </div>
      </article>
    );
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
              Pinned entries stay in L0 and re-anchor on long sessions. Active entries load as a
              compact L1 index; archived entries stay at 0 tokens until restored.
            </T>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!props.canOperate || activeMemories.length === 0 || auditing}
            onClick={() => void handleRunAudit()}
          >
            {auditing ? <Spinner size="xs" /> : <ListChecksIcon aria-hidden />}
            <T>Memory audit</T>
          </Button>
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
      </div>

      {showAuditReminder ? (
        <div
          data-testid="memory-audit-reminder"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2 text-2xs"
        >
          <span className="min-w-0 flex-1 leading-snug text-foreground">
            {auditReminder.overCountThreshold && auditReminder.overdueByAge ? (
              <T>
                <Var>{auditReminder.activeCount}</Var> active memories and over 14 days since the
                last audit. Run a quick audit to archive cold items or merge duplicates.
              </T>
            ) : auditReminder.overCountThreshold ? (
              <T>
                <Var>{auditReminder.activeCount}</Var> active memories. Run a quick audit to keep
                the L1 index focused.
              </T>
            ) : auditReminder.daysSinceLastAudit !== null ? (
              <T>
                Last memory audit was <Var>{auditReminder.daysSinceLastAudit}</Var> days ago.
                Consider reviewing stale entries.
              </T>
            ) : (
              <T>
                Memories have been active for over 14 days without an audit. Review cold or
                duplicate entries anytime.
              </T>
            )}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="micro"
              variant="outline"
              disabled={auditing}
              onClick={() => void handleRunAudit()}
            >
              {auditing ? <Spinner size="xs" /> : <ListChecksIcon aria-hidden />}
              <T>Audit now</T>
            </Button>
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Dismiss audit reminder`}
              onClick={() => setReminderDismissed(true)}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}

      {auditing ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/70 px-3 py-2.5 text-2xs text-muted-foreground">
          <Spinner size="xs" />
          <span>{gt`Analyzing active memories…`}</span>
        </div>
      ) : null}

      {auditReport !== null ? (
        <MemoryAuditReviewPanel
          report={auditReport}
          memoryById={memoryById}
          selectedIds={selectedSuggestionIds}
          applying={applyingAudit}
          canOperate={props.canOperate}
          onToggleId={(id, checked) => {
            setSelectedSuggestionIds((current) => {
              const next = new Set(current);
              if (checked) {
                next.add(id);
              } else {
                next.delete(id);
              }
              return next;
            });
          }}
          onSelectAll={() =>
            setSelectedSuggestionIds(new Set(auditReport.suggestions.map((item) => item.id)))
          }
          onClearAll={() => setSelectedSuggestionIds(new Set())}
          onApply={() => void handleApplyAudit()}
          onClose={() => {
            setAuditReport(null);
            setSelectedSuggestionIds(new Set());
          }}
        />
      ) : null}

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

      {visibleActiveMemories.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/60 px-3 py-5 text-center text-2xs text-muted-foreground">
          {activeMemories.length === 0 ? (
            <T>
              No active shared memories yet. Add one here or let agents append entries via{" "}
              <code className="font-mono text-foreground">t3_project_memory_upsert</code>.
            </T>
          ) : (
            <T>No active memories in this category.</T>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2">{visibleActiveMemories.map(renderActiveCard)}</div>
      )}

      {archivedMemories.length > 0 ? (
        <Collapsible open={archivedOpen} onOpenChange={setArchivedOpen}>
          <div
            data-testid="archived-memories-section"
            className="flex flex-col rounded-lg border border-border/50 bg-muted/25"
          >
            <CollapsibleTrigger
              aria-expanded={archivedOpen}
              className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronRightIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 transition-transform duration-150",
                    archivedOpen && "rotate-90",
                  )}
                />
                <span>
                  <T>
                    Archived (<Var>{archivedMemories.length}</Var>)
                  </T>
                </span>
              </span>
              <Badge size="sm" variant="outline">
                <T>0 tokens</T>
              </Badge>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-2 border-t border-border/45 p-2.5">
                {visibleArchivedMemories.length === 0 ? (
                  <p className="py-2 text-center text-2xs text-muted-foreground">
                    <T>No archived memories in this category.</T>
                  </p>
                ) : (
                  visibleArchivedMemories.map((entry) => (
                    <article
                      key={entry.id}
                      data-testid={`archived-memory-card-${entry.id}`}
                      className="flex flex-col gap-1.5 rounded-lg border border-border/50 bg-background/60 p-2.5 opacity-80"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <Badge size="sm" variant="outline">
                            {m(MEMORY_CATEGORY_LABELS[entry.category])}
                          </Badge>
                          <Badge size="sm" variant="outline">
                            <T>Archived</T>
                          </Badge>
                          <span className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">
                            {entry.title}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-micro"
                                variant="ghost-muted"
                                aria-label={gt`Restore memory`}
                                disabled={!props.canOperate || togglingId !== null}
                                onClick={() => void handleToggleStatus(entry)}
                              >
                                {togglingId === entry.id ? (
                                  <Spinner size="xs" />
                                ) : (
                                  <ArchiveRestoreIcon aria-hidden />
                                )}
                              </Button>
                            }
                            label={gt`Restore to active`}
                            side="bottom"
                          />
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-micro"
                                variant="ghost-muted"
                                aria-label={gt`Delete memory permanently`}
                                disabled={!props.canOperate || deletingId !== null}
                                onClick={() => setPendingDelete(entry)}
                              >
                                <Trash2Icon aria-hidden />
                              </Button>
                            }
                            label={gt`Delete permanently`}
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
                            Archived{" "}
                            <Var>
                              <RelativeTime timestamp={entry.archivedAt ?? entry.updatedAt} />
                            </Var>
                          </T>
                        </span>
                      </div>
                    </article>
                  ))
                )}
              </div>
            </CollapsiblePanel>
          </div>
        </Collapsible>
      ) : null}

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && deletingId === null) {
            setPendingDelete(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Delete memory permanently?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete !== null ? (
                <T>
                  This will permanently remove{" "}
                  <strong className="font-medium text-foreground">
                    <Var>{pendingDelete.title}</Var>
                  </strong>{" "}
                  from project memory. This action cannot be undone.
                </T>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={deletingId !== null}
              render={<Button variant="outline" disabled={deletingId !== null} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={deletingId !== null}
              onClick={() => void handleConfirmDelete()}
            >
              {deletingId !== null ? <Spinner size="xs" /> : <Trash2Icon aria-hidden />}
              <T>Delete permanently</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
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
              key={`${props.environmentId}:${props.projectId}`}
              environmentId={props.environmentId}
              projectId={props.projectId}
              memories={props.snapshot?.memories ?? []}
              lastMemoryAuditAt={props.snapshot?.lastMemoryAuditAt ?? null}
              canOperate={props.canOperate}
            />
          </>
        )}
      </div>
    </ScrollArea>
  );
}
