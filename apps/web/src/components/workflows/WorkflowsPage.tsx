import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, type WorkflowRunSubject } from "@t3tools/contracts";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { FileCode2Icon, WorkflowIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { useLayoutPane } from "../../layout/layoutPaneContext";
import { useLayoutPageLocation } from "../../layout/pageNavigation";
import { cn } from "../../lib/utils";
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
import { Button, InlineButton } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSidebar } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PANE_BODY_UNDER_HEADER_CLASS, PaneNotch } from "../PaneNotch";
import { SettingsPaneHeader, SettingsTabNotch } from "../settings/SettingsTabNotch";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";
import { workflowsSearchFromUrl, type WorkflowsSearch } from "./workflowsSearch.logic";

const COPY_PATH = "copy-path";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export function WorkflowsPage() {
  // A page tab reads its own pane's address, not the window's.
  const search = workflowsSearchFromUrl(useLayoutPageLocation().search);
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
  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  // Opening a run or file pins the environment it is on, so the same address never means another.
  const pinned = environmentId ?? search.env;
  const env = pinned === undefined ? {} : { env: pinned };
  const away =
    asked !== null && environmentId === null && !turnedOff && !starting
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const run = search.run === undefined ? {} : { run: search.run };
  const editing = search.definitions === true || search.file !== undefined;
  const queue = search.view === "queue" && !editing;
  const scopeView = queue ? { view: "queue" as const } : {};
  const runOpen = search.detail === "run";
  // Opening or closing what is in place of a question keeps the list, with its place, under it.
  const stay = { ...scopeView, ...(runOpen ? { detail: "run" as const } : {}) };
  // The two views are one list in two scopes; the list keeps its own pick across the switch.
  const switchView = (next: "all" | "queue") => {
    if ((next === "queue") === queue) return;
    go({ ...env, ...(next === "queue" ? { view: "queue" as const } : {}) });
  };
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
  const sidebar = useSidebar();
  const { visible, split } = useLayoutPane();
  // Workflows wants the width the threads sidebar takes while it fills the window; leaving, or a
  // split whose other pane is filled from that sidebar, gives it back.
  const alone = visible && !split;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the app sidebar while Workflows is the window's only pane and restores it after
  useEffect(() => {
    if (!alone) return;
    const wasOpen = sidebar.open && !sidebar.isMobile;
    if (wasOpen) sidebar.setOpen(false);
    return () => {
      if (wasOpen) sidebar.setOpen(true);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once each time Workflows becomes the only pane
  }, [alone]);
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null || search.file === undefined
      ? null
      : serverEnvironment.workflowDefinition({ environmentId: fileEnvironmentId, input: {} }),
  );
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
      .show(
        [{ id: COPY_PATH, label: gt`Copy path` }, ...fileMenu.buildItems(target)],
        {
          x: event.clientX,
          y: event.clientY,
        },
        contextMenuSourceOf(event),
      )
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
  // The run stays in the address, so the breadcrumb back to the runs reopens it.
  const openDefinitions = (file: string | null) =>
    go({ ...env, ...run, definitions: true, ...(file === null ? {} : { file }) });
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
  const showEnvironmentPicker =
    (connected.length > 1 && environmentId !== null) ||
    ((away !== null || turnedOff) && connected.length > 0);
  const showRunControls = environmentId !== null && !editing;

  return (
    // A page in a pane: the pane host around it is the window's main landmark, so this is a region.
    <div
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden overscroll-y-none bg-(--background) surface-grain"
      {...workspaceAreaProps("workflows", 20, gt`Workflows`)}
    >
      <div className="pane-mobile-chrome flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <SettingsPaneHeader transparent navLabel={gt`Workflows`}>
          <SettingsTabNotch
            title={gt`Workflows`}
            icon={<WorkflowIcon aria-hidden className="size-3.5 shrink-0 text-foreground" />}
          >
            {editing ? (
              <span className="truncate">
                <T>Workflows</T>
              </span>
            ) : (
              <h1 className="truncate">
                <T>Workflows</T>
              </h1>
            )}
          </SettingsTabNotch>
          {showEnvironmentPicker || showRunControls ? (
            <PaneNotch side="right" className="ms-auto shrink-0">
              <div className="flex items-center gap-1.5 [-webkit-app-region:no-drag]">
                {showEnvironmentPicker ? (
                  <Select
                    value={environmentId ?? asked}
                    onValueChange={(value) => {
                      if (value !== null) select({ env: value });
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-auto max-w-72"
                      aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
                    >
                      <SelectValue>
                        {away ??
                          (turnedOff
                            ? environments.find(
                                (environment) => environment.environmentId === asked,
                              )?.label
                            : undefined) ??
                          connected.find(
                            (environment) => environment.environmentId === environmentId,
                          )?.label ??
                          environmentId}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {connected.map((environment) => (
                        <SelectItem
                          key={environment.environmentId}
                          value={environment.environmentId}
                        >
                          {environment.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
                {showRunControls ? (
                  <ToggleGroup
                    aria-label={gt`How to show workflows`}
                    size="sm"
                    value={[queue ? "queue" : "all"]}
                    onValueChange={(next) => {
                      if (next[0] === "queue" || next[0] === "all") switchView(next[0]);
                    }}
                  >
                    <Toggle value="queue">
                      <T context="workflow runs that wait on the user, worked through one by one">
                        Needs you
                      </T>
                    </Toggle>
                    <Toggle value="all">
                      <T context="every workflow run">All runs</T>
                    </Toggle>
                  </ToggleGroup>
                ) : null}
                {showRunControls ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={gt({ context: "workflow definition files" })`Definitions`}
                    onClick={() => openDefinitions(null)}
                  >
                    <FileCode2Icon />
                    <span className="hidden sm:inline">
                      <T context="workflow definition files">Definitions</T>
                    </span>
                  </Button>
                ) : null}
              </div>
            </PaneNotch>
          ) : null}
        </SettingsPaneHeader>
        <div
          data-surface-reaches-under-header=""
          className={cn(
            "flex min-h-0 flex-1 flex-col pt-under-header",
            PANE_BODY_UNDER_HEADER_CLASS,
          )}
        >
          {editing ? (
            <div className="flex shrink-0 items-center gap-3 border-b border-divider px-4 py-2">
              <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
                <WorkspaceBreadcrumbItem>
                  <InlineButton
                    tone="muted"
                    onClick={() => go({ ...env, ...run })}
                    className="min-w-0 max-w-full"
                  >
                    <WorkspaceBreadcrumbText>
                      <T>Workflows</T>
                    </WorkspaceBreadcrumbText>
                  </InlineButton>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current={search.file === undefined}>
                  {search.file === undefined ? (
                    <h1 className="truncate">
                      <T context="workflow definition files">Definitions</T>
                    </h1>
                  ) : (
                    <InlineButton
                      tone="muted"
                      onClick={() => openDefinitions(null)}
                      className="min-w-0 max-w-full"
                    >
                      <WorkspaceBreadcrumbText>
                        <T context="workflow definition files">Definitions</T>
                      </WorkspaceBreadcrumbText>
                    </InlineButton>
                  )}
                </WorkspaceBreadcrumbItem>
                {search.file === undefined ? null : (
                  <>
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
                )}
              </WorkspaceBreadcrumb>
              {search.file === undefined ? null : (
                <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
              )}
            </div>
          ) : null}
          {editing && fileEnvironmentId !== null ? (
            <Suspense
              fallback={
                <p className="p-6 text-body text-muted-foreground" role="status">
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
              />
            </Suspense>
          ) : starting ? (
            <p className="p-6 text-body text-muted-foreground" role="status">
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
          ) : environmentId === null ? (
            <WorkflowsEmpty
              title={gt`No environment connected`}
              description={gt`Connect an environment to see its workflow runs.`}
            />
          ) : (
            <WorkflowInbox
              key={environmentId}
              environmentId={environmentId}
              scope={queue ? "needs-you" : "all"}
              selectedRunId={search.run ?? null}
              runOpen={runOpen}
              onOpenRunDetail={openRunDetail}
              onCloseRunDetail={closeRunDetail}
              onOpenRun={(runId) => go({ ...env, run: runId })}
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
          )}
        </div>
      </div>
    </div>
  );
}
