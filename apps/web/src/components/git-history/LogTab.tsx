import type {
  GitHistoryDetail,
  GitHistoryDetailInput,
  GitHistoryFile,
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryRepository,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { gitHistory } from "~/state/gitHistory";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { BranchActionDialogs, type GitDialogRequest } from "./BranchActionDialogs";
import { BranchTreePane } from "./BranchTreePane";
import { formatUnapprovedHooksLabels } from "./CommitActionDialogs";
import { CommitChangesPane } from "./CommitChangesPane";
import { CommitGraphTable } from "./CommitGraphTable";
import { GitDiffViewer } from "./GitDiffViewer";
import { HistoryNotice, useFetchCommand, usePopOutDiffShortcut } from "./HistoryControls";
import { LogToolbar, type LogFilters, type LogPresentationSettings } from "./LogToolbar";
import { ResizableSplit } from "./ResizableSplit";
import { openGitHistoryWindow, type HistoryTarget } from "./windows";

const PresentationSchema = Schema.Struct({
  smartDate: Schema.Boolean,
  timeField: Schema.Literals(["committed", "authored"]),
  showDiffPreview: Schema.Boolean,
});

const DEFAULT_PRESENTATION: LogPresentationSettings = {
  smartDate: false,
  timeField: "committed",
  showDiffPreview: true,
};

interface LogTabProps {
  readonly target: HistoryTarget;
  readonly repository: GitHistoryRepository;
  readonly container: HTMLElement;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onRefresh: () => void;
}

export function LogTab(props: LogTabProps) {
  const gt = useGT();
  const [branchesCollapsed, setBranchesCollapsed] = useLocalStorage(
    "t3code:git-log:branches-collapsed",
    false,
    Schema.Boolean,
  );
  const [presentation, setPresentation] = useLocalStorage(
    "t3code:git-log:presentation",
    DEFAULT_PRESENTATION,
    PresentationSchema,
  );
  const [selectedBranch, setSelectedBranch] = useState("");
  const [filters, setFilters] = useState<LogFilters>({});
  const [selectedCommit, setSelectedCommit] = useState<Omit<GitHistoryDetailInput, "cwd"> | null>(
    () => (props.repository.head ? { revision: props.repository.head } : null),
  );
  const [compareRevision, setCompareRevision] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [dialogRequest, setDialogRequest] = useState<GitDialogRequest | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const fetch = useFetchCommand(props.target, props.onRefresh);
  const detailQuery = useEnvironmentQuery(
    selectedCommit
      ? gitHistory.detail({
          environmentId: props.target.environmentId,
          input: { cwd: props.target.cwd, ...selectedCommit },
        })
      : null,
  );
  const hasWorkingTreeAtom = typeof gitHistory.workingTree === "function";
  const compareQuery = useEnvironmentQuery(
    hasWorkingTreeAtom && compareRevision
      ? gitHistory.workingTree({
          environmentId: props.target.environmentId,
          input: { cwd: props.target.cwd, compareRevision },
        })
      : null,
  );

  const detail = detailQuery.data;
  const compareFiles: readonly GitHistoryFile[] | null = compareRevision
    ? [...(compareQuery.data?.changes ?? []), ...(compareQuery.data?.unversioned ?? [])]
    : null;
  const activeFiles: readonly GitHistoryFile[] = compareFiles ?? detail?.files ?? [];
  const resolvedSelectedPath =
    selectedPath && activeFiles.some((item) => item.path === selectedPath)
      ? selectedPath
      : (activeFiles[0]?.path ?? null);

  const popOutDiff = (filePath: string) => {
    if (compareRevision && compareFiles) {
      openGitHistoryWindow(props.target, {
        compare: {
          files: compareFiles,
          path: filePath,
          revision: compareRevision,
          workingTree: true,
          titleLabel: gt("{revision} ↔ Local", { revision: compareRevision.slice(0, 8) }),
          truncated: compareQuery.data?.truncated,
        },
        path: filePath,
      });
      return;
    }
    if (!detail) return;
    if (!openGitHistoryWindow(props.target, { detail, path: filePath })) {
      toastManager.add({ type: "error", title: gt("Could not open the diff window.") });
    }
  };

  usePopOutDiffShortcut(rootRef, resolvedSelectedPath, popOutDiff);

  return (
    <div ref={rootRef} className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      <LogFourPaneLayout
        {...props}
        branchesCollapsed={branchesCollapsed}
        setBranchesCollapsed={setBranchesCollapsed}
        presentation={presentation}
        setPresentation={setPresentation}
        selectedBranch={selectedBranch}
        setSelectedBranch={setSelectedBranch}
        filters={filters}
        setFilters={setFilters}
        selectedRevision={selectedCommit?.revision ?? null}
        onSelectCommit={(sha, parent) => {
          setCompareRevision(null);
          setSelectedCommit({ revision: sha, ...(parent ? { parent } : {}) });
        }}
        compareRevision={compareRevision}
        setCompareRevision={setCompareRevision}
        compareFiles={compareFiles}
        compareTruncated={Boolean(compareQuery.data?.truncated)}
        detail={detail}
        detailPending={detailQuery.isPending}
        detailError={detailQuery.error}
        onRetryDetail={detailQuery.refresh}
        activeFiles={activeFiles}
        resolvedSelectedPath={resolvedSelectedPath}
        setSelectedPath={setSelectedPath}
        popOutDiff={popOutDiff}
        fetch={fetch}
        setDialogRequest={setDialogRequest}
      />
      <BranchActionDialogs
        request={dialogRequest}
        pending={props.mutationPending}
        onClose={() => setDialogRequest(null)}
        onRequestChange={setDialogRequest}
        runMutation={props.runMutation}
      />
    </div>
  );
}

interface LogFourPaneLayoutProps extends LogTabProps {
  readonly branchesCollapsed: boolean;
  readonly setBranchesCollapsed: (next: boolean) => void;
  readonly presentation: LogPresentationSettings;
  readonly setPresentation: (next: LogPresentationSettings) => void;
  readonly selectedBranch: string;
  readonly setSelectedBranch: (next: string) => void;
  readonly filters: LogFilters;
  readonly setFilters: (next: LogFilters) => void;
  readonly selectedRevision: string | null;
  readonly onSelectCommit: (sha: string, parent?: string) => void;
  readonly compareRevision: string | null;
  readonly setCompareRevision: (next: string | null) => void;
  readonly compareFiles: readonly GitHistoryFile[] | null;
  readonly compareTruncated: boolean;
  readonly detail: GitHistoryDetail | null;
  readonly detailPending: boolean;
  readonly detailError: string | null;
  readonly onRetryDetail: () => void;
  readonly activeFiles: readonly GitHistoryFile[];
  readonly resolvedSelectedPath: string | null;
  readonly setSelectedPath: (path: string) => void;
  readonly popOutDiff: (path: string) => void;
  readonly fetch: ReturnType<typeof useFetchCommand>;
  readonly setDialogRequest: (req: GitDialogRequest | null) => void;
}

function LogFourPaneLayout(props: LogFourPaneLayoutProps) {
  const gt = useGT();
  const selectedFileMeta = props.activeFiles.find(
    (item) => item.path === props.resolvedSelectedPath,
  );
  const handlePush = () => {
    void props.runMutation({ kind: "push" }).then((res) => {
      if (res?.status === "push_hooks_unapproved" && res.unapprovedPushHooks) {
        props.setDialogRequest({
          kind: "pushHooksConfirm",
          hooks: formatUnapprovedHooksLabels(res.unapprovedPushHooks),
          digest: res.unapprovedPushHooks.digest,
        });
      }
    });
  };

  return (
    <ResizableSplit
      storageKey="t3code:git-log:pane1-ratio"
      direction="horizontal"
      defaultRatio={0.18}
      minRatio={0.12}
      maxRatio={0.34}
      firstCollapsed={props.branchesCollapsed}
      dividerLabel={gt("Resize branches pane")}
      first={
        <BranchTreePane
          repository={props.repository}
          selectedRef={props.selectedBranch}
          onSelectRef={(next) => {
            props.setSelectedBranch(next);
            props.setCompareRevision(null);
          }}
          onCollapsePane={() => props.setBranchesCollapsed(true)}
          canMutate={props.canMutate}
          mutationPending={props.mutationPending}
          runMutation={props.runMutation}
          onOpenDialog={props.setDialogRequest}
        />
      }
      second={
        <ResizableSplit
          storageKey="t3code:git-log:pane2-ratio"
          direction="horizontal"
          defaultRatio={0.46}
          minRatio={0.25}
          maxRatio={0.75}
          dividerLabel={gt("Resize commit log and commit details")}
          first={
            <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
              <LogToolbar
                repository={props.repository}
                branchesCollapsed={props.branchesCollapsed}
                onExpandBranches={() => props.setBranchesCollapsed(false)}
                selectedBranch={props.selectedBranch}
                onSelectBranch={(next) => {
                  props.setSelectedBranch(next);
                  props.setCompareRevision(null);
                }}
                filters={props.filters}
                onChangeFilters={(next) => {
                  props.setFilters(next);
                  props.setCompareRevision(null);
                }}
                onLocateRevision={(sha) => props.onSelectCommit(sha)}
                canFetch={props.fetch.canFetch}
                fetchPending={props.fetch.pending}
                onFetch={(remote) => void props.fetch.fetchRemote(remote)}
                canMutate={props.canMutate}
                mutationPending={props.mutationPending}
                onPull={() => void props.runMutation({ kind: "pull" })}
                onPush={handlePush}
                onRefresh={props.onRefresh}
                presentation={props.presentation}
                onChangePresentation={props.setPresentation}
              />
              <CommitGraphTable
                target={props.target}
                repository={props.repository}
                selectedBranch={props.selectedBranch}
                filters={props.filters}
                selectedSha={props.detail?.commit.sha ?? props.selectedRevision}
                selectedFullMessage={props.detail?.message ?? null}
                onSelectCommit={(sha) => props.onSelectCommit(sha)}
                onCompareWithLocal={(sha) => {
                  props.onSelectCommit(sha);
                  props.setCompareRevision(sha);
                }}
                presentation={props.presentation}
                canMutate={props.canMutate}
                mutationPending={props.mutationPending}
                runMutation={props.runMutation}
                onOpenDialog={props.setDialogRequest}
              />
            </div>
          }
          second={<LogRightSplitPanes {...props} selectedFileMeta={selectedFileMeta} />}
        />
      }
    />
  );
}

function LogRightSplitPanes(
  props: LogFourPaneLayoutProps & { readonly selectedFileMeta: GitHistoryFile | undefined },
) {
  const gt = useGT();
  const { presentation, resolvedSelectedPath, detail, compareRevision } = props;
  return (
    <ResizableSplit
      storageKey="t3code:git-log:pane3-4-ratio"
      direction="horizontal"
      defaultRatio={0.44}
      minRatio={0.24}
      maxRatio={0.76}
      secondCollapsed={!presentation.showDiffPreview}
      dividerLabel={gt("Resize changed files and diff preview")}
      first={
        <div className="flex h-full min-h-0 w-full flex-col">
          {!presentation.showDiffPreview ? (
            <div className="flex justify-end border-b border-s px-2 py-1">
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Show Diff Preview")}
                    onClick={() =>
                      props.setPresentation({ ...presentation, showDiffPreview: true })
                    }
                  />
                }
                label={gt("Show Diff Preview")}
              >
                <PanelRightOpenIcon aria-hidden />
              </SharedTooltipTrigger>
            </div>
          ) : null}
          <CommitChangesPane
            repository={props.repository}
            container={props.container}
            selectedRevision={props.selectedRevision}
            detail={detail}
            detailPending={props.detailPending}
            detailError={props.detailError}
            onRetryDetail={props.onRetryDetail}
            compareWithLocalFiles={props.compareFiles}
            onExitCompareWithLocal={() => props.setCompareRevision(null)}
            selectedPath={resolvedSelectedPath}
            onSelectFile={props.setSelectedPath}
            onPopOutFile={props.popOutDiff}
            onSelectCommit={props.onSelectCommit}
          />
        </div>
      }
      second={
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col border-s">
          {resolvedSelectedPath && (detail || compareRevision) ? (
            <GitDiffViewer
              key={JSON.stringify([
                compareRevision ?? detail?.commit.sha ?? null,
                detail?.parent ?? null,
                Boolean(compareRevision),
                resolvedSelectedPath,
              ])}
              source={{
                target: props.target,
                path: resolvedSelectedPath,
                oldPath: props.selectedFileMeta?.oldPath ?? null,
                status: props.selectedFileMeta?.status,
                ...(compareRevision
                  ? { revision: compareRevision, workingTree: true }
                  : detail
                    ? { revision: detail.commit.sha, parent: detail.parent }
                    : {}),
              }}
              files={props.activeFiles}
              truncatedFiles={compareRevision ? props.compareTruncated : Boolean(detail?.truncated)}
              onSelectFile={props.setSelectedPath}
              onPopOut={() => props.popOutDiff(resolvedSelectedPath)}
              headerTrailing={
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt("Hide Diff Preview")}
                      onClick={() =>
                        props.setPresentation({ ...presentation, showDiffPreview: false })
                      }
                    />
                  }
                  label={gt("Hide Diff Preview")}
                >
                  <PanelRightCloseIcon aria-hidden />
                </SharedTooltipTrigger>
              }
            />
          ) : (
            <HistoryNotice message={gt("Select a changed file to preview its full diff.")} />
          )}
        </div>
      }
    />
  );
}
