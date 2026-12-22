import type {
  GitHistoryDetail,
  GitHistoryFile,
  GitHistoryRef,
  GitHistoryRepository,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderTreeIcon,
  ListIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { clipboardNavigator } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  buildChangedFileTree,
  collectAllFolderIds,
  gitFileStatusMeta,
  stripRefPrefix,
  type FileTreeNode,
} from "./fileTreeModel";
import { formatGitExactSecondTimestamp } from "./gitTimestamp";
import { HistoryNotice, HistorySelect } from "./HistoryControls";
import { ResizableSplit } from "./ResizableSplit";

interface CommitChangesPaneProps {
  readonly repository: GitHistoryRepository;
  readonly container: HTMLElement;
  readonly selectedRevision: string | null;
  readonly detail: GitHistoryDetail | null;
  readonly detailPending: boolean;
  readonly detailError: string | null;
  readonly onRetryDetail: () => void;
  readonly compareWithLocalFiles: readonly GitHistoryFile[] | null;
  readonly onExitCompareWithLocal: () => void;
  readonly selectedPath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
  readonly onSelectCommit: (sha: string, parent?: string) => void;
}

export function CommitChangesPane(props: CommitChangesPaneProps) {
  const gt = useGT();
  const [groupByDir, setGroupByDir] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());

  if (!props.selectedRevision) {
    return (
      <aside
        aria-label={gt("Commit details")}
        className="flex h-full min-h-0 w-full flex-col border-s bg-background"
      >
        <HistoryNotice message={gt("Select a commit to read its message and changes.")} />
      </aside>
    );
  }

  const activeFiles = props.compareWithLocalFiles ?? props.detail?.files ?? [];
  const treeNodes = buildChangedFileTree(activeFiles);

  const toggleDir = (id: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <aside
      aria-label={gt("Commit details")}
      className="flex h-full min-h-0 w-full flex-col border-s bg-background"
    >
      <ResizableSplit
        storageKey="t3code:git-log:changes-details-ratio"
        direction="vertical"
        defaultRatio={0.54}
        minRatio={0.22}
        maxRatio={0.78}
        dividerLabel={gt("Resize changed files and commit details")}
        first={
          <ChangedFilesSection
            detail={props.detail}
            detailPending={props.detailPending}
            detailError={props.detailError}
            onRetryDetail={props.onRetryDetail}
            files={activeFiles}
            treeNodes={treeNodes}
            compareWithLocal={props.compareWithLocalFiles !== null}
            onExitCompareWithLocal={props.onExitCompareWithLocal}
            groupByDir={groupByDir}
            onToggleGroupByDir={() => setGroupByDir((prev) => !prev)}
            collapsedDirs={collapsedDirs}
            onToggleDir={toggleDir}
            onExpandAll={() => setCollapsedDirs(new Set())}
            onCollapseAll={() => setCollapsedDirs(new Set(collectAllFolderIds(treeNodes)))}
            selectedPath={props.selectedPath}
            onSelectFile={props.onSelectFile}
            onPopOutFile={props.onPopOutFile}
          />
        }
        second={
          <CommitMetadataSection
            repository={props.repository}
            container={props.container}
            detail={props.detail}
            detailPending={props.detailPending}
            selectedRevision={props.selectedRevision}
            onSelectCommit={props.onSelectCommit}
          />
        }
      />
    </aside>
  );
}

function ChangedFilesSection(props: {
  readonly detail: GitHistoryDetail | null;
  readonly detailPending: boolean;
  readonly detailError: string | null;
  readonly onRetryDetail: () => void;
  readonly files: readonly GitHistoryFile[];
  readonly treeNodes: readonly FileTreeNode[];
  readonly compareWithLocal: boolean;
  readonly onExitCompareWithLocal: () => void;
  readonly groupByDir: boolean;
  readonly onToggleGroupByDir: () => void;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly onToggleDir: (id: string) => void;
  readonly onExpandAll: () => void;
  readonly onCollapseAll: () => void;
  readonly selectedPath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-1 border-b px-2.5 py-1.5 text-xs">
        <span className="truncate font-semibold">
          {props.compareWithLocal
            ? gt("Compared with Local ({count})", { count: props.files.length })
            : gt("Changed Files ({count})", { count: props.files.length })}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant={props.groupByDir ? "secondary" : "ghost"}
                aria-label={props.groupByDir ? gt("Group by Directory") : gt("Flat List")}
                aria-pressed={props.groupByDir}
                onClick={props.onToggleGroupByDir}
              />
            }
            label={props.groupByDir ? gt("Switch to Flat List") : gt("Group by Directory")}
          >
            {props.groupByDir ? <FolderTreeIcon aria-hidden /> : <ListIcon aria-hidden />}
          </SharedTooltipTrigger>
          {props.groupByDir ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Expand All")}
                    onClick={props.onExpandAll}
                  />
                }
                label={gt("Expand All")}
              >
                <ChevronsUpDownIcon aria-hidden />
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Collapse All")}
                    onClick={props.onCollapseAll}
                  />
                }
                label={gt("Collapse All")}
              >
                <ChevronsDownUpIcon aria-hidden />
              </SharedTooltipTrigger>
            </>
          ) : null}
          {props.selectedPath ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Open in Separate Window")}
                  onClick={() => props.onPopOutFile(props.selectedPath!)}
                />
              }
              label={gt("Open in Separate Window")}
            >
              <ExternalLinkIcon aria-hidden />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      </div>

      {props.compareWithLocal ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-primary/10 px-2.5 py-1 text-xs">
          <span className="truncate font-medium">
            {gt("Comparing selected commit with working tree")}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Exit Compare")}
            onClick={props.onExitCompareWithLocal}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto py-1">
        {props.detailError ? (
          <HistoryNotice message={props.detailError} retry={props.onRetryDetail} />
        ) : props.detailPending && !props.detail ? (
          <HistoryNotice message={gt("Loading commit…")} />
        ) : props.detail?.comparisonUnavailable && !props.compareWithLocal ? (
          <HistoryNotice
            message={gt(
              "The parent commit is missing from this clone. Commit details remain available; file comparison is unavailable.",
            )}
          />
        ) : props.files.length === 0 ? (
          <HistoryNotice message={gt("No file changes against this comparison.")} />
        ) : props.groupByDir ? (
          props.treeNodes.map((node) => (
            <ChangedFileTreeRow
              key={node.id}
              node={node}
              depth={0}
              collapsedDirs={props.collapsedDirs}
              onToggleDir={props.onToggleDir}
              selectedPath={props.selectedPath}
              onSelectFile={props.onSelectFile}
              onPopOutFile={props.onPopOutFile}
            />
          ))
        ) : (
          props.files.map((file) => (
            <FlatChangedFileRow
              key={file.path}
              file={file}
              selected={props.selectedPath === file.path}
              onSelectFile={props.onSelectFile}
              onPopOutFile={props.onPopOutFile}
            />
          ))
        )}
      </div>
    </div>
  );
}

function ChangedFileTreeRow(props: {
  readonly node: FileTreeNode;
  readonly depth: number;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly onToggleDir: (id: string) => void;
  readonly selectedPath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
}) {
  const { node, depth } = props;
  const indent = `${depth * 14 + 8}px`;
  if (node.kind === "folder") {
    const collapsed = props.collapsedDirs.has(node.id);
    return (
      <div>
        <button
          type="button"
          style={{ paddingInlineStart: indent }}
          aria-expanded={!collapsed}
          onClick={() => props.onToggleDir(node.id)}
          className="flex w-full items-center gap-1.5 pe-2.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon size={12} aria-hidden />
          ) : (
            <ChevronDownIcon size={12} aria-hidden />
          )}
          <FolderIcon size={12} className="shrink-0" aria-hidden />
          <span dir="ltr" className="truncate">
            {node.label}
          </span>
        </button>
        {!collapsed
          ? node.children.map((child) => (
              <ChangedFileTreeRow key={child.id} {...props} node={child} depth={depth + 1} />
            ))
          : null}
      </div>
    );
  }

  const meta = gitFileStatusMeta(node.file.status);
  return (
    <button
      type="button"
      style={{ paddingInlineStart: indent }}
      aria-pressed={props.selectedPath === node.file.path}
      onClick={() => props.onSelectFile(node.file.path)}
      onDoubleClick={() => props.onPopOutFile(node.file.path)}
      className="flex w-full items-center gap-2 pe-2.5 py-1 text-left text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
    >
      <span className={cn("w-4 shrink-0 font-mono text-2xs font-semibold", meta.className)}>
        {meta.code}
      </span>
      <span dir="ltr" className="min-w-0 flex-1 truncate">
        {node.file.oldPath ? (
          <span className="text-muted-foreground">{`${node.file.oldPath} → `}</span>
        ) : null}
        <span className="text-foreground">{node.name}</span>
      </span>
    </button>
  );
}

function FlatChangedFileRow(props: {
  readonly file: GitHistoryFile;
  readonly selected: boolean;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
}) {
  const meta = gitFileStatusMeta(props.file.status);
  return (
    <button
      type="button"
      aria-pressed={props.selected}
      onClick={() => props.onSelectFile(props.file.path)}
      onDoubleClick={() => props.onPopOutFile(props.file.path)}
      className="flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
    >
      <span className={cn("w-4 shrink-0 font-mono text-2xs font-semibold", meta.className)}>
        {meta.code}
      </span>
      <span dir="ltr" className="min-w-0 flex-1 truncate">
        {props.file.oldPath ? (
          <span className="text-muted-foreground">{`${props.file.oldPath} → `}</span>
        ) : null}
        <span>{props.file.path}</span>
      </span>
    </button>
  );
}

function CommitMetadataSection(props: {
  readonly repository: GitHistoryRepository;
  readonly container: HTMLElement;
  readonly detail: GitHistoryDetail | null;
  readonly detailPending: boolean;
  readonly selectedRevision: string;
  readonly onSelectCommit: (sha: string, parent?: string) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const { detail } = props;

  if (!detail) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col">
        <HistoryNotice
          message={props.detailPending ? gt("Loading commit details…") : props.selectedRevision}
        />
      </div>
    );
  }

  const { commit } = detail;
  const pointingRefs: GitHistoryRef[] = props.repository.refs.filter(
    (ref) => ref.sha === commit.sha,
  );
  const lines = detail.message.split("\n");
  const subject = lines[0] ?? commit.subject;
  const body = lines.slice(1).join("\n").trim();

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-auto p-3 text-xs">
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 flex-1 font-semibold text-sm leading-snug break-words text-foreground">
          {subject}
        </h2>
        <button
          type="button"
          onClick={() => {
            void clipboardNavigator().clipboard?.writeText(commit.sha);
            toastManager.add({ type: "success", title: gt("Copied full commit SHA") });
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span>{commit.sha.slice(0, 10)}</span>
          <CopyIcon size={11} aria-hidden />
        </button>
      </div>

      {body ? (
        <div className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
          {body}
        </div>
      ) : null}

      {pointingRefs.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1">
          {pointingRefs.map((ref) => (
            <span
              key={ref.name}
              className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
            >
              {stripRefPrefix(ref.name)}
            </span>
          ))}
        </div>
      ) : null}

      <dl className="mt-3 grid gap-1.5 border-t pt-2.5 text-2xs">
        <div>
          <dt className="inline text-muted-foreground">{gt("Hash")}: </dt>
          <dd className="inline font-mono select-all break-all">{commit.sha}</dd>
        </div>
        <div>
          <dt className="inline text-muted-foreground">{gt("Author")}: </dt>
          <dd className="inline">
            {`${commit.author} <${commit.authorEmail}> · `}
            <time dateTime={commit.authoredAt}>
              {formatGitExactSecondTimestamp(commit.authoredAt, timestampFormat)}
            </time>
          </dd>
        </div>
        <div>
          <dt className="inline text-muted-foreground">{gt("Committer")}: </dt>
          <dd className="inline">
            {`${commit.committer} <${commit.committerEmail}> · `}
            <time dateTime={commit.committedAt}>
              {formatGitExactSecondTimestamp(commit.committedAt, timestampFormat)}
            </time>
          </dd>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <dt className="text-muted-foreground">{gt("Parents")}:</dt>
          <dd className="flex flex-wrap gap-1.5">
            {commit.parents.length === 0
              ? gt("Root commit")
              : commit.parents.map((sha) => (
                  <button
                    key={sha}
                    type="button"
                    onClick={() => props.onSelectCommit(sha)}
                    className="font-mono text-primary underline-offset-4 hover:underline"
                  >
                    {sha.slice(0, 10)}
                  </button>
                ))}
          </dd>
        </div>
      </dl>

      {commit.parents.length > 1 ? (
        <div className="mt-2.5 flex items-center gap-2 border-t pt-2.5">
          <span className="shrink-0 text-muted-foreground">{gt("Compare with parent")}</span>
          <div className="min-w-0 flex-1">
            <HistorySelect
              label={gt("Comparison parent")}
              value={detail.parent ?? ""}
              container={props.container}
              choices={commit.parents.map((sha, index) => ({
                value: sha,
                label: `${index + 1} · ${sha.slice(0, 12)}`,
              }))}
              onChange={(parentSha) => props.onSelectCommit(commit.sha, parentSha)}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
