import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";
import { create } from "zustand";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileDiffIcon,
  Loader2Icon,
} from "lucide-react";

import { cn } from "../lib/utils";
import {
  getRenderablePatch,
  loadWorkingTreeFileDiffContents,
  parseDiffFromFile,
  PREFERRED_HIGHLIGHTER,
  repositoryFilePath,
  scopedThreadKey,
  selectTurnInDiffPanel,
  selectWorkingTreeInDiffPanel,
  T3StyledDiffCodeView,
  turnChanges,
  turnDiffSections,
  turnHasChanges,
  useCheckpointDiff,
  useDiffThemeName,
  useRenderedAppearance,
  useWorkspaceWorkingTreePreview,
  type FileDiffMetadata,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type TurnDiffSummary,
} from "./t3Adapter";

interface TurnChangedFilesUiState {
  readonly expandedTurns: Readonly<Record<string, boolean>>;
  readonly expandedFiles: Readonly<Record<string, boolean>>;
  toggleTurn: (turnKey: string) => void;
  toggleFile: (fileKey: string) => void;
}

const useTurnChangedFilesUiStore = create<TurnChangedFilesUiState>((set) => ({
  expandedTurns: {},
  expandedFiles: {},
  toggleTurn: (turnKey) =>
    set((state) => ({
      expandedTurns: {
        ...state.expandedTurns,
        [turnKey]: !state.expandedTurns[turnKey],
      },
    })),
  toggleFile: (fileKey) =>
    set((state) => ({
      expandedFiles: {
        ...state.expandedFiles,
        [fileKey]: !state.expandedFiles[fileKey],
      },
    })),
}));

interface ChangedFileEntry {
  readonly key: string;
  readonly displayPath: string;
  readonly rawPath: string;
  readonly repositoryRelativePath: string;
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function splitFilePath(path: string): { readonly name: string; readonly dir: string } {
  const normalized = normalizePath(path);
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { name: normalized, dir: "" };
  return {
    name: normalized.slice(slash + 1),
    dir: normalized.slice(0, slash),
  };
}

function formatFileKindBadge(kind: string): {
  readonly label: string;
  readonly className: string;
} {
  const lower = kind.toLowerCase();
  if (lower.includes("add") || lower.includes("create") || lower === "new") {
    return { label: "A", className: "text-diff-addition-foreground" };
  }
  if (lower.includes("del") || lower.includes("rem")) {
    return { label: "D", className: "text-diff-deletion-foreground" };
  }
  if (lower.includes("ren")) {
    return { label: "R", className: "text-info-foreground" };
  }
  return { label: "M", className: "text-warning-foreground" };
}

function buildChangedFileEntries(summary: TurnDiffSummary): {
  readonly entries: ReadonlyArray<ChangedFileEntry>;
  readonly totalCount: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
} {
  const changes = turnChanges(summary);
  const entries: ChangedFileEntry[] = [];

  for (const file of changes.rootFiles) {
    const normalized = normalizePath(file.path);
    entries.push({
      key: `root:${normalized}`,
      displayPath: normalized,
      rawPath: normalized,
      repositoryRelativePath: "",
      kind: file.kind,
      additions: file.additions,
      deletions: file.deletions,
    });
  }

  for (const repo of changes.repositories) {
    const relPrefix =
      repo.relativePath !== undefined && repo.relativePath !== "."
        ? normalizePath(repo.relativePath)
        : "";
    for (const file of repo.files) {
      const rawPath = normalizePath(file.path);
      const displayPath = relPrefix
        ? normalizePath(repositoryFilePath(relPrefix, rawPath))
        : rawPath;
      entries.push({
        key: `${repo.cwd}:${rawPath}`,
        displayPath,
        rawPath,
        repositoryRelativePath: relPrefix,
        kind: file.kind,
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  }

  return {
    entries,
    totalCount: changes.totals.count,
    totalAdditions: changes.totals.additions,
    totalDeletions: changes.totals.deletions,
  };
}

function matchFileDiffFromSections(
  sections: ReadonlyArray<{
    readonly relativePath: string;
    readonly files: ReadonlyArray<FileDiffMetadata>;
  }>,
  entry: ChangedFileEntry,
): FileDiffMetadata | null {
  const targetDisplay = normalizePath(entry.displayPath);
  const targetRaw = normalizePath(entry.rawPath);

  for (const section of sections) {
    const sectionPrefix =
      section.relativePath && section.relativePath !== "."
        ? normalizePath(section.relativePath)
        : "";
    for (const fileDiff of section.files) {
      const diffName = normalizePath(fileDiff.name);
      const diffPrev = fileDiff.prevName ? normalizePath(fileDiff.prevName) : null;
      const prefixedName = sectionPrefix
        ? normalizePath(repositoryFilePath(sectionPrefix, diffName))
        : diffName;
      const prefixedPrev =
        sectionPrefix && diffPrev
          ? normalizePath(repositoryFilePath(sectionPrefix, diffPrev))
          : diffPrev;

      if (
        prefixedName === targetDisplay ||
        prefixedPrev === targetDisplay ||
        (sectionPrefix === entry.repositoryRelativePath &&
          (diffName === targetRaw || diffPrev === targetRaw))
      ) {
        return fileDiff;
      }
    }
  }
  return null;
}

function inlineDiffHeightPx(fileDiff: FileDiffMetadata): number {
  return Math.min(
    360,
    Math.max(72, (fileDiff.unifiedLineCount + fileDiff.hunks.length * 2) * 20 + 24),
  );
}

function InlineFileDiffViewer({
  id,
  fileDiff,
  diffThemeName,
}: {
  readonly id: string;
  readonly fileDiff: FileDiffMetadata;
  readonly diffThemeName: ReturnType<typeof useDiffThemeName>;
}) {
  return (
    <T3StyledDiffCodeView
      className="min-h-0 overflow-auto"
      style={{ height: `${inlineDiffHeightPx(fileDiff)}px` }}
      items={[
        {
          id,
          type: "diff",
          fileDiff,
        },
      ]}
      options={{
        theme: diffThemeName,
        diffStyle: "unified",
        diffIndicators: "bars",
        overflow: "scroll",
        disableFileHeader: true,
        expandUnchanged: false,
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
      }}
    />
  );
}

function TurnChangedFilesExpandedBody({
  threadRef,
  turnKey,
  summary,
  entries,
  totalCount,
  onOpenDiff,
  onOpenFileDiff,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly turnKey: string;
  readonly summary: TurnDiffSummary;
  readonly entries: ReadonlyArray<ChangedFileEntry>;
  readonly totalCount: number;
  readonly onOpenDiff?: () => void;
  readonly onOpenFileDiff?: (relativePath: string) => void;
}) {
  const gt = useGT();
  const expandedFiles = useTurnChangedFilesUiStore((s) => s.expandedFiles);
  const toggleFile = useTurnChangedFilesUiStore((s) => s.toggleFile);
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);

  const hasAnyExpandedFile = entries.some((entry) => expandedFiles[`${turnKey}:${entry.key}`]);

  const fromTurnCount = Math.max(0, summary.checkpointTurnCount - 1);
  const checkpointDiff = useCheckpointDiff(
    {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      fromTurnCount,
      toTurnCount: summary.checkpointTurnCount,
      ignoreWhitespace: false,
      cacheScope: `workspace-turn:${summary.runId}`,
    },
    { enabled: hasAnyExpandedFile },
  );

  const parsedSections: Array<{
    readonly relativePath: string;
    readonly files: ReadonlyArray<FileDiffMetadata>;
  }> = [];
  if (hasAnyExpandedFile && checkpointDiff.data) {
    for (const section of turnDiffSections(checkpointDiff.data, "")) {
      const rendered = getRenderablePatch(
        section.diff,
        `workspace-turn:${summary.runId}:${section.key}:${resolvedTheme}`,
      );
      if (rendered?.kind === "files") {
        parsedSections.push({
          relativePath: section.relativePath,
          files: rendered.files,
        });
      }
    }
  }

  const openTurnDiff = (filePath?: string) => {
    selectTurnInDiffPanel(threadRef, summary.runId, filePath);
    onOpenDiff?.();
  };

  const hiddenCount = Math.max(0, totalCount - entries.length);

  return (
    <div className="divide-y divide-border/40 border-t border-border/50">
      {entries.map((entry) => {
        const fileKey = `${turnKey}:${entry.key}`;
        const isFileExpanded = Boolean(expandedFiles[fileKey]);
        const { name, dir } = splitFilePath(entry.displayPath);
        const badge = formatFileKindBadge(entry.kind);
        const matchedDiff = isFileExpanded
          ? matchFileDiffFromSections(parsedSections, entry)
          : null;

        return (
          <div key={entry.key} data-turn-changed-file={entry.displayPath}>
            <div className="group/file flex items-center gap-1 pr-1.5 transition-colors hover:bg-accent/40">
              <button
                type="button"
                aria-expanded={isFileExpanded}
                onClick={() => toggleFile(fileKey)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1.5 pl-2.5 pr-1 text-left text-xs"
              >
                {isFileExpanded ? (
                  <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                )}
                <span
                  className={cn(
                    "w-3 shrink-0 text-center font-mono text-3xs font-semibold",
                    badge.className,
                  )}
                >
                  {badge.label}
                </span>
                <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate font-mono text-2xs">
                  <span className="shrink-0 font-medium text-foreground">{name}</span>
                  {dir ? (
                    <span className="truncate text-3xs text-muted-foreground">{dir}</span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
                  {entry.additions > 0 ? (
                    <span className="text-diff-addition-foreground">+{entry.additions}</span>
                  ) : null}
                  {entry.deletions > 0 ? (
                    <span className="text-diff-deletion-foreground">-{entry.deletions}</span>
                  ) : null}
                </span>
              </button>

              {onOpenFileDiff ? (
                <button
                  type="button"
                  onClick={() => onOpenFileDiff(entry.displayPath)}
                  aria-label={gt`Open ${{ path: entry.displayPath }} diff in tab`}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-60 transition hover:bg-accent hover:text-foreground group-hover/file:opacity-100"
                >
                  <ArrowUpRightIcon className="size-3" />
                </button>
              ) : null}
            </div>

            {isFileExpanded ? (
              <div className="border-t border-border/40 bg-background/85">
                {checkpointDiff.isPending && !checkpointDiff.data ? (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-muted-foreground">
                    <Loader2Icon className="size-3.5 animate-spin" />
                    <span>
                      <T>Loading diff...</T>
                    </span>
                  </div>
                ) : matchedDiff ? (
                  <InlineFileDiffViewer
                    id={`${summary.runId}:${entry.key}`}
                    fileDiff={matchedDiff}
                    diffThemeName={diffThemeName}
                  />
                ) : (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      <T>Inline diff unavailable for this file.</T>
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onOpenFileDiff
                          ? onOpenFileDiff(entry.displayPath)
                          : openTurnDiff(entry.displayPath)
                      }
                      className="cursor-pointer rounded border border-border px-2 py-0.5 text-2xs font-medium text-foreground transition hover:bg-accent"
                    >
                      <T>Open diff</T>
                    </button>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}

      {hiddenCount > 0 ? (
        <div className="flex items-center justify-between px-3 py-1.5 text-2xs text-muted-foreground">
          <span>
            {hiddenCount === 1 ? (
              <T>
                +<Var>{hiddenCount}</Var> more file
              </T>
            ) : (
              <T>
                +<Var>{hiddenCount}</Var> more files
              </T>
            )}
          </span>
          {onOpenDiff ? (
            <button
              type="button"
              onClick={() => openTurnDiff()}
              className="cursor-pointer font-medium text-foreground underline-offset-2 hover:underline"
            >
              <T>Open full turn diff</T>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function WorkspaceTurnChangedFiles({
  threadRef,
  summary,
  onOpenDiff,
  onOpenFileDiff,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly summary: TurnDiffSummary;
  readonly onOpenDiff?: () => void;
  readonly onOpenFileDiff?: (relativePath: string) => void;
}) {
  const gt = useGT();
  const turnKey = `${scopedThreadKey(threadRef)}:${summary.runId}`;
  const isExpanded = useTurnChangedFilesUiStore((s) => Boolean(s.expandedTurns[turnKey]));
  const toggleTurn = useTurnChangedFilesUiStore((s) => s.toggleTurn);

  if (!turnHasChanges(summary)) return null;

  const { entries, totalCount, totalAdditions, totalDeletions } = buildChangedFileEntries(summary);
  if (totalCount === 0) return null;

  return (
    <div
      className="mt-2.5 overflow-hidden rounded-lg border border-border/60 bg-card/35"
      data-workspace-turn-files={summary.runId}
    >
      <div className="flex items-center gap-1 pr-1.5">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => toggleTurn(turnKey)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/40"
        >
          {isExpanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">
            {totalCount === 1 ? (
              <T>
                <Var>{totalCount}</Var> file changed
              </T>
            ) : (
              <T>
                <Var>{totalCount}</Var> files changed
              </T>
            )}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
            {totalAdditions > 0 ? (
              <span className="text-diff-addition-foreground">+{totalAdditions}</span>
            ) : null}
            {totalDeletions > 0 ? (
              <span className="text-diff-deletion-foreground">-{totalDeletions}</span>
            ) : null}
          </span>
        </button>

        {onOpenDiff ? (
          <button
            type="button"
            onClick={() => {
              selectTurnInDiffPanel(threadRef, summary.runId);
              onOpenDiff();
            }}
            aria-label={gt`Open turn changes in Diff tab`}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <span>
              <T>Diff</T>
            </span>
            <ArrowUpRightIcon className="size-3" />
          </button>
        ) : null}
      </div>

      {isExpanded ? (
        <TurnChangedFilesExpandedBody
          threadRef={threadRef}
          turnKey={turnKey}
          summary={summary}
          entries={entries}
          totalCount={totalCount}
          {...(onOpenDiff ? { onOpenDiff } : {})}
          {...(onOpenFileDiff ? { onOpenFileDiff } : {})}
        />
      ) : null}
    </div>
  );
}

function WorkingChangedFileDiffBody({
  threadRef,
  cwd,
  file,
  source,
  revisionKey,
  diffThemeName,
  onOpenDiff,
  onOpenFileDiff,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly file: ReviewDiffFileStat;
  readonly source: ReviewDiffPreviewSource;
  readonly revisionKey: string;
  readonly diffThemeName: ReturnType<typeof useDiffThemeName>;
  readonly onOpenDiff?: () => void;
  readonly onOpenFileDiff?: (relativePath: string) => void;
}) {
  const [state, setState] = useState<{
    readonly loadedPath: string | null;
    readonly loadedRevision: string | null;
    readonly fileDiff: FileDiffMetadata | null;
  }>({ loadedPath: null, loadedRevision: null, fileDiff: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches working-tree file contents from the server when expanded or mutated
  useEffect(() => {
    let cancelled = false;
    void loadWorkingTreeFileDiffContents({
      environmentId: threadRef.environmentId,
      cwd,
      file,
      baseRef: source.baseRef,
      headRef: source.headRef,
    })
      .then((res) => {
        if (cancelled) return;
        const parsed = res
          ? parseDiffFromFile(
              { name: res.oldPath, contents: res.oldContents },
              { name: res.newPath, contents: res.newContents },
            )
          : null;
        setState({ loadedPath: file.path, loadedRevision: revisionKey, fileDiff: parsed });
      })
      .catch(() => {
        if (cancelled) return;
        setState({ loadedPath: file.path, loadedRevision: revisionKey, fileDiff: null });
      });
    return () => {
      cancelled = true;
    };
  }, [threadRef.environmentId, cwd, file, source.baseRef, source.headRef, revisionKey]);

  const normalizedPath = normalizePath(file.path);
  const currentDiff = state.loadedPath === file.path ? state.fileDiff : null;
  const isInitialLoad =
    (state.loadedPath !== file.path || state.loadedRevision === null) && currentDiff === null;

  if (isInitialLoad) {
    return (
      <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" />
        <span>
          <T>Loading diff...</T>
        </span>
      </div>
    );
  }

  if (currentDiff) {
    return (
      <InlineFileDiffViewer
        id={`working:${normalizedPath}:${revisionKey}`}
        fileDiff={currentDiff}
        diffThemeName={diffThemeName}
      />
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
      <span>
        <T>Inline diff unavailable for this file.</T>
      </span>
      <button
        type="button"
        onClick={() => {
          if (onOpenFileDiff) {
            onOpenFileDiff(normalizedPath);
          } else {
            selectWorkingTreeInDiffPanel(threadRef);
            onOpenDiff?.();
          }
        }}
        className="cursor-pointer rounded border border-border px-2 py-0.5 text-2xs font-medium text-foreground transition hover:bg-accent"
      >
        <T>Open diff</T>
      </button>
    </div>
  );
}

export function WorkspaceWorkingChangedFiles({
  threadRef,
  cwd,
  onOpenDiff,
  onOpenFileDiff,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
  readonly onOpenDiff?: () => void;
  readonly onOpenFileDiff?: (relativePath: string) => void;
}) {
  const gt = useGT();
  const workingKey = `${scopedThreadKey(threadRef)}:working`;
  const isExpanded = useTurnChangedFilesUiStore((s) => Boolean(s.expandedTurns[workingKey]));
  const expandedFiles = useTurnChangedFilesUiStore((s) => s.expandedFiles);
  const toggleTurn = useTurnChangedFilesUiStore((s) => s.toggleTurn);
  const toggleFile = useTurnChangedFilesUiStore((s) => s.toggleFile);
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);

  const { source, workspaceMutationId } = useWorkspaceWorkingTreePreview({
    threadRef,
    cwd,
    enabled: Boolean(cwd),
  });

  const files = source?.files ?? [];
  if (!cwd || !source || files.length === 0) return null;

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  const revisionKey = `${source.diffHash}:${workspaceMutationId ?? ""}`;

  return (
    <div
      className="mt-2.5 overflow-hidden rounded-lg border border-border/60 bg-card/35"
      data-workspace-working-files="true"
    >
      <div className="flex items-center gap-1 pr-1.5">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => toggleTurn(workingKey)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/40"
        >
          {isExpanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">
            {files.length === 1 ? (
              <T>
                <Var>{files.length}</Var> file changed
              </T>
            ) : (
              <T>
                <Var>{files.length}</Var> files changed
              </T>
            )}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
            {totalAdditions > 0 ? (
              <span className="text-diff-addition-foreground">+{totalAdditions}</span>
            ) : null}
            {totalDeletions > 0 ? (
              <span className="text-diff-deletion-foreground">-{totalDeletions}</span>
            ) : null}
          </span>
        </button>

        {onOpenDiff ? (
          <button
            type="button"
            onClick={() => {
              selectWorkingTreeInDiffPanel(threadRef);
              onOpenDiff();
            }}
            aria-label={gt`Open turn changes in Diff tab`}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <span>
              <T>Diff</T>
            </span>
            <ArrowUpRightIcon className="size-3" />
          </button>
        ) : null}
      </div>

      {isExpanded ? (
        <div className="divide-y divide-border/40 border-t border-border/50">
          {files.map((file) => {
            const displayPath = normalizePath(file.path);
            const fileKey = `${workingKey}:${displayPath}`;
            const isFileExpanded = Boolean(expandedFiles[fileKey]);
            const { name, dir } = splitFilePath(displayPath);
            const badge = formatFileKindBadge(file.changeType ?? "change");

            return (
              <div key={displayPath} data-turn-changed-file={displayPath}>
                <div className="group/file flex items-center gap-1 pr-1.5 transition-colors hover:bg-accent/40">
                  <button
                    type="button"
                    aria-expanded={isFileExpanded}
                    onClick={() => toggleFile(fileKey)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1.5 pl-2.5 pr-1 text-left text-xs"
                  >
                    {isFileExpanded ? (
                      <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                    )}
                    <span
                      className={cn(
                        "w-3 shrink-0 text-center font-mono text-3xs font-semibold",
                        badge.className,
                      )}
                    >
                      {badge.label}
                    </span>
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate font-mono text-2xs">
                      <span className="shrink-0 font-medium text-foreground">{name}</span>
                      {dir ? (
                        <span className="truncate text-3xs text-muted-foreground">{dir}</span>
                      ) : null}
                    </span>
                    <span className="flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
                      {file.additions > 0 ? (
                        <span className="text-diff-addition-foreground">+{file.additions}</span>
                      ) : null}
                      {file.deletions > 0 ? (
                        <span className="text-diff-deletion-foreground">-{file.deletions}</span>
                      ) : null}
                    </span>
                  </button>

                  {onOpenFileDiff ? (
                    <button
                      type="button"
                      onClick={() => onOpenFileDiff(displayPath)}
                      aria-label={gt`Open ${{ path: displayPath }} diff in tab`}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-60 transition hover:bg-accent hover:text-foreground group-hover/file:opacity-100"
                    >
                      <ArrowUpRightIcon className="size-3" />
                    </button>
                  ) : null}
                </div>

                {isFileExpanded ? (
                  <div className="border-t border-border/40 bg-background/85">
                    <WorkingChangedFileDiffBody
                      threadRef={threadRef}
                      cwd={cwd}
                      file={file}
                      source={source}
                      revisionKey={revisionKey}
                      diffThemeName={diffThemeName}
                      {...(onOpenDiff ? { onOpenDiff } : {})}
                      {...(onOpenFileDiff ? { onOpenFileDiff } : {})}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
