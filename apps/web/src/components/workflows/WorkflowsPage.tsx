import { useAtomValue } from "@effect/atom-react";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId, type WorkflowRunSubject } from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FileCode2Icon } from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEvent,
} from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import {
  closeWorkflowRunTab,
  selectThreadRightPanelState,
  useRightPanelStore,
  WORKFLOWS_PANEL_REF,
} from "~/rightPanelStore";
import { isRightPanelShortcutBlockedByContextMenu } from "~/shortcuts/rightPanelShortcuts";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { canReturnFocusTo, workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { wakeLinkedThreadEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useWorkflowEnvironmentIds } from "./useWorkflowEnvironmentIds";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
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
import { getWorkflowsShortcutContext, WorkflowRunsView, WorkflowsEmpty } from "./WorkflowRunsView";
import WorkflowPane from "./WorkflowPane";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

const COPY_PATH = "copy-path";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** Show the definition files instead of the runs: all of them, or `file` in the editor. */
  readonly definitions?: boolean;
  readonly file?: string | undefined;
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
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const turnedOff =
    asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked);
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
    asked !== null && environmentId === null && !turnedOff
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const run = search.run === undefined ? {} : { run: search.run };
  const editing = search.definitions === true || search.file !== undefined;
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const wide = useMediaQuery("md");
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
  // The run stays in the address, so the breadcrumb back to the runs reopens it.
  const openDefinitions = (file: string | null) =>
    go({ ...env, ...run, definitions: true, ...(file === null ? {} : { file }) });
  // What is open beside the run, which belongs to the run: picking another one closes it.
  const pane: WorkflowPaneState =
    environmentId === null || editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const paneOpen = pane.pane !== undefined;
  const shownTab = activeWorkflowPaneTab(pane);
  // Opening something pins the run it is from, so the address keeps naming the run it belongs to.
  // A tab of another run's starts a pane of that run's own.
  const paneOpener = useRef<HTMLButtonElement | null>(null);
  const togglePane = (
    runId: string,
    tab: Parameters<typeof toggleWorkflowPaneTab>[1],
    opener: HTMLButtonElement | null = null,
  ) => {
    if (!paneOpen || runId !== search.run) paneOpener.current = opener;
    select({ ...env, run: runId, ...toggleWorkflowPaneTab(runId === search.run ? pane : {}, tab) });
  };
  const restorePaneFocus = useStableCallback((origin: HTMLElement | null) => {
    const opener = paneOpener.current;
    paneOpener.current = null;
    const { byThreadKey } = useRightPanelStore.getState();
    // Closing the run removes both panes. The opener can reappear when only the companion closes.
    if (!selectThreadRightPanelState(byThreadKey, WORKFLOWS_PANEL_REF).isOpen) return null;
    return opener && canReturnFocusTo(opener) ? opener : origin;
  });
  const selectRun = (runId: string | null) =>
    select({ ...env, ...(runId === null ? {} : { run: runId }) });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const runPanel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, WORKFLOWS_PANEL_REF),
  );
  const panelRun = runPanel.surfaces[0];
  const runPanelAvailable =
    environmentId !== null &&
    !editing &&
    panelRun?.kind === "workflow-run" &&
    panelRun.environmentId === environmentId;
  const runPanelOpen = runPanelAvailable && runPanel.isOpen && (wide || search.run !== undefined);
  const toggleRunPanel = () => {
    if (!runPanelAvailable) return;
    if (runPanelOpen) {
      closeWorkflowRunTab();
      selectRun(null);
    } else selectRun(panelRun.runId);
  };
  const onRightPanelKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || !runPanelAvailable) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getWorkflowsShortcutContext(), rightPanelOpen: runPanelOpen },
    });
    if (command === "rightPanel.close" && !runPanelOpen) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    toggleRunPanel();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document right panel shortcut
  useEffect(() => {
    document.addEventListener("keydown", onRightPanelKeyDown);
    return () => document.removeEventListener("keydown", onRightPanelKeyDown);
  }, []);

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Below md there is room for one thing, and an open pane is that thing. */}
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col bg-background",
            paneOpen ? "hidden md:flex" : "flex",
          )}
        >
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={!paneOpen}
            className="border-b"
          >
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current={!editing}>
                {editing ? (
                  <button
                    type="button"
                    onClick={() => go({ ...env, ...run })}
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
            {(connected.length > 1 && environmentId !== null) ||
            ((away !== null || turnedOff) && connected.length > 0) ? (
              <Select
                value={environmentId ?? asked}
                onValueChange={(value) => {
                  if (value !== null) select({ env: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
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
              <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
            )}
            {environmentId === null || editing ? null : (
              <Button size="sm" variant="outline" onClick={() => openDefinitions(null)}>
                <FileCode2Icon />
                <T context="workflow definition files">Definitions</T>
              </Button>
            )}
            {environmentId === null || editing ? null : (
              <div
                className="flex items-center gap-1 [-webkit-app-region:no-drag]"
                data-workspace-titlebar-controls
              >
                <PanelLayoutControls
                  showTerminalControl={false}
                  showThreadPanelControl={false}
                  terminalAvailable={false}
                  terminalOpen={false}
                  terminalShortcutLabel={null}
                  threadPanelOpen={false}
                  threadPanelPresentation="inline"
                  threadPanelShortcutLabel={null}
                  onToggleThreadPanel={() => undefined}
                  rightPanelAvailable={runPanelAvailable}
                  rightPanelOpen={runPanelOpen}
                  rightPanelShortcutLabel={shortcutLabelForCommand(
                    keybindings,
                    "rightPanel.toggle",
                  )}
                  rightPanelUnavailableLabel={gt`Select a run first`}
                  onToggleTerminal={() => undefined}
                  onToggleRightPanel={toggleRunPanel}
                />
              </div>
            )}
          </WorkspacePageHeader>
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
              />
            </Suspense>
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
            <WorkflowRunsView
              key={environmentId}
              onOpenDefinitions={() => openDefinitions(null)}
              environmentId={environmentId}
              selectedRunId={search.run ?? null}
              paneOpen={paneOpen}
              shownTab={shownTab}
              onSelect={selectRun}
              onOpenThread={(runId, thread) => {
                const tab = {
                  thread: thread.threadId,
                  ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                };
                const shown = activeWorkflowPaneTab(
                  toggleWorkflowPaneTab(runId === search.run ? pane : {}, tab),
                );
                // The click that opens a transcript on a machine this client is not connected to
                // is what may start that machine; closing the tab, or a restored one, does not.
                const on =
                  thread.environmentId === null ? null : EnvironmentId.make(thread.environmentId);
                if (
                  on !== null &&
                  on !== environmentId &&
                  !connectedIds.includes(on) &&
                  shown !== null &&
                  "thread" in shown &&
                  shown.thread === thread.threadId &&
                  shown.env === thread.environmentId
                ) {
                  wakeLinkedThreadEnvironment({
                    viaEnvironmentId: environmentId,
                    environmentId: on,
                    threadId: ThreadId.make(thread.threadId),
                  });
                }
                togglePane(runId, tab);
              }}
              onOpenReference={(runId, reference: WorkflowRunSubject, opener) => {
                // A thread opens as an agent's does, as its transcript.
                const threadId = workflowReferenceThreadId(reference);
                togglePane(
                  runId,
                  threadId === null
                    ? { kind: reference.kind, key: reference.key }
                    : { thread: threadId },
                  opener,
                );
              }}
            />
          )}
        </div>
        {environmentId === null || !paneOpen ? null : (
          <PreviewPanelShell
            mode={wide ? "inline" : "embedded"}
            restoreFocusOnUnmount={restorePaneFocus}
            widthStorageKey="t3code:workflow-pane-width"
            defaultWidth={
              typeof window === "undefined" ? 640 : Math.min(672, Math.floor(window.innerWidth / 2))
            }
          >
            <aside aria-label={gt`Beside the run`} className="flex min-h-0 flex-1 flex-col">
              <WorkflowPane
                electron={isElectron}
                environmentId={environmentId}
                runId={search.run ?? null}
                state={pane}
                onChange={(next) => select({ ...env, ...run, ...next })}
              />
            </aside>
          </PreviewPanelShell>
        )}
      </div>
    </SidebarInset>
  );
}
