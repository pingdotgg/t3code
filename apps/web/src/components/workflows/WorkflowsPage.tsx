import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, type WorkflowRunSubject } from "@t3tools/contracts";
import { Link, Navigate, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { FileCode2Icon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useWorkflowEnvironmentIds, useWorkflowsStarting } from "./useWorkflowEnvironmentIds";
import { EnvironmentScopeMenu } from "../settings/SettingsScopeSentence";
import {
  ALL_ENVIRONMENTS_VALUE,
  settingsScopeEnvironmentLabel,
} from "../settings/settingsScopeAxis";
import { workflowRunKey, type WorkflowRunTarget } from "./workflowInbox.logic";
import { Button } from "../ui/button";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

const StoredEnvironment = Schema.NullOr(EnvironmentId);
const environmentSearch = (environmentId: EnvironmentId | null) =>
  environmentId === null ? { allEnvironments: true } : { env: environmentId };
const COPY_PATH = "copy-path";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  /** A run or file still names its owner when opened from the combined list. */
  readonly allEnvironments?: boolean;
  readonly run?: string | undefined;
  /** The list to return to from a file, which always opens on its own server. */
  readonly definitions?: boolean | "all";
  readonly file?: string | undefined;
  /** Only what needs you, worked through as a queue, instead of every run. */
  readonly view?: "queue";
  /** The picked question's run shows in place of the question. */
  readonly detail?: "run";
}

export function WorkflowsPage() {
  const search = useSearch({ from: "/_chat/workflows" });
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const narrow = useMediaQuery("max-sm");
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const workflowIds = useWorkflowEnvironmentIds();
  const [remembered, remember] = useLocalStorage(
    "t3code:workflows:environment",
    null,
    StoredEnvironment,
  );
  const connected = environments.filter((environment) =>
    workflowIds.includes(environment.environmentId),
  );
  // Legacy links without an environment still resolve a run or file on the primary server first.
  const owner =
    search.env !== undefined
      ? EnvironmentId.make(search.env)
      : search.run !== undefined || search.file !== undefined
        ? ((connected.find((entry) => entry.environmentId === primaryEnvironmentId) ?? connected[0])
            ?.environmentId ?? null)
        : null;
  const restoring = useWorkflowsStarting(remembered);
  const savedFilter =
    remembered !== null &&
    (workflowIds.includes(remembered) ||
      (restoring && environments.some((entry) => entry.environmentId === remembered)))
      ? remembered
      : null;
  const all = search.allEnvironments === true || search.definitions === "all";
  const filter = all ? null : (owner ?? savedFilter);
  // An alert targets one server's definitions even when the breadcrumb returns to all runs.
  const definitionFilter = search.definitions === true ? (owner ?? filter) : filter;
  const asked = search.file === undefined ? definitionFilter : owner;
  const visible = (
    asked === null ? connected : connected.filter((entry) => entry.environmentId === asked)
  ).map((environment) => ({
    environmentId: environment.environmentId,
    label: settingsScopeEnvironmentLabel(environment, environments),
  }));
  const starting = useWorkflowsStarting(asked);
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  const available = visible.length > 0 && (asked === null || workflowIds.includes(asked));
  const environmentName = (id: EnvironmentId) => {
    const entry = environments.find((environment) => environment.environmentId === id);
    return entry === undefined ? id : settingsScopeEnvironmentLabel(entry, environments);
  };
  const away =
    asked !== null && !available && !turnedOff && !starting ? environmentName(asked) : null;
  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  const scope = environmentSearch(filter);
  const runSearch = ({ environmentId, runId }: WorkflowRunTarget) => ({
    ...scope,
    env: environmentId,
    run: runId,
  });
  const selectedRun =
    owner === null || search.run === undefined ? null : { environmentId: owner, runId: search.run };
  const runs = selectedRun === null ? scope : runSearch(selectedRun);
  const editing = Boolean(search.definitions) || search.file !== undefined;
  const queue = search.view === "queue" && !editing;
  const scopeView = queue ? { view: "queue" as const } : {};
  const runOpen = search.detail === "run";
  // Opening or closing what is in place of a question keeps the list, with its place, under it.
  const stay = { ...scopeView, ...(runOpen ? { detail: "run" as const } : {}) };
  // The two views are one list in two scopes; the list keeps its own pick across the switch.
  const switchView = (next: "all" | "queue") => {
    if ((next === "queue") === queue) return;
    go({ ...scope, ...(next === "queue" ? { view: "queue" as const } : {}) });
  };
  // A run opened in place of its question is a step Browser Back undoes; closing it does the same.
  const router = useRouter();
  // The history entry the run was opened from: Back returns there only from the entry it pushed,
  // not from an older one reached by Back or a saved link.
  const runDetailFrom = useRef<{ index: number; key: string } | null>(null);
  const openRunDetail = (target: WorkflowRunTarget) => {
    runDetailFrom.current = {
      index: router.state.location.state.__TSR_index,
      key: workflowRunKey(target),
    };
    // The entry under it names this run first: a pick in the list does not reach the address,
    // and Back would otherwise land on whatever run the address named before.
    void navigate({
      to: "/workflows",
      search: { ...runSearch(target), ...scopeView },
      replace: true,
    }).then(() => go({ ...runSearch(target), ...scopeView, detail: "run" }));
  };
  const closeRunDetail = (target: WorkflowRunTarget) => {
    const from = runDetailFrom.current;
    runDetailFrom.current = null;
    if (
      from !== null &&
      from.key === workflowRunKey(target) &&
      router.state.location.state.__TSR_index === from.index + 1
    ) {
      router.history.back();
    } else select({ ...runSearch(target), ...scopeView });
  };
  const sidebar = useSidebar();
  // Workflows wants the width the threads sidebar takes, in either view; leaving gives it back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the app sidebar while Workflows is open and restores it after
  useEffect(() => {
    const wasOpen = sidebar.open && !sidebar.isMobile;
    if (wasOpen) sidebar.setOpen(false);
    return () => {
      if (wasOpen) sidebar.setOpen(true);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per visit to Workflows
  }, []);
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId = search.file === undefined || turnedOff ? null : owner;
  const definitionSources =
    fileEnvironmentId === null ? visible : [{ environmentId: fileEnvironmentId, label: null }];
  const grouped = definitionSources.length > 1;
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null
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
  const openDefinitions = (file: string | null, environmentId = definitionFilter) => {
    const list = file === null ? environmentId : definitionFilter;
    go({
      ...(environmentId !== null && environmentId !== owner ? scope : runs),
      definitions: list === null ? "all" : true,
      ...(file === null ? {} : { file }),
      ...(environmentId === null ? {} : { env: environmentId }),
    });
  };
  // The linked item open in place of the detail, which belongs to the run: picking another closes it.
  const pane: WorkflowPaneState =
    !available || editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const shownTab = activeWorkflowPaneTab(pane);
  const togglePane = (
    target: WorkflowRunTarget,
    tab: Parameters<typeof toggleWorkflowPaneTab>[1],
  ) =>
    select({
      ...runSearch(target),
      ...stay,
      ...toggleWorkflowPaneTab(
        target.runId === search.run && target.environmentId === owner ? pane : {},
        tab,
      ),
    });
  const openReference = (target: WorkflowRunTarget, reference: WorkflowRunSubject) => {
    // A thread opens as an agent's does, as its transcript.
    const threadId = workflowReferenceThreadId(reference);
    togglePane(
      target,
      threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId },
    );
  };

  // Pin the resolved scope before a connection change can switch a run or draft to another server.
  if (search.env === undefined && owner !== null) {
    return <Navigate to="/workflows" search={{ ...search, env: owner }} replace />;
  }

  if (search.env === undefined && !all && remembered !== null && available) {
    return <Navigate to="/workflows" search={{ ...search, ...scope }} replace />;
  }

  // A reconnect changes the menu options, but the remaining rows still need their owner labels.
  const showPicker =
    connected.length > 0 &&
    (environments.filter((entry) => entry.serverConfig?.settings.workflowsEnabled).length > 1 ||
      (asked !== null && (asked === remembered || !available)));
  const separateFilters = narrow && showPicker;
  const filters = (
    <>
      {showPicker ? (
        <EnvironmentScopeMenu
          environmentValue={asked ?? ALL_ENVIRONMENTS_VALUE}
          environments={environments}
          options={connected}
          onChange={(value) => {
            const next = value === ALL_ENVIRONMENTS_VALUE ? null : EnvironmentId.make(value);
            const target = {
              to: "/workflows",
              search: {
                ...environmentSearch(next),
                ...(editing ? { definitions: true } : scopeView),
              },
              replace: true,
            } as const;
            // A canceled navigation can resolve too. Only remember the scope we reached.
            void navigate(target).then(() => {
              if (router.state.location.href === router.buildLocation(target).href) remember(next);
            });
          }}
        />
      ) : null}
      {!available || editing ? null : (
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
      )}
    </>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader electron={isElectron} className="border-b">
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current={!editing}>
                {editing ? (
                  <button
                    type="button"
                    onClick={() => go(runs)}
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
                        onClick={() => openDefinitions(null)}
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
                      <WorkspaceBreadcrumbText className="font-mono">
                        {search.file}
                      </WorkspaceBreadcrumbText>
                    </h1>
                  </WorkspaceBreadcrumbItem>
                </>
              )}
            </WorkspaceBreadcrumb>
            {separateFilters ? null : filters}
            {search.file === undefined ? null : (
              <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
            )}
            {!available || editing ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt({ context: "workflow definition files" })`Definitions`}
                onClick={() => openDefinitions(null)}
              >
                <FileCode2Icon />
                <span className="hidden sm:inline">
                  <T context="workflow definition files">Definitions</T>
                </span>
              </Button>
            )}
          </WorkspacePageHeader>
          {separateFilters ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1.5">
              {filters}
            </div>
          ) : null}
          {editing && (fileEnvironmentId !== null || available) ? (
            <Suspense
              fallback={
                <p className="p-6 text-sm text-muted-foreground" role="status">
                  <T>Loading the editor…</T>
                </p>
              }
            >
              <div
                className={cn(
                  "scrollbar-gutter-both",
                  grouped ? "min-h-0 flex-1 overflow-auto" : "contents",
                )}
              >
                {definitionSources.map(({ environmentId: owner, label }) => (
                  <section
                    key={owner}
                    className={
                      grouped ? "mx-auto w-full max-w-3xl space-y-1 p-4 sm:p-6" : "contents"
                    }
                  >
                    {!grouped ? null : <h2 className="truncate text-sm font-medium">{label}</h2>}
                    <WorkflowDefinitionEditor
                      environmentId={owner}
                      file={search.file ?? null}
                      away={away}
                      onOpen={(file) => openDefinitions(file, file === null ? undefined : owner)}
                      actions={fileActions}
                      grouped={grouped}
                    />
                  </section>
                ))}
              </div>
            </Suspense>
          ) : starting ? (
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
          ) : !available ? (
            <WorkflowsEmpty
              title={gt`No environment connected`}
              description={gt`Connect an environment to see its workflow runs.`}
            />
          ) : null}
          {/* Keep the pick when every server drops and another one comes back first. */}
          {editing ? null : (
            <WorkflowInbox
              key={filter ?? ""}
              environments={visible}
              scope={queue ? "needs-you" : "all"}
              selectedRun={selectedRun}
              showEnvironmentLabels={filter === null && showPicker}
              environmentError={(id) =>
                connectedIds.includes(id)
                  ? gt`Workflows are off`
                  : gt`${{ name: environmentName(id) }} is not connected`
              }
              runOpen={runOpen}
              onOpenRunDetail={openRunDetail}
              onCloseRunDetail={closeRunDetail}
              onOpenRun={(target) => go(runSearch(target))}
              shownTab={shownTab}
              onOpenReference={openReference}
              onCloseLinked={() => select({ ...runs, ...stay })}
              onOpenThread={(target, thread) =>
                togglePane(target, {
                  thread: thread.threadId,
                  ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                })
              }
              onOpenDefinitions={(environmentId) => openDefinitions(null, environmentId)}
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
