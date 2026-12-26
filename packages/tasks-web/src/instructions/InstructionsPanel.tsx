import {
  CUSTOM_INSTRUCTIONS_MAX_CHARS,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts/settings";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type InstructionFileEntry,
  type InstructionFilesListResult,
} from "@t3tools/tasks-contracts/v1";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  PanelLeftIcon,
  RefreshCwIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
  Wand2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useRelativeTimeState } from "../../../../apps/web/src/hooks/useRelativeTimeState.ts";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { SharedTooltipTrigger } from "../../../../apps/web/src/components/ui/shared-tooltip.tsx";
import { Spinner } from "../../../../apps/web/src/components/ui/spinner.tsx";
import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import { cn } from "../../../../apps/web/src/lib/utils.ts";
import { ensureLocalApi } from "../../../../apps/web/src/localApi.ts";
import type { ExperimentalWebRightPanelSurfaceProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { useProjects, useServerConfigs } from "../../../../apps/web/src/state/entities.ts";
import { serverEnvironment } from "../../../../apps/web/src/state/server.ts";
import { useAtomCommand } from "../../../../apps/web/src/state/use-atom-command.ts";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import { LazyMarkdownEditor, preloadMarkdownEditor } from "../markdown/LazyMarkdownEditor.tsx";
import {
  agentLabel,
  formatByteSize,
  frontmatterInner,
  instructionSlotDescription,
  joinFrontmatter,
  splitFrontmatter,
  wrapFrontmatter,
} from "./frontmatter.ts";

const CUE_ALL_CHATS_ID = "cue:all-chats" as const;

type ScopeFilter = "all" | "project" | "global";
type EditorMode = "rich" | "raw";

type SelectedDoc =
  | { readonly kind: "file"; readonly entry: InstructionFileEntry }
  | { readonly kind: "cue-all-chats" };

const WIDE_LAYOUT_BREAKPOINT = 660;

interface LoadedFileState {
  readonly requestKey: string;
  readonly id: string;
  readonly exists: boolean;
  readonly saved: string;
  readonly draft: string;
  readonly truncated: boolean;
  readonly creating: boolean;
  readonly error: PanelError | null;
}

interface ListFetchState {
  readonly requestKey: string;
  readonly error: PanelError | null;
  readonly data: InstructionFilesListResult | null;
}

function defaultSelectionFor(files: ReadonlyArray<InstructionFileEntry>): SelectedDoc {
  const existingProjectRule = files.find(
    (entry) => entry.scope === "project" && entry.category === "rule" && entry.exists,
  );
  if (existingProjectRule) return { kind: "file", entry: existingProjectRule };
  const existingGlobalRule = files.find(
    (entry) => entry.scope === "global" && entry.category === "rule" && entry.exists,
  );
  if (existingGlobalRule) return { kind: "file", entry: existingGlobalRule };
  const pinnedProject = files.find((entry) => entry.scope === "project" && entry.pinned);
  if (pinnedProject) return { kind: "file", entry: pinnedProject };
  const pinnedGlobal = files.find((entry) => entry.scope === "global" && entry.pinned);
  if (pinnedGlobal) return { kind: "file", entry: pinnedGlobal };
  return { kind: "cue-all-chats" };
}

const LOAD_LIST_FAILED = msg("Could not load instruction files.");
const READ_FILE_FAILED = msg("Could not read this file.");

type PanelError = { readonly message: string } | { readonly text: string };

function toPanelError(error: unknown, fallbackMessage: string): PanelError {
  if (error instanceof Error && error.message.trim().length > 0) {
    return { text: error.message };
  }
  return { message: fallbackMessage };
}

function renderPanelError(error: PanelError, resolve: (message: string) => string): string {
  return "text" in error ? error.text : resolve(error.message);
}

function ScopeBadge(props: {
  readonly label: string;
  readonly tone: "project" | "global" | "cue";
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 font-medium text-[10px] leading-none",
        props.tone === "project" && "bg-primary/10 text-primary",
        props.tone === "global" && "bg-muted text-muted-foreground",
        props.tone === "cue" && "bg-amber-500/12 text-amber-600 dark:text-amber-400",
      )}
    >
      {props.label}
    </span>
  );
}

function StatusDot(props: { readonly active: boolean; readonly className?: string }) {
  return props.active ? (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full bg-emerald-500 dark:bg-emerald-400",
        props.className,
      )}
    />
  ) : (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full border border-muted-foreground/45",
        props.className,
      )}
    />
  );
}

function CompactRelativeTime(props: { readonly timestamp: string }) {
  const relative = useRelativeTimeState(props.timestamp);
  if (relative.status !== "relative") return null;
  return relative.value;
}

function InstructionRow(props: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly active: boolean;
  readonly selected: boolean;
  readonly trailing: string;
  readonly updatedAt?: string | null | undefined;
  readonly missing?: boolean | undefined;
  readonly badge?: string | undefined;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-current={props.selected ? "true" : undefined}
      className={cn(
        "group flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
        props.selected ? "bg-accent text-foreground" : "text-foreground hover:bg-accent/55",
      )}
    >
      <StatusDot active={props.active} className="mt-[6px]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "truncate text-[13px] leading-snug",
              props.active ? "font-medium text-foreground" : "font-normal text-muted-foreground",
            )}
          >
            {props.title}
          </span>
          {props.badge ? (
            <span className="shrink-0 rounded bg-muted/80 px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
              {props.badge}
            </span>
          ) : null}
        </div>
        {props.subtitle ? (
          <div className="mt-0.5 truncate font-mono text-[11px] leading-tight text-muted-foreground/75">
            {props.subtitle}
          </div>
        ) : null}
      </div>
      <span
        className={cn(
          "mt-[2px] flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] tabular-nums",
          props.missing
            ? "text-muted-foreground/65 group-hover:text-foreground"
            : "text-muted-foreground/75",
        )}
      >
        <span>{props.trailing}</span>
        {props.updatedAt ? (
          <>
            <span aria-hidden="true" className="opacity-45">
              ·
            </span>
            <span className="text-muted-foreground/65">
              <CompactRelativeTime timestamp={props.updatedAt} />
            </span>
          </>
        ) : null}
      </span>
    </button>
  );
}

function SkillSection(props: {
  readonly label: string;
  readonly entries: ReadonlyArray<InstructionFileEntry>;
  readonly selectedId: string | null;
  readonly forceOpen: boolean;
  readonly onSelect: (entry: InstructionFileEntry) => void;
}) {
  const [open, setOpen] = useState(false);
  const expanded = props.forceOpen || open;
  if (props.entries.length === 0) return null;
  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground/85 transition-colors hover:bg-accent/40 hover:text-foreground"
      >
        {expanded ? (
          <ChevronDownIcon className="size-3 shrink-0" />
        ) : (
          <ChevronRightIcon className="size-3 shrink-0" />
        )}
        <Wand2Icon className="size-3 shrink-0 opacity-70" />
        <span className="truncate">{props.label}</span>
        <span className="ml-auto tabular-nums text-[10px] text-muted-foreground/70">
          {props.entries.length}
        </span>
      </button>
      {expanded ? (
        <div className="mt-0.5 space-y-0.5 pl-2">
          {props.entries.map((entry) => (
            <InstructionRow
              key={entry.id}
              title={entry.name}
              subtitle={entry.displayPath}
              active={entry.exists}
              selected={props.selectedId === entry.id}
              trailing={formatByteSize(entry.sizeBytes)}
              updatedAt={entry.updatedAt}
              onClick={() => props.onSelect(entry)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FrontmatterBlock(props: {
  readonly frontmatter: string;
  readonly disabled: boolean;
  readonly onChange: (nextFrontmatter: string | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const inner = frontmatterInner(props.frontmatter);
  const lineCount = inner.length === 0 ? 0 : inner.split("\n").length;

  return (
    <div className="mb-4 rounded-lg border border-border/60 bg-muted/25">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-1.5 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        {open ? (
          <ChevronDownIcon className="size-3 shrink-0" />
        ) : (
          <ChevronRightIcon className="size-3 shrink-0" />
        )}
        <span>{gt`Frontmatter`}</span>
        <span className="ml-auto font-mono text-[10px] text-muted-foreground/70 tabular-nums">
          {gt`${{ count: lineCount }} lines`}
        </span>
      </button>
      {open ? (
        <div className="border-t border-border/50 px-3 py-2">
          <textarea
            value={inner}
            disabled={props.disabled}
            spellCheck={false}
            rows={Math.min(Math.max(lineCount, 2), 12)}
            aria-label={gt`YAML frontmatter`}
            onChange={(event) => props.onChange(wrapFrontmatter(event.currentTarget.value))}
            className="w-full resize-y bg-transparent font-mono text-xs leading-relaxed text-foreground outline-none"
          />
        </div>
      ) : null}
    </div>
  );
}

export default function InstructionsPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const access = useTasksWebAccess(props.environmentId);
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const project =
    props.projectId === null
      ? null
      : (projects.find(
          (candidate) =>
            candidate.environmentId === props.environmentId && candidate.id === props.projectId,
        ) ?? null);

  const serverConfig = serverConfigs.get(props.environmentId) ?? null;
  const savedAllChats =
    serverConfig?.settings.customInstructions ?? DEFAULT_SERVER_SETTINGS.customInstructions;

  const rootRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(0);
  const [railOpen, setRailOpen] = useState(true);
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [search, setSearch] = useState("");
  const [editorMode, setEditorMode] = useState<EditorMode>("rich");
  const [listReloadToken, setListReloadToken] = useState(0);

  const listRequestKey = `${props.environmentId}:${props.projectId ?? ""}:${props.threadId}:${listReloadToken}`;
  const [listFetch, setListFetch] = useState<ListFetchState | null>(null);
  const [selected, setSelected] = useState<SelectedDoc | null>(null);
  const [loadedFile, setLoadedFile] = useState<LoadedFileState | null>(null);
  const [allChatsDraft, setAllChatsDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [justSavedId, setJustSavedId] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [editorResetKey, setEditorResetKey] = useState(0);

  const wide = panelWidth >= WIDE_LAYOUT_BREAKPOINT;
  const canRead = access.canReadTasks;
  const canWrite = access.canMutateTasks;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes ResizeObserver to adapt layout to panel width
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    preloadMarkdownEditor();
    const updateWidth = () => setPanelWidth(element.getBoundingClientRect().width);
    const frame = window.requestAnimationFrame(updateWidth);
    if (typeof ResizeObserver === "undefined") {
      return () => window.cancelAnimationFrame(frame);
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") setPanelWidth(width);
    });
    observer.observe(element);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches instruction file index from the connected server
  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    const client = readTasksWebClient(props.environmentId);
    void client.tasks
      .listInstructionFiles({
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
        threadId: props.threadId,
      })
      .then(
        (result) => {
          if (cancelled) return;
          setListFetch({ requestKey: listRequestKey, error: null, data: result });
          setSelected((current) => {
            if (current === null || current.kind === "cue-all-chats") return current;
            const refreshed = result.files.find((entry) => entry.id === current.entry.id);
            return refreshed ? { kind: "file", entry: refreshed } : null;
          });
        },
        (error: unknown) => {
          if (cancelled) return;
          setListFetch((current) => ({
            requestKey: listRequestKey,
            error: toPanelError(error, LOAD_LIST_FAILED),
            data: current?.data ?? null,
          }));
        },
      );
    return () => {
      cancelled = true;
    };
  }, [canRead, listRequestKey, props.environmentId, props.projectId, props.threadId]);

  const listData = canRead ? (listFetch?.data ?? null) : null;
  const listError = !canRead
    ? (access.reason ?? null)
    : listFetch?.error
      ? renderPanelError(listFetch.error, m)
      : null;
  const listPending = canRead && listFetch?.requestKey !== listRequestKey;
  const listLoading = listPending && listData === null;
  const listRefreshing = listPending && listData !== null;

  const files = listData?.files ?? [];

  const effectiveSelected: SelectedDoc | null =
    selected ?? (wide && listData !== null ? defaultSelectionFor(files) : null);

  const selectedId =
    effectiveSelected === null
      ? null
      : effectiveSelected.kind === "cue-all-chats"
        ? CUE_ALL_CHATS_ID
        : effectiveSelected.entry.id;

  const selectedFileEntry = effectiveSelected?.kind === "file" ? effectiveSelected.entry : null;
  const selectedFileId = selectedFileEntry?.id ?? null;
  const fileRequestKey =
    selectedFileId === null
      ? null
      : `${props.environmentId}:${props.projectId ?? ""}:${props.threadId}:${selectedFileId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected file's text from the server
  useEffect(() => {
    if (!canRead || selectedFileId === null || fileRequestKey === null) return;
    let cancelled = false;
    const client = readTasksWebClient(props.environmentId);
    void client.tasks
      .readInstructionFile({
        id: selectedFileId,
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
        threadId: props.threadId,
      })
      .then(
        (result) => {
          if (cancelled) return;
          setLoadedFile({
            requestKey: fileRequestKey,
            id: result.id,
            exists: result.exists,
            saved: result.contents,
            draft: result.contents,
            truncated: result.truncated,
            creating: false,
            error: null,
          });
          setEditorResetKey((value) => value + 1);
        },
        (error: unknown) => {
          if (cancelled) return;
          setLoadedFile({
            requestKey: fileRequestKey,
            id: selectedFileId,
            exists: false,
            saved: "",
            draft: "",
            truncated: false,
            creating: false,
            error: toPanelError(error, READ_FILE_FAILED),
          });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [
    canRead,
    fileRequestKey,
    props.environmentId,
    props.projectId,
    props.threadId,
    selectedFileId,
  ]);

  const fileState =
    fileRequestKey !== null && loadedFile?.requestKey === fileRequestKey ? loadedFile : null;
  const fileLoading = canRead && fileRequestKey !== null && fileState === null;

  const isCueAllChats = effectiveSelected?.kind === "cue-all-chats";
  const currentAllChats =
    allChatsDraft !== null && allChatsDraft !== savedAllChats ? allChatsDraft : savedAllChats;
  const allChatsTooLong = currentAllChats.length > CUSTOM_INSTRUCTIONS_MAX_CHARS;

  const isDirty = isCueAllChats
    ? currentAllChats !== savedAllChats
    : fileState !== null && (fileState.creating || fileState.draft !== fileState.saved);

  const canSave =
    !saving &&
    canWrite &&
    isDirty &&
    (isCueAllChats ? !allChatsTooLong : fileState !== null && !fileState.truncated);

  const confirmDiscardIfDirty = async (): Promise<boolean> => {
    if (!isDirty) return true;
    return ensureLocalApi().dialogs.confirm(
      gt`Discard your unsaved changes to this instruction file?`,
      { variant: "destructive" },
    );
  };

  const selectDoc = async (next: SelectedDoc | null) => {
    const nextId =
      next === null ? null : next.kind === "cue-all-chats" ? CUE_ALL_CHATS_ID : next.entry.id;
    if (nextId === selectedId && next !== null) return;
    if (!(await confirmDiscardIfDirty())) return;
    setJustSavedId(null);
    setAllChatsDraft(null);
    setSelected(next);
  };

  const saveCurrent = async () => {
    if (!canSave || effectiveSelected === null) return;
    setSaving(true);
    try {
      if (effectiveSelected.kind === "cue-all-chats") {
        const result = await updateServerSettings({
          environmentId: props.environmentId,
          input: { patch: { customInstructions: currentAllChats } },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        setAllChatsDraft(null);
        setJustSavedId(CUE_ALL_CHATS_ID);
        toastManager.add({ type: "success", title: gt`Instructions saved` });
      } else if (fileState !== null) {
        const client = readTasksWebClient(props.environmentId);
        const written = await client.tasks.writeInstructionFile({
          id: fileState.id,
          contents: fileState.draft,
          ...(props.projectId === null ? {} : { projectId: props.projectId }),
          threadId: props.threadId,
        });
        setLoadedFile((current) =>
          current && current.requestKey === fileState.requestKey
            ? { ...current, exists: true, creating: false, saved: current.draft, error: null }
            : current,
        );
        setListFetch((current) => {
          if (current === null || current.data === null) return current;
          return {
            ...current,
            data: {
              ...current.data,
              files: current.data.files.map((entry) =>
                entry.id === written.id
                  ? {
                      ...entry,
                      exists: true,
                      sizeBytes: written.byteLength,
                      updatedAt: written.updatedAt,
                    }
                  : entry,
              ),
            },
          };
        });
        setJustSavedId(written.id);
        toastManager.add({
          type: "success",
          title: gt`Saved ${{ name: effectiveSelected.entry.name }}`,
        });
      }
    } catch (error: unknown) {
      toastManager.add({
        type: "error",
        title: gt`Could not save instructions`,
        description:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : gt`Try saving again.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveShortcut = useEffectEvent(() => {
    void saveCurrent();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds Cmd/Ctrl+S save shortcut scoped to this panel
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (!element.contains(document.activeElement)) return;
        event.preventDefault();
        handleSaveShortcut();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const revertCurrent = () => {
    if (isCueAllChats) {
      setAllChatsDraft(null);
      setEditorResetKey((value) => value + 1);
      return;
    }
    setLoadedFile((current) =>
      current ? { ...current, draft: current.saved, creating: false } : current,
    );
    setEditorResetKey((value) => value + 1);
  };

  const copyPath = (value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1400);
    });
  };

  const normalizedQuery = search.trim().toLowerCase();
  const matchesQuery = (text: string) =>
    normalizedQuery.length === 0 || text.toLowerCase().includes(normalizedQuery);

  const projectRules = files.filter(
    (entry) =>
      entry.scope === "project" &&
      entry.category === "rule" &&
      matchesQuery(`${entry.name} ${entry.displayPath} ${agentLabel(entry.agent)}`),
  );
  const projectSkills = files.filter(
    (entry) =>
      entry.scope === "project" &&
      entry.category === "skill" &&
      matchesQuery(`${entry.name} ${entry.displayPath} skill`),
  );
  const globalRules = files.filter(
    (entry) =>
      entry.scope === "global" &&
      entry.category === "rule" &&
      matchesQuery(`${entry.name} ${entry.displayPath} ${agentLabel(entry.agent)}`),
  );
  const globalSkills = files.filter(
    (entry) =>
      entry.scope === "global" &&
      entry.category === "skill" &&
      matchesQuery(`${entry.name} ${entry.displayPath} skill`),
  );

  const showCueAllChats = matchesQuery("Cue All chats global instructions");
  const showProjectSection =
    (scopeFilter === "all" || scopeFilter === "project") && listData?.workspaceRoot !== null;
  const showGlobalSection = scopeFilter === "all" || scopeFilter === "global";

  const existingProjectCount = files.filter(
    (entry) => entry.scope === "project" && entry.exists,
  ).length;
  const existingGlobalCount =
    files.filter((entry) => entry.scope === "global" && entry.exists).length +
    (savedAllChats.trim().length > 0 ? 1 : 0);

  const showIndex = wide ? railOpen : effectiveSelected === null;
  const showEditor = wide || effectiveSelected !== null;

  const indexView = (
    <div
      className={cn(
        "flex min-h-0 flex-col bg-background",
        wide ? "w-72 shrink-0 border-r border-border/60" : "min-w-0 flex-1",
      )}
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-sm text-foreground">
            <T>Instructions</T>
          </span>
          {listData !== null ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
              {existingProjectCount + existingGlobalCount}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Refresh instruction files`}
            disabled={listLoading || listRefreshing}
            onClick={() => setListReloadToken((token) => token + 1)}
          >
            <RefreshCwIcon className={cn("size-3.5", listRefreshing && "animate-spin")} />
          </Button>
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Open Instructions settings`}
            onClick={() => {
              void navigate({
                to: "/settings/$section",
                params: { section: "instructions" },
              });
            }}
          >
            <Settings2Icon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 space-y-2 border-b border-border/50 px-3 py-2.5">
        <div className="flex items-center gap-1 rounded-lg bg-muted/50 p-0.5">
          {(
            [
              { id: "all", label: gt`All` },
              { id: "project", label: gt`Project` },
              { id: "global", label: gt`Universal` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setScopeFilter(tab.id)}
              className={cn(
                "flex-1 cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                scopeFilter === tab.id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative flex items-center">
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground/70" />
          <input
            type="text"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
            placeholder={gt`Filter instructions…`}
            aria-label={gt`Filter instruction files`}
            className="h-7 w-full rounded-md border border-border/60 bg-background pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors focus:border-ring"
          />
          {search.length > 0 ? (
            <button
              type="button"
              aria-label={gt`Clear filter`}
              onClick={() => setSearch("")}
              className="absolute right-1.5 flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {listLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>
              <T>Scanning instruction files…</T>
            </span>
          </div>
        ) : listError !== null && listData === null ? (
          <div className="px-3 py-8 text-center">
            <p className="text-xs text-destructive">{listError}</p>
            <div className="mt-3">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setListReloadToken((token) => token + 1)}
              >
                <T>Try again</T>
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {showProjectSection ? (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-2">
                  <FolderIcon className="size-3 shrink-0 text-muted-foreground/75" />
                  <span className="truncate text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground/85">
                    {project?.title ?? gt`Project`}
                  </span>
                  {listData?.isWorktree ? (
                    <span className="rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground">
                      <T>Worktree</T>
                    </span>
                  ) : null}
                </div>
                <div className="space-y-0.5">
                  {projectRules.map((entry) => (
                    <InstructionRow
                      key={entry.id}
                      title={entry.name}
                      subtitle={entry.displayPath !== entry.name ? entry.displayPath : undefined}
                      active={entry.exists}
                      selected={selectedId === entry.id}
                      missing={!entry.exists}
                      trailing={entry.exists ? formatByteSize(entry.sizeBytes) : gt`Not set`}
                      updatedAt={entry.exists ? entry.updatedAt : null}
                      onClick={() => void selectDoc({ kind: "file", entry })}
                    />
                  ))}
                </div>
                <SkillSection
                  label={gt`Project skills`}
                  entries={projectSkills}
                  selectedId={selectedId}
                  forceOpen={normalizedQuery.length > 0}
                  onSelect={(entry) => void selectDoc({ kind: "file", entry })}
                />
              </section>
            ) : null}

            {showGlobalSection ? (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 px-2">
                  <GlobeIcon className="size-3 shrink-0 text-muted-foreground/75" />
                  <span className="truncate text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground/85">
                    <T>Universal</T>
                  </span>
                  <span className="text-[10px] text-muted-foreground/60">
                    <T>All projects</T>
                  </span>
                </div>
                <div className="space-y-0.5">
                  {globalRules.map((entry) => (
                    <InstructionRow
                      key={entry.id}
                      title={entry.name}
                      subtitle={entry.displayPath}
                      badge={agentLabel(entry.agent)}
                      active={entry.exists}
                      selected={selectedId === entry.id}
                      missing={!entry.exists}
                      trailing={entry.exists ? formatByteSize(entry.sizeBytes) : gt`Not set`}
                      updatedAt={entry.exists ? entry.updatedAt : null}
                      onClick={() => void selectDoc({ kind: "file", entry })}
                    />
                  ))}
                  {showCueAllChats ? (
                    <InstructionRow
                      title={gt`All chats`}
                      subtitle={gt`Cue · Global custom instructions`}
                      badge="Cue"
                      active={savedAllChats.trim().length > 0}
                      selected={selectedId === CUE_ALL_CHATS_ID}
                      missing={savedAllChats.trim().length === 0}
                      trailing={
                        savedAllChats.trim().length > 0
                          ? formatByteSize(new TextEncoder().encode(savedAllChats).length)
                          : gt`Empty`
                      }
                      onClick={() => void selectDoc({ kind: "cue-all-chats" })}
                    />
                  ) : null}
                </div>
                <SkillSection
                  label={gt`Universal skills`}
                  entries={globalSkills}
                  selectedId={selectedId}
                  forceOpen={normalizedQuery.length > 0}
                  onSelect={(entry) => void selectDoc({ kind: "file", entry })}
                />
              </section>
            ) : null}

            {projectRules.length === 0 &&
            projectSkills.length === 0 &&
            globalRules.length === 0 &&
            globalSkills.length === 0 &&
            !showCueAllChats ? (
              <p className="px-3 py-8 text-center text-xs text-muted-foreground">
                <T>No matching instruction files.</T>
              </p>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );

  const editorView = (() => {
    if (effectiveSelected === null) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center text-muted-foreground">
          <FileTextIcon className="mb-2.5 size-6 opacity-40" />
          <p className="text-sm font-medium text-foreground">
            <T>Select an instruction file</T>
          </p>
          <p className="mt-1 max-w-xs text-xs text-muted-foreground">
            <T>Inspect or edit your universal and project agent rules in one place.</T>
          </p>
        </div>
      );
    }

    const title = isCueAllChats ? gt`All chats` : effectiveSelected.entry.name;
    const displayPath = isCueAllChats
      ? gt`Settings → Instructions → All chats`
      : effectiveSelected.entry.displayPath;
    const scopeTone = isCueAllChats
      ? "cue"
      : effectiveSelected.entry.scope === "global"
        ? "global"
        : "project";
    const scopeText = isCueAllChats
      ? "Cue"
      : effectiveSelected.entry.scope === "global"
        ? gt`Universal`
        : gt`Project`;
    const description = isCueAllChats
      ? gt`Added to the prompt of every chat and worker run on this machine.`
      : m(instructionSlotDescription(effectiveSelected.entry));

    const isMissingFile =
      !isCueAllChats &&
      !fileLoading &&
      fileState !== null &&
      !fileState.exists &&
      !fileState.creating &&
      fileState.error === null;

    const currentText = isCueAllChats ? currentAllChats : (fileState?.draft ?? "");
    const split = splitFrontmatter(currentText);
    const editorDisabled =
      saving ||
      !canWrite ||
      (!isCueAllChats && (fileLoading || fileState === null || fileState.truncated));

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
          <div className="flex min-w-0 items-center gap-1.5">
            {wide ? (
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={railOpen ? gt`Hide file list` : gt`Show file list`}
                onClick={() => setRailOpen((open) => !open)}
              >
                <PanelLeftIcon className="size-3.5" />
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Back to all instructions`}
                onClick={() => void selectDoc(null)}
              >
                <ArrowLeftIcon className="size-3.5" />
              </Button>
            )}
            <span className="truncate font-medium text-[13px] text-foreground">{title}</span>
            <ScopeBadge label={scopeText} tone={scopeTone} />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!isMissingFile ? (
              <div
                role="tablist"
                aria-label={gt`Editor mode`}
                className="flex items-center rounded-md bg-muted/60 p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorMode === "rich"}
                  onClick={() => setEditorMode("rich")}
                  className={cn(
                    "flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    editorMode === "rich"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <SparklesIcon className="size-3" />
                  <span>
                    <T>Formatted</T>
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorMode === "raw"}
                  onClick={() => setEditorMode("raw")}
                  className={cn(
                    "flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    editorMode === "raw"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <CodeIcon className="size-3" />
                  <span>
                    <T>Raw</T>
                  </span>
                </button>
              </div>
            ) : null}

            {isDirty ? (
              <>
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="xs"
                  disabled={saving}
                  onClick={revertCurrent}
                >
                  <T>Revert</T>
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  disabled={!canSave}
                  onClick={() => void saveCurrent()}
                >
                  {saving ? <T>Saving…</T> : <T>Save</T>}
                </Button>
              </>
            ) : justSavedId === selectedId ? (
              <span className="inline-flex items-center gap-1 px-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                <CheckIcon className="size-3" />
                <T>Saved</T>
              </span>
            ) : null}
          </div>
        </div>

        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          {!isCueAllChats && fileLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>
                <T>Loading…</T>
              </span>
            </div>
          ) : !isCueAllChats && fileState?.error ? (
            <div className="mx-auto max-w-2xl px-6 py-12 text-center">
              <p className="text-xs text-destructive">{renderPanelError(fileState.error, m)}</p>
            </div>
          ) : isMissingFile ? (
            <div className="mx-auto flex max-w-md flex-col items-center px-6 py-16 text-center">
              <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/40 text-muted-foreground">
                <FilePlus2Icon className="size-4.5" />
              </div>
              <h3 className="font-medium text-sm text-foreground">
                {gt`No ${{ name: title }} yet`}
              </h3>
              <code className="mt-1.5 rounded-md bg-muted/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                {displayPath}
              </code>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{description}</p>
              {canWrite ? (
                <div className="mt-5">
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    onClick={() => {
                      setLoadedFile((current) =>
                        current ? { ...current, creating: true, draft: "" } : current,
                      );
                      setEditorResetKey((value) => value + 1);
                    }}
                  >
                    <FilePlus2Icon className="size-3.5" />
                    <span>{gt`Create ${{ name: title }}`}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="mx-auto flex min-h-full max-w-3xl flex-col px-6 py-5">
              <div className="mb-5 border-b border-border/45 pb-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="truncate font-semibold text-base tracking-tight text-foreground">
                    {title}
                  </h2>
                  {!isCueAllChats ? (
                    <SharedTooltipTrigger
                      label={copiedPath ? gt`Copied` : gt`Copy path`}
                      render={
                        <button
                          type="button"
                          onClick={() => copyPath(displayPath)}
                          aria-label={gt`Copy path`}
                          className="inline-flex max-w-[60%] cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground/80 transition-colors hover:bg-muted/70 hover:text-foreground"
                        >
                          <span className="truncate">{displayPath}</span>
                          {copiedPath ? (
                            <CheckIcon className="size-3 shrink-0 text-emerald-500" />
                          ) : (
                            <CopyIcon className="size-3 shrink-0 opacity-60" />
                          )}
                        </button>
                      }
                    />
                  ) : null}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
                {!isCueAllChats && fileState?.truncated ? (
                  <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                    <T>
                      This file is larger than 1 MB and is shown read-only to prevent truncation.
                    </T>
                  </p>
                ) : null}
                {isCueAllChats && allChatsTooLong ? (
                  <p className="mt-2 text-xs text-destructive">
                    {gt`Exceeds the ${{ max: CUSTOM_INSTRUCTIONS_MAX_CHARS.toLocaleString() }} character limit for All chats instructions.`}
                  </p>
                ) : null}
              </div>

              {editorMode === "rich" ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  {!isCueAllChats && split.frontmatter !== null ? (
                    <FrontmatterBlock
                      frontmatter={split.frontmatter}
                      disabled={editorDisabled}
                      onChange={(nextFrontmatter) => {
                        setJustSavedId(null);
                        setLoadedFile((current) =>
                          current
                            ? { ...current, draft: joinFrontmatter(nextFrontmatter, split.body) }
                            : current,
                        );
                      }}
                    />
                  ) : null}
                  <LazyMarkdownEditor
                    key={`${selectedId}:${editorResetKey}`}
                    value={isCueAllChats ? currentAllChats : split.body}
                    disabled={editorDisabled}
                    autoFocus={!isCueAllChats && fileState?.creating === true}
                    ariaLabel={title}
                    placeholder={gt`Write clear rules, conventions, or context for your agents…`}
                    className="min-h-64 flex-1 text-[13.5px] leading-relaxed"
                    onChange={(nextBody) => {
                      setJustSavedId(null);
                      if (isCueAllChats) {
                        setAllChatsDraft(nextBody);
                      } else {
                        setLoadedFile((current) =>
                          current
                            ? {
                                ...current,
                                draft: joinFrontmatter(
                                  splitFrontmatter(current.draft).frontmatter,
                                  nextBody,
                                ),
                              }
                            : current,
                        );
                      }
                    }}
                  />
                </div>
              ) : (
                <textarea
                  key={`raw:${selectedId}:${editorResetKey}`}
                  value={currentText}
                  disabled={editorDisabled}
                  autoFocus={!isCueAllChats && fileState?.creating === true}
                  spellCheck={false}
                  aria-label={title}
                  placeholder={gt`Write markdown instructions…`}
                  onChange={(event) => {
                    const nextValue = event.currentTarget.value;
                    setJustSavedId(null);
                    if (isCueAllChats) {
                      setAllChatsDraft(nextValue);
                    } else {
                      setLoadedFile((current) =>
                        current ? { ...current, draft: nextValue } : current,
                      );
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Tab") return;
                    event.preventDefault();
                    const input = event.currentTarget;
                    const start = input.selectionStart;
                    const end = input.selectionEnd;
                    const nextValue = input.value.slice(0, start) + "  " + input.value.slice(end);
                    setJustSavedId(null);
                    if (isCueAllChats) {
                      setAllChatsDraft(nextValue);
                    } else {
                      setLoadedFile((current) =>
                        current ? { ...current, draft: nextValue } : current,
                      );
                    }
                    window.requestAnimationFrame(() => {
                      input.selectionStart = start + 2;
                      input.selectionEnd = start + 2;
                    });
                  }}
                  className="min-h-80 w-full flex-1 resize-none bg-transparent font-mono text-[12.5px] leading-6 text-foreground placeholder:text-muted-foreground/50 outline-none"
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  })();

  return (
    <div ref={rootRef} className="flex h-full min-h-0 w-full overflow-hidden bg-background">
      {showIndex ? indexView : null}
      {showEditor ? editorView : null}
    </div>
  );
}
