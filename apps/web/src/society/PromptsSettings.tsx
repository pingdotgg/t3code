/**
 * Settings > Prompts: what each kind of agent is told. Every prompt shows what it governs and
 * whether a file overrides the built-in, with a plain editor, a diff against the built-in, and
 * the change history where any earlier text can be restored.
 */

import { useEffect, useState } from "react";
import { diffLines, type Change } from "diff";
import { msg, useGT, useMessages } from "gt-react";
import {
  PROMPT_META,
  PROMPT_NAMES,
  type PromptChange,
  type PromptInfo,
  type PromptScope,
} from "@t3tools/society/protocol";

import { SettingsSection } from "../components/settings/settingsLayout";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { fetchPromptHistory } from "./api";
import { societyActions, useSocietyRefreshOnMount, useSocietyStore } from "./store";
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Spinner,
  Textarea,
  cn,
} from "./ui";

const PROMPT_ORDER = PROMPT_META.map((meta) => meta.name);

const PROMPT_PLACEHOLDERS = [
  "{address}",
  "{master model}",
  "{project model}",
  "{specialist model}",
  "{plan model}",
  "{harnesses and models}",
] as const;

const SCOPE_LABEL = {
  all: msg("All agents"),
  master: msg("Master"),
  project: msg("Project agents"),
  specialist: msg("Specialists"),
  plan: msg("Plan chats"),
} satisfies Record<PromptScope, string>;

const ACTION_LABEL = {
  set: msg("Changed"),
  reset: msg("Reset to built-in"),
  restore: msg("Restored"),
  disk: msg("Edited on disk"),
} satisfies Record<PromptChange["action"], string>;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** `disk` is how the society records an edit made to the prompt file outside it. */
function changedBy(by: string): string {
  if (by === "disk") return "edited on disk";
  if (by === "human") return "you";
  return by;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function orderPrompts(prompts: readonly PromptInfo[]): PromptInfo[] {
  const rank = new Map(PROMPT_ORDER.map((name, index) => [name, index]));
  const fallback = PROMPT_ORDER.length;
  return prompts.toSorted(
    (left, right) => (rank.get(left.name) ?? fallback) - (rank.get(right.name) ?? fallback),
  );
}

export function PromptsSettings() {
  const gt = useGT();
  const store = useSocietyStore();
  useSocietyRefreshOnMount();
  const prompts = orderPrompts(store.snapshot?.prompts ?? []);
  const [selectedName, setSelectedName] = useState<string>(PROMPT_NAMES[0]);
  const selected = prompts.find((prompt) => prompt.name === selectedName) ?? prompts[0] ?? null;

  const body =
    store.snapshot === null ? (
      store.error !== null ? (
        <p role="alert" className="px-3 text-xs text-destructive sm:px-4">
          {gt`Could not load prompts: ${{ error: store.error }}`}
        </p>
      ) : (
        <p
          role="status"
          className="inline-flex items-center gap-2 px-3 text-sm text-muted-foreground sm:px-4"
        >
          <Spinner size="sm" tone="muted" aria-hidden />
          {gt`Loading prompts…`}
        </p>
      )
    ) : selected === null ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>{gt`No prompts found`}</EmptyTitle>
          <EmptyDescription>{gt`The society did not report any prompts to edit.`}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : (
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <nav
          aria-label={gt`Prompts`}
          className="flex gap-1 overflow-x-auto rounded-xl border border-border/60 bg-card/40 p-1.5 lg:w-60 lg:shrink-0 lg:flex-col lg:overflow-visible"
        >
          {prompts.map((prompt) => (
            <PromptTab
              key={prompt.name}
              prompt={prompt}
              active={prompt.name === selected.name}
              onSelect={() => setSelectedName(prompt.name)}
            />
          ))}
        </nav>
        <div className="min-w-0 flex-1">
          <PromptPane key={selected.name} prompt={selected} />
        </div>
      </div>
    );

  return (
    <div
      className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
      data-settings-page-scroll
    >
      <WorkspacePageContainer width="readable" className="gap-6">
        <SettingsSection
          title={gt`Prompts`}
          description={gt`What each kind of agent is told. Changes are kept in the society's prompts folder, never in the repository, and every change can be restored.`}
          variant="plain"
        >
          {body}
        </SettingsSection>
      </WorkspacePageContainer>
    </div>
  );
}

function PromptTab({
  prompt,
  active,
  onSelect,
}: {
  readonly prompt: PromptInfo;
  readonly active: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex min-w-44 shrink-0 cursor-pointer flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:w-full lg:min-w-0",
        active
          ? "border-border bg-background shadow-xs/5"
          : "border-transparent hover:bg-accent/50",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-sm font-medium text-foreground">{prompt.title}</span>
        {prompt.changed ? (
          <Badge variant="warning" size="sm">
            {gt`Modified`}
          </Badge>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span className="font-mono">{prompt.name}</span>
        <span aria-hidden>·</span>
        <span className="truncate">{m(SCOPE_LABEL[prompt.scope])}</span>
      </span>
    </button>
  );
}

function PromptPane({ prompt }: { readonly prompt: PromptInfo }) {
  const [notice, setNotice] = useState<string | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);
  const bumpHistory = () => setHistoryVersion((version) => version + 1);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {notice !== null ? (
        <p
          role="status"
          className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          {notice}
        </p>
      ) : null}
      <PromptEditor
        key={`${prompt.name}:${prompt.last_change?.id ?? "none"}:${prompt.changed ? "changed" : "builtin"}`}
        prompt={prompt}
        onNotice={(message) => {
          setNotice(message);
          bumpHistory();
        }}
      />
      <PromptHistory
        key={prompt.name}
        name={prompt.name}
        reloadKey={historyVersion}
        onRestored={(message) => {
          setNotice(message);
          bumpHistory();
        }}
      />
    </div>
  );
}

function PromptEditor({
  prompt,
  onNotice,
}: {
  readonly prompt: PromptInfo;
  readonly onNotice: (message: string | null) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(prompt.text);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const dirty = draft !== prompt.text;
  const placeholders = PROMPT_PLACEHOLDERS.filter((placeholder) =>
    prompt.builtin.includes(placeholder),
  );

  const save = () => {
    if (saving !== null) return;
    setSaving("save");
    setError(null);
    onNotice(null);
    void societyActions
      .writePrompt({ name: prompt.name, text: draft, note: note.trim() })
      .then((result) => onNotice(result.change === null ? gt`Nothing changed.` : gt`Saved.`))
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setSaving(null));
  };

  // Writing the built-in text back is what resets the prompt: the society drops the override file.
  const reset = () => {
    if (saving !== null) return;
    setSaving("reset");
    setError(null);
    onNotice(null);
    void societyActions
      .writePrompt({ name: prompt.name, text: prompt.builtin, note: note.trim() })
      .then(() => onNotice(gt`Reset to the built-in prompt.`))
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setSaving(null));
  };

  const diff = showDiff ? diffLines(prompt.builtin, draft) : null;

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card/40 p-3 sm:p-4">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium text-foreground">{prompt.title}</h3>
          <code className="font-mono text-xs text-muted-foreground">{prompt.name}</code>
          <Badge variant={prompt.changed ? "warning" : "outline"} size="sm">
            {prompt.changed ? gt`Modified` : gt`Built-in`}
          </Badge>
        </div>
        <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
          {prompt.governs}
        </p>
      </div>

      {placeholders.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>{gt`Placeholders:`}</span>
          {placeholders.map((placeholder) => (
            <code
              key={placeholder}
              className="rounded-sm bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground/80"
            >
              {placeholder}
            </code>
          ))}
        </div>
      ) : null}

      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {gt`Nothing was saved. ${{ error }}`}
        </p>
      ) : null}

      <div className="font-mono">
        <Textarea
          aria-label={gt`${{ title: prompt.title }} prompt text`}
          rows={18}
          spellCheck={false}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
        />
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="min-w-0 sm:flex-1">
          <Input
            aria-label={gt`Change note`}
            placeholder={gt`Note: what changed and why (optional)`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={showDiff ? "default" : "outline"}
            aria-pressed={showDiff}
            onClick={() => setShowDiff((value) => !value)}
          >
            {showDiff ? gt`Hide diff` : gt`Show diff vs built-in`}
          </Button>
          {prompt.changed ? (
            <Button size="sm" variant="outline" disabled={saving !== null} onClick={reset}>
              {saving === "reset" ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
              {gt`Reset to built-in`}
            </Button>
          ) : null}
          {dirty ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={saving !== null}
              onClick={() => setDraft(prompt.text)}
            >
              {gt`Discard`}
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={saving !== null || !dirty || draft.trim().length === 0}
            onClick={save}
          >
            {saving === "save" ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
            {gt`Save`}
          </Button>
        </div>
      </div>

      {diff !== null ? (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">
            {gt`Diff against the built-in prompt`}
          </span>
          <InlineDiff changes={diff} />
        </div>
      ) : null}
    </div>
  );
}

function InlineDiff({ changes }: { readonly changes: readonly Change[] }) {
  const gt = useGT();
  const lineCounts = changes.map((change) => change.value.replace(/\n$/, "").split("\n").length);
  const rows = changes.flatMap((change, changeIndex) => {
    const start = lineCounts.slice(0, changeIndex).reduce((total, count) => total + count, 0);
    const lines = change.value.replace(/\n$/, "").split("\n");
    return lines.map((text, lineIndex) => ({
      key: start + lineIndex,
      text,
      added: change.added,
      removed: change.removed,
    }));
  });
  if (!rows.some((row) => row.added || row.removed)) {
    return (
      <p className="text-xs text-muted-foreground">{gt`No differences from the built-in prompt.`}</p>
    );
  }
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-border/60 bg-muted/20 font-mono text-xs leading-5">
      {rows.map((row) => (
        <div
          key={row.key}
          className={cn(
            "flex gap-2 whitespace-pre-wrap break-words px-2",
            row.added && "bg-success/10 text-success-foreground",
            row.removed && "bg-destructive/10 text-destructive-foreground",
          )}
        >
          <span aria-hidden className="select-none text-muted-foreground">
            {row.added ? "+" : row.removed ? "-" : " "}
          </span>
          <span className="min-w-0 flex-1">{row.text}</span>
        </div>
      ))}
    </div>
  );
}

function PromptHistory({
  name,
  reloadKey,
  onRestored,
}: {
  readonly name: string;
  readonly reloadKey: number;
  readonly onRestored: (message: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const requestKey = `${name}:${reloadKey}`;
  const [result, setResult] = useState<{ key: string; changes: PromptChange[] } | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected prompt's change history from the society API
  useEffect(() => {
    let cancelled = false;
    fetchPromptHistory(name)
      .then((response) => {
        if (cancelled) return;
        setResult({ key: requestKey, changes: response.changes });
        setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError({ key: requestKey, message: errorMessage(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [name, requestKey]);

  const changes = result?.key === requestKey ? result.changes : null;
  const loadError = error?.key === requestKey ? error.message : null;

  const restore = (changeId: string) => {
    setRestoringId(changeId);
    setRestoreError(null);
    void societyActions
      .restorePrompt({ name, changeId })
      .then(() => onRestored(gt`Restored the earlier prompt.`))
      .catch((cause: unknown) => setRestoreError(errorMessage(cause)))
      .finally(() => setRestoringId(null));
  };

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/60 bg-card/40 p-3 sm:p-4">
      <h3 className="text-sm font-medium text-foreground">{gt`Change history`}</h3>
      {restoreError !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {restoreError}
        </p>
      ) : null}
      {changes === null && loadError === null ? (
        <p role="status" className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner size="sm" tone="muted" aria-hidden />
          {gt`Loading history…`}
        </p>
      ) : loadError !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {gt`Could not read the history: ${{ error: loadError }}`}
        </p>
      ) : changes !== null && changes.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt`Never changed: this is the built-in prompt as it ships.`}
        </p>
      ) : (
        <ol className="flex flex-col divide-y divide-border/50">
          {changes?.map((change) => {
            const viewing = viewingId === change.id;
            const restoring = restoringId === change.id;
            return (
              <li key={change.id} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs text-foreground">
                      {gt`${{ action: m(ACTION_LABEL[change.action]) }} by ${{ who: changedBy(change.by) }}`}
                      <span className="ms-1.5 text-muted-foreground">{formatWhen(change.at)}</span>
                    </p>
                    {change.note.length > 0 ? (
                      <p className="text-xs text-muted-foreground">{change.note}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-expanded={viewing}
                      onClick={() => setViewingId(viewing ? null : change.id)}
                    >
                      {viewing ? gt`Hide` : gt`View`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={restoringId !== null}
                      onClick={() => restore(change.id)}
                    >
                      {restoring ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
                      {gt`Restore`}
                    </Button>
                  </div>
                </div>
                {viewing ? (
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{change.before_builtin ? gt`Before (built-in)` : gt`Before`}</span>
                      <span aria-hidden>→</span>
                      <span>{change.after_builtin ? gt`After (built-in)` : gt`After`}</span>
                    </div>
                    <InlineDiff changes={diffLines(change.before, change.after)} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
