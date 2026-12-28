import {
  hydratePartialDiff,
  parseDiffFromFile,
  wrapCoreCSS,
  type FileDiffContentsLoader,
  type FileDiffMetadata,
  type Hunk,
  type SelectedLineRange,
} from "@pierre/diffs";
import type { GitHistoryFile, GitHistoryFileContents } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { getRenderablePatch, resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { gitHistory } from "~/state/gitHistory";
import { useEnvironmentQuery } from "~/state/query";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { useCodeViewFileReveal } from "../diffs/useCodeViewFileReveal";
import { DiffViewerToolbar } from "./DiffViewerToolbar";
import { HistoryNotice } from "./HistoryControls";
import type { HistoryTarget } from "./windows";

const CROSS_DOCUMENT_CORE_CSS = wrapCoreCSS();

function restoreDiffStyles(
  node: HTMLElement,
  _instance: unknown,
  phase: "mount" | "update" | "unmount",
) {
  if (phase === "unmount" || node.ownerDocument === document) return;
  const shadow = node.shadowRoot;
  if (!shadow || shadow.querySelector("[data-history-core]")) return;
  const style = node.ownerDocument.createElement("style");
  style.dataset.historyCore = "";
  style.textContent = CROSS_DOCUMENT_CORE_CSS;
  shadow.prepend(style);
}

export interface GitDiffSource {
  readonly target: HistoryTarget;
  readonly path: string;
  readonly oldPath?: string | null | undefined;
  readonly status?: string | undefined;
  readonly revision?: string | undefined;
  readonly parent?: string | null | undefined;
  readonly workingTree?: boolean | undefined;
  readonly stashRef?: string | undefined;
}

interface GitDiffViewerProps {
  readonly source: GitDiffSource;
  readonly files?: readonly GitHistoryFile[] | undefined;
  readonly truncatedFiles?: boolean | undefined;
  readonly onSelectFile?: ((path: string) => void) | undefined;
  readonly onPopOut?: (() => void) | undefined;
  readonly headerLeading?: ReactNode;
  readonly headerTrailing?: ReactNode;
}

function hunkRange(hunk: Hunk): SelectedLineRange {
  if (hunk.additionCount > 0) {
    return { start: hunk.additionStart, end: hunk.additionStart, side: "additions" };
  }
  const line = Math.max(1, hunk.deletionStart);
  return { start: line, end: line, side: "deletions" };
}

function buildFullFileDiff(
  patchFiles: readonly FileDiffMetadata[],
  contents: GitHistoryFileContents | null,
  oldPath: string,
  newPath: string,
  cacheKey: string,
  ignoreWhitespace: boolean,
): FileDiffMetadata | null {
  const basePatchFile = patchFiles[0] ?? null;
  if (ignoreWhitespace) return basePatchFile;
  if (!contents || contents.isBinary || contents.truncated) return basePatchFile;

  const oldFile = {
    name: oldPath,
    contents: contents.oldContents,
    cacheKey: `${cacheKey}:old:${oldPath}`,
  };
  const newFile = {
    name: newPath,
    contents: contents.newContents,
    cacheKey: `${cacheKey}:new:${newPath}`,
  };

  if (basePatchFile && basePatchFile.isPartial && !ignoreWhitespace) {
    if (basePatchFile.type === "change" || basePatchFile.type === "rename-changed") {
      try {
        return hydratePartialDiff("clone", basePatchFile, { oldFile, newFile });
      } catch {
        // Fall back to full-file diff generation when patch context diverges.
      }
    }
    if (basePatchFile.type === "rename-pure") {
      try {
        return hydratePartialDiff("clone", basePatchFile, { oldFile: null, newFile });
      } catch {
        // Fall back to full-file diff generation.
      }
    }
  }

  if (basePatchFile && !basePatchFile.isPartial) return basePatchFile;

  try {
    return parseDiffFromFile(oldFile, newFile);
  } catch {
    return basePatchFile;
  }
}

function useDiffViewerQueries(
  source: GitDiffSource,
  ignoreWhitespace: boolean,
  expandUnchanged: boolean,
) {
  const { target, path, oldPath, status, revision, parent, workingTree, stashRef } = source;
  const scopeKey = JSON.stringify([
    target.environmentId,
    target.cwd,
    revision ?? null,
    parent ?? null,
    workingTree ?? false,
    stashRef ?? null,
    path,
  ]);
  const diffQuery = useEnvironmentQuery(
    gitHistory.diff({
      environmentId: target.environmentId,
      input: {
        cwd: target.cwd,
        path,
        ...(revision !== undefined ? { revision } : {}),
        ...(parent ? { parent } : {}),
        ...(workingTree ? { workingTree: true } : {}),
        ...(stashRef ? { stashRef } : {}),
        ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
      },
    }),
  );
  const hasFileContentsAtom = typeof gitHistory.fileContents === "function";
  const contentsQuery = useEnvironmentQuery(
    hasFileContentsAtom
      ? gitHistory.fileContents({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            path,
            ...(oldPath !== undefined ? { oldPath } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(revision !== undefined ? { revision } : {}),
            ...(parent ? { parent } : {}),
            ...(workingTree ? { workingTree: true } : {}),
            ...(stashRef ? { stashRef } : {}),
          },
        })
      : null,
  );
  const contents = contentsQuery.data;
  const hasFullContents = contents !== null && !contents.isBinary && !contents.truncated;
  const parsed = getRenderablePatch(diffQuery.data?.patch, `git-history:${scopeKey}`, {
    ignoreWhitespace,
    compactPartialHunkOffsets: !expandUnchanged || !hasFullContents,
  });
  const rawPatchFiles = parsed?.kind === "files" ? parsed.files : [];
  const effectiveOldPath = oldPath ?? rawPatchFiles[0]?.prevName ?? path;
  const fullDiff = buildFullFileDiff(
    rawPatchFiles,
    contents,
    effectiveOldPath,
    path,
    scopeKey,
    ignoreWhitespace,
  );
  return {
    scopeKey,
    diffQuery,
    contentsQuery,
    hasFileContentsAtom,
    contents,
    hasFullContents,
    parsed,
    effectiveOldPath,
    fullDiff,
  };
}

export function GitDiffViewer({
  source,
  files,
  truncatedFiles,
  onSelectFile,
  onPopOut,
  headerLeading,
  headerTrailing,
}: GitDiffViewerProps) {
  const gt = useGT();
  const resolvedTheme = useRenderedAppearance();
  const [expandUnchanged, setExpandUnchanged] = useState(true);
  const [diffStyle, setDiffStyle] = useState<"split" | "unified">("split");
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [softWrap, setSoftWrap] = useState(false);
  const [hunkState, setHunkState] = useState<{ scope: string; index: number }>({
    scope: "",
    index: 0,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const initialScrolledKeyRef = useRef<string | null>(null);
  const reveal = useCodeViewFileReveal();

  const {
    scopeKey,
    diffQuery,
    contentsQuery,
    hasFileContentsAtom,
    contents,
    hasFullContents,
    parsed,
    effectiveOldPath,
    fullDiff,
  } = useDiffViewerQueries(source, ignoreWhitespace, expandUnchanged);

  const currentHunkIndex = hunkState.scope === scopeKey ? hunkState.index : 0;
  // CodeView throws when asked to expand a partial diff it has no contents to load.
  const effectiveExpandUnchanged = expandUnchanged && hasFullContents;
  const itemId = `${scopeKey}:${ignoreWhitespace ? "nw" : "ws"}`;
  const hunks = fullDiff?.hunks ?? [];

  const jumpToHunk = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(hunks.length - 1, nextIndex));
    const hunk = hunks[clamped];
    if (!hunk) return;
    setHunkState({ scope: scopeKey, index: clamped });
    reveal.request(itemId, hunkRange(hunk));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-scrolls the full-file diff viewer to the first changed hunk when a file first loads
  useEffect(() => {
    if (!fullDiff || hunks.length === 0) return;
    if (hasFileContentsAtom && contentsQuery.isPending) return;
    const autoScrollKey = `${itemId}:${fullDiff.isPartial ? "partial" : "full"}`;
    if (initialScrolledKeyRef.current === autoScrollKey) return;
    initialScrolledKeyRef.current = autoScrollKey;
    const first = hunks[0];
    if (first) reveal.request(itemId, hunkRange(first));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds F7 and Shift+F7 hunk jump shortcuts on the owning window document
  useEffect(() => {
    const node = rootRef.current;
    const win = node?.ownerDocument.defaultView;
    if (!node || !win || hunks.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F7" || event.altKey || event.ctrlKey || event.metaKey) return;
      const active = node.ownerDocument.activeElement;
      if (
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable) &&
        !node.contains(active)
      ) {
        return;
      }
      event.preventDefault();
      jumpToHunk(
        event.shiftKey
          ? Math.max(0, currentHunkIndex - 1)
          : Math.min(hunks.length - 1, currentHunkIndex + 1),
      );
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener("keydown", onKeyDown);
  });

  const loadDiffFiles: FileDiffContentsLoader | undefined =
    contents && hasFullContents
      ? async (fileDiff) => ({
          oldFile:
            fileDiff.type === "rename-pure"
              ? null
              : {
                  name: effectiveOldPath,
                  contents: contents.oldContents,
                  cacheKey: `${scopeKey}:old:${effectiveOldPath}`,
                },
          newFile: {
            name: source.path,
            contents: contents.newContents,
            cacheKey: `${scopeKey}:new:${source.path}`,
          },
        })
      : undefined;

  const fileIndex = files ? files.findIndex((item) => item.path === source.path) : -1;

  return (
    <div ref={rootRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <DiffViewerToolbar
        headerLeading={headerLeading}
        headerTrailing={headerTrailing}
        path={source.path}
        oldPath={source.oldPath ?? null}
        hunkIndex={currentHunkIndex}
        hunkCount={hunks.length}
        onPrevHunk={() => jumpToHunk(currentHunkIndex - 1)}
        onNextHunk={() => jumpToHunk(currentHunkIndex + 1)}
        fileIndex={fileIndex}
        fileCount={files?.length ?? 0}
        truncatedFiles={Boolean(truncatedFiles)}
        onPrevFile={
          files && onSelectFile && fileIndex > 0
            ? () => onSelectFile(files[fileIndex - 1]!.path)
            : undefined
        }
        onNextFile={
          files && onSelectFile && fileIndex >= 0 && fileIndex + 1 < files.length
            ? () => onSelectFile(files[fileIndex + 1]!.path)
            : undefined
        }
        expandUnchanged={effectiveExpandUnchanged}
        canExpandUnchanged={hasFullContents}
        onToggleExpandUnchanged={() => setExpandUnchanged((prev) => !prev)}
        diffStyle={diffStyle}
        onToggleDiffStyle={() => setDiffStyle((prev) => (prev === "split" ? "unified" : "split"))}
        ignoreWhitespace={ignoreWhitespace}
        onToggleIgnoreWhitespace={() => setIgnoreWhitespace((prev) => !prev)}
        softWrap={softWrap}
        onToggleSoftWrap={() => setSoftWrap((prev) => !prev)}
        onPopOut={onPopOut}
      />

      {contentsQuery.error && !diffQuery.error ? (
        <HistoryNotice message={contentsQuery.error} retry={contentsQuery.refresh} />
      ) : null}
      {contents?.truncated ? (
        <div className="border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {gt("File exceeds 2 MB. Showing changed hunks only to keep scrolling responsive.")}
        </div>
      ) : null}

      <div
        className="min-h-0 flex-1 overflow-hidden"
        onWheel={() => reveal.cancel()}
        onPointerDown={() => reveal.cancel()}
      >
        <DiffSurfaceBody
          diffQuery={diffQuery}
          contentsPending={hasFileContentsAtom && contentsQuery.isPending}
          isBinary={Boolean(contents?.isBinary)}
          parsed={parsed}
          fullDiff={fullDiff}
          itemId={itemId}
          resolvedTheme={resolvedTheme}
          diffStyle={diffStyle}
          softWrap={softWrap}
          expandUnchanged={effectiveExpandUnchanged}
          loadDiffFiles={loadDiffFiles}
          viewerRef={reveal.attach}
          onFlush={() => reveal.flush()}
        />
      </div>
    </div>
  );
}

function DiffSurfaceBody(props: {
  readonly diffQuery: {
    readonly error: string | null;
    readonly data: { readonly patch: string; readonly truncated: boolean } | null;
    readonly isPending: boolean;
    readonly refresh: () => void;
  };
  readonly contentsPending: boolean;
  readonly isBinary: boolean;
  readonly parsed: ReturnType<typeof getRenderablePatch>;
  readonly fullDiff: FileDiffMetadata | null;
  readonly itemId: string;
  readonly resolvedTheme: "light" | "dark";
  readonly diffStyle: "split" | "unified";
  readonly softWrap: boolean;
  readonly expandUnchanged: boolean;
  readonly loadDiffFiles: FileDiffContentsLoader | undefined;
  readonly viewerRef: Parameters<typeof StyledDiffCodeView>[0]["viewerRef"];
  readonly onFlush: () => void;
}) {
  const gt = useGT();
  const { diffQuery } = props;
  if (diffQuery.error) {
    return <HistoryNotice message={diffQuery.error} retry={diffQuery.refresh} />;
  }
  if ((!diffQuery.data && diffQuery.isPending) || (props.contentsPending && !diffQuery.data)) {
    return <HistoryNotice message={gt("Loading diff…")} />;
  }
  if (
    props.isBinary ||
    diffQuery.data?.patch.includes("Binary files ") ||
    diffQuery.data?.patch.includes("GIT binary patch")
  ) {
    return <HistoryNotice message={gt("Binary file. Text diff is unavailable.")} />;
  }
  if (diffQuery.data?.truncated && !props.fullDiff) {
    return (
      <HistoryNotice
        message={gt(
          "This diff exceeds the preview limit. Open the repository in your editor to inspect the complete file.",
        )}
      />
    );
  }
  if (props.parsed?.kind === "raw" && !props.fullDiff) {
    return (
      <div className="h-full overflow-auto">
        <HistoryNotice message={props.parsed.reason} />
        <pre className="whitespace-pre-wrap p-3 font-mono text-xs">{props.parsed.text}</pre>
      </div>
    );
  }
  if (!props.fullDiff) {
    return <HistoryNotice message={gt("No text diff is available for this file.")} />;
  }
  return (
    <StyledDiffCodeView
      {...(props.viewerRef ? { viewerRef: props.viewerRef } : {})}
      className="h-full"
      items={[{ type: "diff" as const, id: props.itemId, fileDiff: props.fullDiff }]}
      options={{
        theme: resolveDiffThemeName(props.resolvedTheme),
        themeType: props.resolvedTheme,
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
        diffStyle: props.diffStyle,
        overflow: props.softWrap ? "wrap" : "scroll",
        expandUnchanged: props.expandUnchanged,
        ...(props.loadDiffFiles ? { loadDiffFiles: props.loadDiffFiles } : {}),
        onPostRender: (node, instance, phase) => {
          restoreDiffStyles(node, instance, phase);
          props.onFlush();
        },
      }}
    />
  );
}
