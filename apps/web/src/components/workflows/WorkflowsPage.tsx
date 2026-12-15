import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowReferenceThreadId,
  workflowRunLists,
} from "@t3tools/client-runtime/workflows";
import {
  EnvironmentId,
  type WorkflowDefinitionProblem,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import { Link, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "~/lib/appIcons";
import { lazy, Suspense, useRef, useState, type MouseEvent } from "react";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useWorkflowEnvironmentIds, useWorkflowsStarting } from "./useWorkflowEnvironmentIds";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  WORKSPACE_LIST_GUTTERS,
  WORKSPACE_LIST_HEADER,
  WorkspaceListCount,
  WorkspaceListScopeBar,
  WorkspaceListSegments,
} from "../WorkspaceListLayout";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

import { WorkflowHome } from "./WorkflowHome";

const COPY_PATH = "copy-path";
const BREADCRUMB_LINK_CLASS =
  "inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));
const WorkflowCreateModal = lazy(() => import("./WorkflowCreateModal"));

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** Show the definition files instead of the runs: all of them, or `file` in the editor. */
  readonly definitions?: boolean;
  readonly file?: string | undefined;
  /** Open the workflow creation dialog directly on arrival. */
  readonly create?: boolean;
  /** Show workflow runs: only what needs you, all runs, or the run history tab. */
  readonly view?: "queue" | "all" | "history";
  /** The picked question's run shows in place of the question. */
  readonly detail?: "run";
}

export function WorkflowsPage() {
  const search = useSearch({ from: "/_chat/workflows" });
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const workflowIds = useWorkflowEnvironmentIds();
  // Only servers with workflows on in Labs can be picked; a connected one with them off says so.
  const connected = environments.filter((environment) =>
    workflowIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const starting = useWorkflowsStarting(asked);
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  // An environment the address names is kept while it is away: its run and file mean nothing on
  // another server.
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const [pickedRunLabel, setPickedRunLabel] = useState<{
    readonly forView: WorkflowsSearch["view"];
    readonly forSearchRun: string | undefined;
    readonly label: string;
  } | null>(null);
  const select = (next: WorkflowsSearch) => {
    if (next.env !== search.env || next.view !== search.view || next.run !== search.run) {
      setPickedRunLabel(null);
    }
    void navigate({ to: "/workflows", search: next, replace: true });
  };
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => {
    setPickedRunLabel(null);
    void navigate({ to: "/workflows", search: next });
  };
  // Opening a run or file pins the environment it is on, so the same address never means another.
  const pinned = environmentId ?? search.env;
  const env = pinned === undefined ? {} : { env: pinned };
  const away =
    asked !== null && environmentId === null && !turnedOff && !starting
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const run = search.run === undefined ? {} : { run: search.run };
  const editingFile = search.file !== undefined;
  const editingList = search.definitions === true && search.file === undefined;
  const editing = editingFile || editingList;
  const queue = search.view === "queue" && !editing;
  const scopeView = queue
    ? { view: "queue" as const }
    : search.view === "all"
      ? { view: "all" as const }
      : {};
  const runOpen = search.detail === "run";
  // Opening or closing what is in place of a question keeps the list, with its place, under it.
  const stay = { ...scopeView, ...(runOpen ? { detail: "run" as const } : {}) };
  const workflowsTab = !editing && search.view === undefined && search.run === undefined;
  const historyTab = !editing && search.view === "history" && search.run === undefined;
  const queueList = queue && !runOpen;
  const queueRunDetail = queue && runOpen;
  const allRunDetail = !editing && !queue && (search.view === "all" || search.run !== undefined);
  const showBreadcrumbs = editingFile || queueRunDetail || allRunDetail;
  const envReady = environmentId !== null && !starting && away === null && !turnedOff;
  const isLevel1 = envReady && (workflowsTab || historyTab || queueList || editingList);
  // A run opened in place of its question is a step Browser Back undoes; closing it does the same.
  const router = useRouter();
  // The history entry the run was opened from: Back returns there only from the entry it pushed,
  // not from an older one reached by Back or a saved link.
  const runDetailFrom = useRef<number | null>(null);
  const openRunDetail = (runId: string) => {
    runDetailFrom.current = router.state.location.state.__TSR_index;
    // The entry under it names this run first: a pick in the list does not reach the address,
    // and Back would otherwise land on whatever run the address named before.
    void navigate({
      to: "/workflows",
      search: { ...env, ...scopeView, run: runId },
      replace: true,
    }).then(() => go({ ...env, ...scopeView, run: runId, detail: "run" }));
  };
  const closeRunDetail = () => {
    const from = runDetailFrom.current;
    runDetailFrom.current = null;
    if (from !== null && router.state.location.state.__TSR_index === from + 1) {
      router.history.back();
    } else select({ ...env, ...scopeView, ...run });
  };
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<{
    readonly environmentId: EnvironmentId;
    readonly file: string;
    readonly source: string;
  } | null>(null);
  const [highlightedWorkflow, setHighlightedWorkflow] = useState<{
    readonly name: string;
    readonly token: number;
  } | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null
      ? null
      : serverEnvironment.workflowDefinition({ environmentId: fileEnvironmentId, input: {} }),
  );
  const live = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  const liveSnapshot = live.data ?? null;
  const listedRuns = liveSnapshot === null ? [] : listedWorkflowRuns(liveSnapshot.runs, false).runs;
  const liveLists =
    liveSnapshot === null
      ? null
      : workflowRunLists(
          groupWorkflowRuns(liveSnapshot.workflows, listedRuns, liveSnapshot.questions),
        );
  const totalWorkflows = liveSnapshot?.workflows.length ?? 0;
  const historyCount = liveLists?.all.length ?? 0;
  const pendingCount = (liveLists?.["needs-you"].length ?? 0) + (liveSnapshot?.unlisted?.runs ?? 0);
  const definitionsCount = definitions.data?.files.length ?? 0;
  const searchRunMatch =
    search.run === undefined
      ? null
      : (liveSnapshot?.runs.find((candidate) => candidate.runId === search.run) ?? null);
  const activeRunLabel =
    pickedRunLabel !== null &&
    pickedRunLabel.forView === search.view &&
    pickedRunLabel.forSearchRun === search.run
      ? pickedRunLabel.label
      : searchRunMatch !== null
        ? searchRunMatch.title || searchRunMatch.workflow
        : (search.run ?? null);
  const canSaveDefinitions = useAtomValue(
    serverEnvironment.saveWorkflowDefinition.permissionAtom(environmentId),
  );
  const canCreate =
    environmentId !== null && canSaveDefinitions && definitions.data?.single !== true;
  const showCreateModal = environmentId !== null && (createOpen || search.create === true);
  const openCreateModal = () => setCreateOpen(true);
  const closeCreateModal = () => {
    setCreateOpen(false);
    if (search.create) {
      const { create: _, ...rest } = search;
      select(rest);
    }
  };
  const openDraftInEditor = (fileName: string, draftSource: string) => {
    if (environmentId === null) return;
    setPendingDraft({ environmentId, file: fileName, source: draftSource });
    setCreateOpen(false);
    const next: WorkflowsSearch = { ...env, definitions: true, file: fileName };
    if (search.create) select(next);
    else go(next);
  };
  const openDefinitionsFromModal = () => {
    setCreateOpen(false);
    const next: WorkflowsSearch = { ...env, definitions: true };
    if (search.create) select(next);
    else go(next);
  };
  const handleWorkflowCreated = (
    workflowName: string,
    fileName: string,
    problems: ReadonlyArray<WorkflowDefinitionProblem>,
  ) => {
    setCreateOpen(false);
    setPendingDraft(null);
    setHighlightedWorkflow((current) => ({
      name: workflowName,
      token: (current?.token ?? 0) + 1,
    }));
    if (problems.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Workflow created, but it does not run yet.`,
        description: `${fileName}: ${problems.map((problem) => problem.message).join(" ")}`,
      });
      const next: WorkflowsSearch = { ...env, definitions: true };
      if (search.create) {
        select(next);
      } else if (!editingList) {
        go(next);
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Workflow created`,
      description: fileName,
    });
    if (search.create) {
      select(env);
    } else if (!workflowsTab) {
      go(env);
    }
  };
  const fileMenu = useFileContextMenu(fileEnvironmentId);
  /** What a right click on the open file's name offers: its path, and the editors on that machine. */
  const showFileMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    const directory = definitions.data?.directory;
    if (api === undefined || directory === undefined || search.file === undefined) return;
    event.preventDefault();
    const path = `${directory}/${search.file}`;
    const target = {
      environmentId: fileEnvironmentId,
      filePath: search.file,
      workspaceRoot: directory,
    };
    void api.contextMenu
      .show([{ id: COPY_PATH, label: gt`Copy path` }, ...fileMenu.buildItems(target)], {
        x: event.clientX,
        y: event.clientY,
      })
      .then((picked) => {
        if (picked === null) return;
        if (picked === COPY_PATH) {
          return void writeTextToClipboard(path).catch((error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Failed to copy path`,
                description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
              }),
            );
          });
        }
        return fileMenu.activate(picked as FileContextMenuAction, target);
      });
  };
  const openDefinitions = (file: string | null) =>
    go({ ...env, definitions: true, ...(file === null ? {} : { file }) });
  // The linked item open in place of the detail, which belongs to the run: picking another closes it.
  const pane: WorkflowPaneState =
    environmentId === null || editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const shownTab = activeWorkflowPaneTab(pane);
  const togglePane = (runId: string, tab: Parameters<typeof toggleWorkflowPaneTab>[1]) =>
    select({
      ...env,
      ...stay,
      run: runId,
      ...toggleWorkflowPaneTab(runId === search.run ? pane : {}, tab),
    });
  const openReference = (runId: string, reference: WorkflowRunSubject) => {
    // A thread opens as an agent's does, as its transcript.
    const threadId = workflowReferenceThreadId(reference);
    togglePane(
      runId,
      threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId },
    );
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader electron={isElectron} className={WORKSPACE_LIST_HEADER}>
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current={!showBreadcrumbs}>
                {showBreadcrumbs ? (
                  <button type="button" onClick={() => go(env)} className={BREADCRUMB_LINK_CLASS}>
                    <WorkspaceBreadcrumbText>
                      <T>Workflows</T>
                    </WorkspaceBreadcrumbText>
                  </button>
                ) : (
                  <h1 className="truncate">
                    <T>Workflows</T>
                  </h1>
                )}
              </WorkspaceBreadcrumbItem>
              {editingFile ? (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem>
                    <button
                      type="button"
                      onClick={() => openDefinitions(null)}
                      className={BREADCRUMB_LINK_CLASS}
                    >
                      <WorkspaceBreadcrumbText>
                        <T context="workflow definition files">Definitions</T>
                      </WorkspaceBreadcrumbText>
                    </button>
                  </WorkspaceBreadcrumbItem>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                    <h1 className="min-w-0" onContextMenu={showFileMenu}>
                      <WorkspaceBreadcrumbText className="font-mono">
                        {search.file}
                      </WorkspaceBreadcrumbText>
                    </h1>
                  </WorkspaceBreadcrumbItem>
                </>
              ) : queueRunDetail ? (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current={activeRunLabel === null}>
                    {activeRunLabel !== null ? (
                      <button
                        type="button"
                        onClick={closeRunDetail}
                        className={BREADCRUMB_LINK_CLASS}
                      >
                        <WorkspaceBreadcrumbText>
                          <T context="workflow runs that wait on the user, worked through one by one">
                            Needs you
                          </T>
                        </WorkspaceBreadcrumbText>
                      </button>
                    ) : (
                      <h1 className="truncate">
                        <T context="workflow runs that wait on the user, worked through one by one">
                          Needs you
                        </T>
                      </h1>
                    )}
                  </WorkspaceBreadcrumbItem>
                  {activeRunLabel === null ? null : (
                    <>
                      <WorkspaceBreadcrumbSeparator>
                        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                      </WorkspaceBreadcrumbSeparator>
                      <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                        <h1 className="min-w-0">
                          <WorkspaceBreadcrumbText>{activeRunLabel}</WorkspaceBreadcrumbText>
                        </h1>
                      </WorkspaceBreadcrumbItem>
                    </>
                  )}
                </>
              ) : allRunDetail ? (
                activeRunLabel !== null ? (
                  <>
                    <WorkspaceBreadcrumbSeparator>
                      <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                    </WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbItem>
                      <button
                        type="button"
                        onClick={() => go({ ...env, view: "history" })}
                        className={BREADCRUMB_LINK_CLASS}
                      >
                        <WorkspaceBreadcrumbText>
                          <T>Run history</T>
                        </WorkspaceBreadcrumbText>
                      </button>
                    </WorkspaceBreadcrumbItem>
                    <WorkspaceBreadcrumbSeparator>
                      <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                    </WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                      <h1 className="min-w-0">
                        <WorkspaceBreadcrumbText>{activeRunLabel}</WorkspaceBreadcrumbText>
                      </h1>
                    </WorkspaceBreadcrumbItem>
                  </>
                ) : (
                  <>
                    <WorkspaceBreadcrumbSeparator>
                      <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                    </WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbItem current>
                      <h1 className="truncate">
                        <T context="every workflow run">All runs</T>
                      </h1>
                    </WorkspaceBreadcrumbItem>
                  </>
                )
              ) : null}
            </WorkspaceBreadcrumb>
            <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
              {(connected.length > 1 && environmentId !== null) ||
              ((away !== null || turnedOff) && connected.length > 0) ? (
                <Select
                  value={environmentId ?? asked}
                  onValueChange={(value) => {
                    if (value !== null) select({ env: value });
                  }}
                >
                  <SelectTrigger
                    size="xs"
                    variant="ghost"
                    className="w-auto max-w-72"
                    aria-label={gt({ context: "a Zero server to pick" })`Environment`}
                  >
                    <SelectValue>
                      {away ??
                        (turnedOff
                          ? environments.find((environment) => environment.environmentId === asked)
                              ?.label
                          : undefined) ??
                        connected.find((environment) => environment.environmentId === environmentId)
                          ?.label ??
                        environmentId}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {connected.map((environment) => (
                      <SelectItem key={environment.environmentId} value={environment.environmentId}>
                        {environment.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              {search.file === undefined ? null : (
                <div ref={setFileActions} className="flex shrink-0 items-center gap-1.5" />
              )}
            </div>
          </WorkspacePageHeader>
          {isLevel1 ? (
            <div className={`shrink-0 pt-4 ${WORKSPACE_LIST_GUTTERS}`}>
              <WorkspaceListScopeBar>
                <WorkspaceListSegments
                  label={gt`Workflow views`}
                  value={
                    editingList
                      ? "definitions"
                      : queueList
                        ? "queue"
                        : historyTab
                          ? "history"
                          : "workflows"
                  }
                  options={[
                    {
                      value: "workflows",
                      label: (
                        <>
                          <span>
                            <T>My workflows</T>
                          </span>
                          <WorkspaceListCount count={totalWorkflows} />
                        </>
                      ),
                    },
                    {
                      value: "history",
                      label: (
                        <>
                          <span>
                            <T>Run history</T>
                          </span>
                          <WorkspaceListCount count={historyCount} />
                        </>
                      ),
                    },
                    {
                      value: "queue",
                      label: (
                        <>
                          <span>
                            <T context="workflow runs that wait on the user, worked through one by one">
                              Needs you
                            </T>
                          </span>
                          <WorkspaceListCount count={pendingCount} attention={pendingCount > 0} />
                        </>
                      ),
                    },
                    {
                      value: "definitions",
                      label: (
                        <>
                          <span>
                            <T context="workflow definition files">Definitions</T>
                          </span>
                          <WorkspaceListCount count={definitionsCount} />
                        </>
                      ),
                    },
                  ]}
                  onChange={(view) => {
                    if (view === "definitions") openDefinitions(null);
                    else go(view === "workflows" ? env : { ...env, view });
                  }}
                />
                <Button
                  variant="default"
                  disabled={!canCreate}
                  aria-label={gt`New workflow`}
                  onClick={openCreateModal}
                >
                  <PlusIcon />
                  <T>New workflow</T>
                </Button>
              </WorkspaceListScopeBar>
            </div>
          ) : null}
          {editing && fileEnvironmentId !== null ? (
            <Suspense
              fallback={
                <p className="p-6 text-sm text-muted-foreground" role="status">
                  <T>Loading the editor…</T>
                </p>
              }
            >
              <WorkflowDefinitionEditor
                key={fileEnvironmentId}
                environmentId={fileEnvironmentId}
                file={search.file ?? null}
                away={away}
                onOpen={openDefinitions}
                actions={fileActions}
                initialDraft={
                  pendingDraft !== null &&
                  pendingDraft.environmentId === fileEnvironmentId &&
                  pendingDraft.file === search.file
                    ? pendingDraft.source
                    : undefined
                }
                onCreateWorkflow={environmentId === null ? undefined : openCreateModal}
                hideCreateAction={editingList && isLevel1}
              />
            </Suspense>
          ) : starting || away !== null || turnedOff || environmentId === null ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
              {starting ? (
                <p className="p-6 text-sm text-muted-foreground" role="status">
                  {editing ? <T>Loading the workflow files…</T> : <T>Loading workflow runs…</T>}
                </p>
              ) : away !== null ? (
                <WorkflowsEmpty
                  title={gt`${{ name: away }} is not connected`}
                  description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
                />
              ) : turnedOff ? (
                <WorkflowsEmpty
                  title={gt`Workflows are off`}
                  description={
                    <T>
                      Turn them on for this server in{" "}
                      <Link to="/settings/labs" className="underline underline-offset-2">
                        Settings → Labs
                      </Link>
                      .
                    </T>
                  }
                />
              ) : (
                <WorkflowsEmpty
                  title={gt`No environment connected`}
                  description={gt`Connect an environment to see its workflow runs.`}
                />
              )}
            </div>
          ) : workflowsTab || historyTab ? (
            <WorkflowHome
              key={environmentId}
              environmentId={environmentId}
              activeTab={historyTab ? "history" : "workflows"}
              canCreate={canCreate}
              highlightedWorkflow={highlightedWorkflow}
              onCreateWorkflow={openCreateModal}
              openFile={openDefinitions}
              openRun={(runId) => go({ ...env, view: "all", run: runId })}
              openQueue={() => go({ ...env, view: "queue" })}
              openQueueRun={(runId) => go({ ...env, view: "queue", run: runId })}
            />
          ) : (
            <div
              className={
                queueList
                  ? "flex min-h-0 flex-1 flex-col pt-4 pb-6 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)"
                  : "flex min-h-0 flex-1 flex-col"
              }
            >
              <WorkflowInbox
                key={environmentId}
                environmentId={environmentId}
                scope={queue ? "needs-you" : "all"}
                framed={queueList}
                selectedRunId={search.run ?? null}
                runOpen={runOpen}
                onOpenRunDetail={openRunDetail}
                onCloseRunDetail={closeRunDetail}
                onOpenRun={(runId) => go({ ...env, view: "all", run: runId })}
                onPickRun={
                  allRunDetail
                    ? (label) =>
                        setPickedRunLabel(
                          label === null
                            ? null
                            : { forView: search.view, forSearchRun: search.run, label },
                        )
                    : undefined
                }
                shownTab={shownTab}
                onOpenReference={openReference}
                onCloseLinked={() => select({ ...env, ...stay, ...run })}
                onOpenThread={(runId, thread) =>
                  togglePane(runId, {
                    thread: thread.threadId,
                    ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                  })
                }
                onOpenDefinitions={() => openDefinitions(null)}
              />
            </div>
          )}
        </div>
      </div>
      {showCreateModal ? (
        <Suspense>
          <WorkflowCreateModal
            environmentId={environmentId}
            close={closeCreateModal}
            onCreated={handleWorkflowCreated}
            onOpenInEditor={openDraftInEditor}
            onOpenDefinitions={openDefinitionsFromModal}
          />
        </Suspense>
      ) : null}
    </SidebarInset>
  );
}
