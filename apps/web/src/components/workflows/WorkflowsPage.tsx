import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { EnvironmentId } from "@t3tools/contracts";
import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon, CopyIcon, FileCode2Icon, FolderIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useRightPanelStore, WORKFLOWS_PANEL_REF } from "../../rightPanelStore";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import {
  useWorkflowEnvironmentIds,
  useWorkflowsMode,
  useWorkflowsStarting,
} from "./useWorkflowEnvironmentIds";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebarMobile } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useWorkflowSidebarHost } from "../sidebar/workflowSidebarSlot";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { groupWorkflowDefinitionFiles } from "./WorkflowDefinitionEditor.logic";
import { WorkflowInbox } from "./WorkflowInbox";
import type { WorkflowPaneState } from "./workflowPane.logic";

const COPY_PATH = "copy-path";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export interface WorkflowsSearch extends WorkflowPaneState {
  /** The environment the open run or definition file is on. */
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** Show the definition files instead of the runs: all of them, or `file` in the editor. */
  readonly definitions?: boolean;
  readonly file?: string | undefined;
  /** Unset on landing so the page picks Needs you when something waits on you. */
  readonly view?: "queue" | "all" | undefined;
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
  const editing = search.definitions === true || search.file !== undefined;
  // An env param only pins a specific run or definition file.
  const pins = editing || search.run !== undefined;
  const asked = search.env === undefined || !pins ? null : EnvironmentId.make(search.env);
  const starting = useWorkflowsStarting(asked);
  const workflowsMode = useWorkflowsMode();
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  const askedEnvironment =
    asked === null
      ? undefined
      : environments.find((environment) => environment.environmentId === asked);
  // A stale environment id no longer known to this client falls back to connected workflow runs.
  const staleUnknownEnv =
    !editing && asked !== null && askedEnvironment === undefined && workflowIds.length > 0;
  const away =
    asked !== null && !staleUnknownEnv && !workflowIds.includes(asked) && !turnedOff && !starting
      ? (askedEnvironment?.label ?? asked)
      : null;
  const definitionsEnvironmentId =
    asked !== null
      ? workflowIds.includes(asked)
        ? asked
        : null
      : primaryEnvironmentId !== null && workflowIds.includes(primaryEnvironmentId)
        ? primaryEnvironmentId
        : (workflowIds[0] ?? null);

  // Re-show the right panel on every navigation to a run, even the one already selected.
  const arrival = useLocation({ select: (location) => location.state.__TSR_key });
  const namesRun = search.run !== undefined && !editing;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the right panel store's panel for the run an arriving address names
  useEffect(() => {
    if (namesRun && arrival !== undefined) useRightPanelStore.getState().show(WORKFLOWS_PANEL_REF);
  }, [arrival, namesRun]);
  const queue = search.view === "queue" && !editing;
  const viewParam = search.view === undefined ? {} : { view: search.view };

  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  const env = search.env === undefined ? {} : { env: search.env };
  const run = search.run === undefined ? {} : { run: search.run };
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    definitionsEnvironmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const sidebarHost = useWorkflowSidebarHost();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const [targetWorkflow, setTargetWorkflow] = useState<string | null>(null);
  const pendingWorkflowRef = useRef<string | null>(null);
  const [openDefinitionFolders, setOpenDefinitionFolders] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleDefinitionFolder = (folder: string) =>
    setOpenDefinitionFolders((current) => {
      const next = new Set(current);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null || !editing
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
  // Keep the open run in the URL so the breadcrumb back reopens it.
  const openDefinitions = (
    file: string | null,
    environmentId: string | undefined,
    workflowName?: string,
  ) => {
    pendingWorkflowRef.current = workflowName ?? null;
    setTargetWorkflow(workflowName ?? null);
    go({
      ...(environmentId === undefined ? {} : { env: environmentId }),
      ...(environmentId === search.env ? run : {}),
      ...viewParam,
      definitions: true,
      ...(file === null ? {} : { file }),
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves a requested workflow name to its defining file route once the definitions list loads
  useEffect(() => {
    const wanted = pendingWorkflowRef.current;
    if (!editing || wanted === null || definitions.data == null) return;
    const match = definitions.data.files.find((candidate) =>
      candidate.workflows.some((tag) => tag.replace(/@\d+$/, "") === wanted),
    );
    pendingWorkflowRef.current = null;
    if (match !== undefined && search.file !== match.name) {
      void navigate({
        to: "/workflows",
        search: {
          ...(fileEnvironmentId === null ? {} : { env: fileEnvironmentId }),
          ...(fileEnvironmentId === search.env && search.run !== undefined
            ? { run: search.run }
            : {}),
          ...(search.view === undefined ? {} : { view: search.view }),
          definitions: true,
          file: match.name,
        },
        replace: true,
      });
    }
  }, [
    editing,
    definitions.data,
    fileEnvironmentId,
    navigate,
    search.env,
    search.file,
    search.run,
    search.view,
  ]);
  const backToRuns = () =>
    go({ ...(search.run === undefined ? {} : { ...env, ...run }), ...viewParam });
  const pane: WorkflowPaneState =
    search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };

  const breadcrumb = (
    <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
      <WorkspaceBreadcrumbItem current={!editing}>
        {editing ? (
          <button
            type="button"
            onClick={backToRuns}
            className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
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
      {editing ? (
        <>
          <WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
          </WorkspaceBreadcrumbSeparator>
          <WorkspaceBreadcrumbItem current={search.file === undefined}>
            {search.file === undefined ? (
              <h1 className="truncate">
                <T context="workflow definition files">Definitions</T>
              </h1>
            ) : (
              <button
                type="button"
                onClick={() => openDefinitions(null, search.env)}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <WorkspaceBreadcrumbText>
                  <T context="workflow definition files">Definitions</T>
                </WorkspaceBreadcrumbText>
              </button>
            )}
          </WorkspaceBreadcrumbItem>
        </>
      ) : null}
      {search.file === undefined ? null : (
        <>
          <WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
          </WorkspaceBreadcrumbSeparator>
          <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
            <h1 className="min-w-0" onContextMenu={showFileMenu}>
              <WorkspaceBreadcrumbText className="font-mono">{search.file}</WorkspaceBreadcrumbText>
            </h1>
          </WorkspaceBreadcrumbItem>
        </>
      )}
    </WorkspaceBreadcrumb>
  );
  const environmentPicker =
    (editing && connected.length > 1 && definitionsEnvironmentId !== null) ||
    ((away !== null || turnedOff) && connected.length > 0) ? (
      <Select
        value={definitionsEnvironmentId ?? asked}
        onValueChange={(value) => {
          if (value !== null) {
            select(editing ? { env: value, ...viewParam, definitions: true } : viewParam);
          }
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
                ? environments.find((environment) => environment.environmentId === asked)?.label
                : undefined) ??
              connected.find(
                (environment) => environment.environmentId === definitionsEnvironmentId,
              )?.label ??
              definitionsEnvironmentId}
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
    ) : null;
  const fileActionsSlot =
    search.file === undefined ? null : (
      <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
    );
  const turnedOffMessage = (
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
  );
  const awayMessage =
    away === null ? null : (
      <WorkflowsEmpty
        title={gt`${{ name: away }} is not connected`}
        description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
        action={
          connected.length === 0 ? undefined : (
            <Button size="sm" variant="outline" onClick={() => select(viewParam)}>
              <T>Back to runs</T>
            </Button>
          )
        }
      />
    );
  const loading = (
    <p className="p-6 text-sm text-muted-foreground" role="status">
      {editing ? <T>Loading the workflow files…</T> : <T>Loading workflow runs…</T>}
    </p>
  );
  const offline = (
    <WorkflowsEmpty
      title={gt`No environment connected`}
      description={gt`Connect an environment to see its workflow runs.`}
    />
  );
  const [firstWorkflowId, ...otherWorkflowIds] = workflowIds;
  const runsBody = starting
    ? loading
    : awayMessage !== null
      ? awayMessage
      : turnedOff
        ? turnedOffMessage
        : firstWorkflowId === undefined
          ? offline
          : null;
  const editorBody =
    fileEnvironmentId !== null ? (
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
          targetWorkflow={targetWorkflow}
          away={away}
          onOpen={(file, workflowName) => openDefinitions(file, fileEnvironmentId, workflowName)}
          actions={fileActions}
        />
      </Suspense>
    ) : (
      (runsBody ?? offline)
    );

  if (editing || !workflowsMode) {
    const definitionFiles = definitions.data?.files ?? [];
    const { topLevel: topLevelDefinitions, folders: definitionFolders } =
      groupWorkflowDefinitionFiles(definitionFiles);
    const activeFolder =
      search.file !== undefined && search.file.includes("/")
        ? search.file.slice(0, search.file.lastIndexOf("/"))
        : null;
    const definitionDir = definitions.data?.directory ?? null;
    const definitionsSidebar = (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 p-(--sidebar-content-inset)">
          <button
            type="button"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              backToRuns();
            }}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ArrowLeftIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
              <T>Back to runs</T>
            </span>
          </button>
        </div>
        <ScrollArea
          hideScrollbars
          scrollFade
          scrollFadePadding={false}
          viewportTabIndex={-1}
          focusRing={false}
          className="h-auto min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:[--fade-size:0.75rem]"
        >
          {definitionFiles.length > 0 ? (
            <ul
              aria-label={gt`Workflow files`}
              className="flex flex-col gap-0.5 px-(--sidebar-content-inset) pt-0 pb-2"
            >
              {topLevelDefinitions.map((candidate) => {
                const active = search.file === candidate.name;
                return (
                  <li key={candidate.name}>
                    <button
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        if (isMobile) setOpenMobile(false);
                        openDefinitions(candidate.name, fileEnvironmentId ?? undefined);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        active
                          ? "bg-sidebar-row-active text-sidebar-foreground"
                          : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                      )}
                    >
                      <FileCode2Icon aria-hidden className="size-3.5 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">
                        {candidate.name}
                      </span>
                      {candidate.problems.length > 0 ? (
                        <span
                          aria-label={gt`Does not load`}
                          className="size-1.5 shrink-0 rounded-full bg-destructive"
                        />
                      ) : null}
                    </button>
                  </li>
                );
              })}
              {definitionFolders.map((group) => {
                const expanded =
                  openDefinitionFolders.has(group.folder) || activeFolder === group.folder;
                return (
                  <li key={`folder:${group.folder}`}>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleDefinitionFolder(group.folder)}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <ChevronRightIcon
                        aria-hidden
                        className={cn(
                          "size-3 shrink-0 opacity-70 transition-transform",
                          expanded && "rotate-90",
                        )}
                      />
                      <FolderIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1 truncate font-mono">
                        {group.folder === "" ? "." : group.folder}
                      </span>
                      <span className="shrink-0 text-2xs opacity-60 tabular-nums">
                        {group.files.length}
                      </span>
                    </button>
                    {expanded ? (
                      <ul className="mt-0.5 flex flex-col gap-0.5 pl-4">
                        {group.files.map(({ file: sub, basename }) => {
                          const active = search.file === sub.name;
                          return (
                            <li key={sub.name}>
                              <button
                                type="button"
                                aria-current={active ? "page" : undefined}
                                onClick={() => {
                                  if (isMobile) setOpenMobile(false);
                                  openDefinitions(sub.name, fileEnvironmentId ?? undefined);
                                }}
                                className={cn(
                                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                  active
                                    ? "bg-sidebar-row-active text-sidebar-foreground"
                                    : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                                )}
                              >
                                <FileCode2Icon aria-hidden className="size-3 shrink-0 opacity-60" />
                                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                  {basename}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </ScrollArea>
        {definitionDir === null ? null : (
          <div className="flex shrink-0 items-center gap-1 px-3 py-1.5 text-2xs text-sidebar-muted-foreground/75">
            <span className="min-w-0 flex-1 truncate font-mono">{definitionDir}</span>
            <button
              type="button"
              aria-label={gt`Copy folder path`}
              onClick={() => void navigator.clipboard.writeText(definitionDir)}
              className="grid size-5 shrink-0 cursor-pointer place-items-center rounded hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              <CopyIcon aria-hidden className="size-3" />
            </button>
          </div>
        )}
      </div>
    );
    return (
      <SidebarInset
        {...workspaceAreaProps("workflows", 1)}
        className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
      >
        {workflowsMode && sidebarHost.slot !== null
          ? createPortal(definitionsSidebar, sidebarHost.slot)
          : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <WorkspacePageHeader data-chat-header electron={isElectron}>
            {breadcrumb}
            {environmentPicker}
            {fileActionsSlot}
          </WorkspacePageHeader>
          <div className="flex min-h-0 flex-1 flex-col">
            {editing ? editorBody : (runsBody ?? offline)}
          </div>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {runsBody !== null || firstWorkflowId === undefined ? (
          <>
            <WorkspacePageHeader data-chat-header electron={isElectron}>
              {breadcrumb}
              {environmentPicker}
            </WorkspacePageHeader>
            <div className="flex min-h-0 flex-1 flex-col">{runsBody ?? offline}</div>
          </>
        ) : (
          <WorkflowInbox
            environmentIds={[firstWorkflowId, ...otherWorkflowIds]}
            scope={queue ? "needs-you" : "all"}
            selectedRun={
              search.run === undefined
                ? null
                : {
                    environmentId:
                      search.env === undefined || staleUnknownEnv
                        ? null
                        : EnvironmentId.make(search.env),
                    runId: search.run,
                  }
            }
            onOpenRun={(target) =>
              go({ env: target.environmentId, run: target.runId, view: "all" })
            }
            pane={pane}
            onPaneChange={(target, next) =>
              select({ env: target.environmentId, ...viewParam, run: target.runId, ...next })
            }
            onOpenDefinitions={(environmentId, workflowName) =>
              openDefinitions(null, environmentId ?? search.env, workflowName)
            }
          />
        )}
      </div>
    </SidebarInset>
  );
}
