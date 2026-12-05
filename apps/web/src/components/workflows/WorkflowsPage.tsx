import { EnvironmentId } from "@t3tools/contracts";
import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FileCode2Icon } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type MouseEvent, type ReactNode } from "react";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useRightPanelStore, WORKFLOWS_PANEL_REF } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import {
  useWorkflowEnvironmentIds,
  useWorkflowSnapshots,
  useWorkflowsMode,
  useWorkflowsStarting,
} from "./useWorkflowEnvironmentIds";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarChromeHeader, SidebarModeSwitch } from "../sidebar/SidebarChrome";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { WorkflowInbox, WorkflowsColumns } from "./WorkflowInbox";
import { isWorkflowRunHeld } from "./workflowInbox.logic";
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
  const away =
    asked !== null && !workflowIds.includes(asked) && !turnedOff && !starting
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const definitionsEnvironmentId =
    asked !== null
      ? workflowIds.includes(asked)
        ? asked
        : null
      : primaryEnvironmentId !== null && workflowIds.includes(primaryEnvironmentId)
        ? primaryEnvironmentId
        : (workflowIds[0] ?? null);

  const needsLandingScope = !editing && search.view === undefined && search.run === undefined;
  const sources = useWorkflowSnapshots(needsLandingScope ? workflowIds : []);
  const settled = sources.every((source) => source.snapshot !== null || source.error !== null);
  const hasWaitingWork = sources.some(
    ({ snapshot }) =>
      snapshot !== null && (snapshot.questions.length > 0 || snapshot.runs.some(isWorkflowRunHeld)),
  );
  // Waiting work on any environment that has loaded settles it; only "nothing waits" needs them all.
  const landing =
    search.view ??
    (search.run !== undefined
      ? "all"
      : hasWaitingWork
        ? "queue"
        : settled && workflowIds.length > 0
          ? "all"
          : undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the landing scope in the URL so Back and reload keep it
  useEffect(() => {
    if (editing || search.view !== undefined || landing === undefined) return;
    void navigate({ to: "/workflows", search: { ...search, view: landing }, replace: true });
  }, [editing, landing, navigate, search]);
  // Re-show the right panel on every navigation to a run, even the one already selected.
  const arrival = useLocation({ select: (location) => location.state.__TSR_key });
  const namesRun = search.run !== undefined && !editing;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the right panel store's panel for the run an arriving address names
  useEffect(() => {
    if (namesRun && arrival !== undefined) useRightPanelStore.getState().show(WORKFLOWS_PANEL_REF);
  }, [arrival, namesRun]);
  const queue = landing === "queue" && !editing;
  const viewParam = landing === undefined ? {} : { view: landing };

  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  const env = search.env === undefined ? {} : { env: search.env };
  const run = search.run === undefined ? {} : { run: search.run };
  const switchView = (next: "all" | "queue") => {
    if (next === landing) return;
    go({ view: next });
  };
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    definitionsEnvironmentId ?? (search.file === undefined || turnedOff ? null : asked);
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
    const target = { environmentId: fileEnvironmentId, filePath: path, workspaceRoot: undefined };
    void api.contextMenu
      .show([{ id: COPY_PATH, label: gt`Copy path` }, ...fileMenu.buildItems(target)], {
        x: event.clientX,
        y: event.clientY,
      })
      .then((picked) => {
        if (picked === null) return;
        if (picked === COPY_PATH) return void navigator.clipboard.writeText(path);
        return fileMenu.activate(picked as FileContextMenuAction, target);
      });
  };
  // Keep the open run in the URL so the breadcrumb back reopens it.
  const openDefinitions = (file: string | null, environmentId: string | undefined) =>
    go({
      ...(environmentId === undefined ? {} : { env: environmentId }),
      ...(environmentId === search.env ? run : {}),
      ...viewParam,
      definitions: true,
      ...(file === null ? {} : { file }),
    });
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
    editing &&
    ((connected.length > 1 && definitionsEnvironmentId !== null) ||
      ((away !== null || turnedOff) && connected.length > 0)) ? (
      <Select
        value={definitionsEnvironmentId ?? asked}
        onValueChange={(value) => {
          if (value !== null) select({ env: value, ...viewParam, definitions: true });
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
  const definitionsButton =
    workflowIds.length === 0 ? null : (
      <Button
        size="sm"
        variant="outline"
        aria-label={gt({ context: "workflow definition files" })`Definitions`}
        onClick={() => openDefinitions(null, search.env)}
      >
        <FileCode2Icon />
        <span className="hidden sm:inline">
          <T context="workflow definition files">Definitions</T>
        </span>
      </Button>
    );
  // The brand row spans the list column; the switch keeps the threads sidebar's width so it never moves.
  const columnHeader = (
    <div className="relative flex shrink-0 flex-col">
      <SidebarChromeHeader
        isElectron={isElectron}
        ownTrigger={false}
        trailing={
          definitionsButton === null ? undefined : (
            <div className="[[data-workflows-panel=hidden]_&]:wco:pr-(--workspace-native-controls-inset)">
              {definitionsButton}
            </div>
          )
        }
      />
      <div className="w-full border-r border-transparent md:w-(--sidebar-width)">
        <SidebarModeSwitch />
      </div>
    </div>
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
          away={away}
          onOpen={(file) => openDefinitions(file, fileEnvironmentId)}
          actions={fileActions}
        />
      </Suspense>
    ) : (
      (runsBody ?? offline)
    );

  if (editing || !workflowsMode) {
    return (
      <SidebarInset
        {...workspaceAreaProps("workflows", 1)}
        className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {workflowsMode ? (
            <WorkflowsChromeHeader
              trailing={
                <div className="flex min-w-0 flex-1 items-center gap-3 pr-(--workspace-gutter-end) pl-(--workspace-gutter-start) md:pl-0 wco:pr-(--workspace-native-controls-inset)">
                  {breadcrumb}
                  {environmentPicker}
                  {fileActionsSlot}
                </div>
              }
            />
          ) : (
            <WorkspacePageHeader electron={isElectron} className="border-b">
              {breadcrumb}
              {environmentPicker}
              {fileActionsSlot}
            </WorkspacePageHeader>
          )}
          {editing ? editorBody : (runsBody ?? offline)}
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 bg-background">
        {runsBody !== null || firstWorkflowId === undefined ? (
          <WorkflowsColumns header={columnHeader}>{runsBody ?? offline}</WorkflowsColumns>
        ) : (
          <WorkflowInbox
            environmentIds={[firstWorkflowId, ...otherWorkflowIds]}
            header={columnHeader}
            scope={queue ? "needs-you" : "all"}
            onScopeChange={(next) => switchView(next === "needs-you" ? "queue" : "all")}
            selectedRun={
              search.run === undefined
                ? null
                : {
                    environmentId: search.env === undefined ? null : EnvironmentId.make(search.env),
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
            onOpenDefinitions={(environmentId) =>
              openDefinitions(null, environmentId ?? search.env)
            }
          />
        )}
      </div>
    </SidebarInset>
  );
}

/** The Definitions page's top: the brand and mode switch at the threads sidebar's width, then its own. */
function WorkflowsChromeHeader({ trailing }: { readonly trailing: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-col border-b">
      <div
        className={cn(
          "flex h-[var(--workspace-topbar-height)] shrink-0 items-center",
          isElectron && "drag-region",
        )}
      >
        <div className="hidden min-w-0 border-r border-transparent md:block md:w-(--sidebar-width)">
          <SidebarChromeHeader isElectron={isElectron} />
        </div>
        {trailing}
      </div>
      <div className="w-full border-r border-transparent pb-1 md:w-(--sidebar-width)">
        <SidebarModeSwitch />
      </div>
    </div>
  );
}
