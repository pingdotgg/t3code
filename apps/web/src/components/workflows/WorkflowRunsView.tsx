import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type WorkflowRunsSnapshot,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { WorkflowIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useEffect, useState, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { isElectron } from "../../env";
import { isTerminalFocused } from "../../lib/terminalFocus";
import {
  closeWorkflowRunTab,
  selectThreadRightPanelState,
  useRightPanelStore,
  WORKFLOWS_PANEL_REF,
} from "../../rightPanelStore";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { RightPanelTabs } from "../RightPanelTabs";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  RelativeLabel,
  WorkflowChip,
  WorkflowRunFeed,
  WorkflowRunSkeleton,
  WorkflowStateWord,
  type WorkflowThreadTarget,
} from "./WorkflowRunFeed";
import type { WorkflowPaneTab } from "./workflowPane.logic";
import { WorkflowReferenceChip } from "./WorkflowReferences";
import {
  allWorkflowRunNodes,
  defaultWorkflowListTab,
  defaultWorkflowRunId,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowQuestionKinds,
  workflowReferenceThreadId,
  workflowRunAskingKind,
  workflowRunAsksKind,
  workflowRunLists,
  workflowRunNow,
  workflowTriggerLine,
  type WorkflowListTab,
  type WorkflowRunNode,
  workflowRunInvolves,
} from "@t3tools/client-runtime/workflows";

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();
const EMPTY_SNAPSHOT: WorkflowRunsSnapshot = { runs: [], workflows: [], questions: [] };

const runRowFocusOrigin = (origin: HTMLElement | null) =>
  origin?.hasAttribute("data-workflow-run-row") ? origin : null;

export function getWorkflowsShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";
const EVERY_WORKFLOW = "";
// Never a kind: the questions of no kind are filtered by the empty kind.
const EVERY_KIND = "*";
const QUESTION_KIND_KEY = "t3code:workflows:question-kind";
const TABS: ReadonlyArray<{ readonly value: WorkflowListTab; readonly label: string | Msg }> = [
  {
    value: "needs-you",
    label: msg({ context: "tab: workflow runs that wait on the user" })`Needs you`,
  },
  { value: "running", label: msg({ context: "tab: workflow runs under way" })`Running` },
  { value: "all", label: msg({ context: "tab: every workflow run" })`All` },
];
const NOTHING: Record<WorkflowListTab, string> = {
  "needs-you": msg("Nothing waits on you."),
  running: msg("Nothing is running."),
  all: msg("No runs yet."),
};

export function WorkflowsEmpty({
  title,
  description,
}: {
  readonly title: string;
  readonly description: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <WorkflowIcon />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

/** One environment's runs: the list to pick from, and the picked run told as a feed. */
export function WorkflowRunsView({
  environmentId,
  selectedRunId,
  paneOpen,
  shownTab,
  onSelect,
  onOpenThread,
  onOpenReference,
  onOpenDefinitions,
}: {
  readonly environmentId: EnvironmentId;
  readonly selectedRunId: string | null;
  /** Something is open beside the run, so the list makes room below `xl`. */
  readonly paneOpen: boolean;
  /** What shows beside the run, so what opened it can say so. */
  readonly shownTab: WorkflowPaneTab | null;
  readonly onSelect: (runId: string | null) => void;
  readonly onOpenThread: (runId: string, thread: WorkflowThreadTarget) => void;
  readonly onOpenReference: (
    runId: string,
    reference: WorkflowRunSubject,
    opener: HTMLButtonElement,
  ) => void;
  readonly onOpenDefinitions: () => void;
}) {
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const snapshot = live.data ?? EMPTY_SNAPSHOT;
  const [pickedTab, setPickedTab] = useState<WorkflowListTab | null>(null);
  const [workflow, setWorkflow] = useState(EVERY_WORKFLOW);
  const [pickedKind, setPickedKind] = useLocalStorage(QUESTION_KIND_KEY, EVERY_KIND, Schema.String);
  const gt = useGT();
  const m = useMessages();
  const [showSkipped, setShowSkipped] = useState(false);
  const wide = useMediaQuery("md");
  // Mirrors the list's own breakpoints below: where it shows, the run sits beside it.
  const listBeside = useMediaQuery(paneOpen ? "xl" : "md");
  const panel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, WORKFLOWS_PANEL_REF),
  );
  const panelOpen = panel.isOpen;
  const surface = panel.surfaces[0];
  const panelRun =
    surface?.kind === "workflow-run" && surface.environmentId === environmentId ? surface : null;
  const panelRunExists =
    panelRun !== null && snapshot.runs.some((run) => run.runId === panelRun.runId);
  const rememberedRunId =
    !panelOpen && selectedRunId === null && panelRunExists ? panelRun.runId : null;
  const staleSurfaceId = selectedRunId === null && !panelRunExists ? panelRun?.id : undefined;
  // A broken file is said even where nothing has run, or its workflows would just seem missing.
  const problemAlert =
    snapshot.definition?.problem == null ? null : (
      <div
        role="alert"
        className="flex shrink-0 items-center gap-3 border-b bg-destructive/4 px-4 py-2 text-xs"
      >
        <span className="min-w-0 flex-1 text-muted-foreground">
          <T>
            <span className="font-medium text-destructive-foreground">
              A workflow file has a problem.
            </span>{" "}
            The last version that did keeps running.
          </T>
        </span>
        <Button size="xs" variant="outline" onClick={onOpenDefinitions}>
          <T>Open the file</T>
        </Button>
      </div>
    );
  const withProblem = (empty: ReactNode) =>
    problemAlert === null ? (
      empty
    ) : (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {problemAlert}
        {empty}
      </div>
    );
  const notHere = (
    <WorkflowsEmpty
      title={gt`This run is not here`}
      description={
        <T>
          This environment has no run with that link.{" "}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2 hover:text-foreground"
            onClick={() => onSelect(null)}
          >
            Back to the runs
          </button>
        </T>
      }
    />
  );
  // A skipped run opened by its link is shown all the same.
  const openedSkipped = snapshot.runs.some(
    (run) => run.runId === selectedRunId && run.status === "skipped",
  );
  const visible = listedWorkflowRuns(snapshot.runs, showSkipped || openedSkipped);
  const groups = groupWorkflowRuns(snapshot.workflows, visible.runs, snapshot.questions);
  const lists = workflowRunLists(groups);
  const all = allWorkflowRunNodes(groups);
  const section = groups.workflows.find((candidate) => candidate.name === workflow) ?? null;
  // With a workflow picked, the list holds only its runs, so count only its skipped ones.
  const skipped = listedWorkflowRuns(
    section === null ? snapshot.runs : snapshot.runs.filter((run) => run.workflow === section.name),
    false,
  ).skipped;
  // A run that another invoked is not in the list itself; the one it is part of stands for it.
  const listedFor = (node: WorkflowRunNode | null): string | null => {
    if (node === null) return null;
    const parent = all.find((candidate) => candidate.run.runId === node.run.parentRunId);
    return parent === undefined ? node.run.runId : listedFor(parent);
  };
  // A run the address names is that run or none: another one's buttons would act on the wrong run.
  const selected =
    selectedRunId === null ? null : (all.find((node) => node.run.runId === selectedRunId) ?? null);
  // A run opened by its link is shown in a list that has it, so the list never points at nothing.
  const opening = defaultWorkflowListTab(groups);
  const holds = (candidate: WorkflowListTab) =>
    lists[candidate].some((node) => node.run.runId === listedFor(selected));
  const tab =
    pickedTab ??
    (selectedRunId === null || holds(opening) ? opening : holds("running") ? "running" : "all");
  const ofWorkflow = lists[tab].filter(
    (node) => section === null || workflowRunInvolves(node, section.name),
  );
  // The pick stays when its last question is answered: the rest must not appear in its place.
  const kind = tab === "needs-you" ? pickedKind : EVERY_KIND;
  const kinds =
    tab === "needs-you"
      ? workflowQuestionKinds(
          [{ workflows: snapshot.workflows, nodes: ofWorkflow }],
          kind === EVERY_KIND ? null : kind,
        )
      : [];
  const kindLabel = (candidate: (typeof kinds)[number]) =>
    candidate.label ?? gt({ context: "workflow questions that have no kind" })`Other`;
  // The first run among these that itself asks a question listed under the kind.
  const askingKind = (nodes: ReadonlyArray<WorkflowRunNode>, asked: string) =>
    workflowRunAskingKind(snapshot.workflows, nodes, asked);
  const openRunId = listedFor(selected);
  // The run that is open stays listed whatever it asks, as one opened by its link may ask
  // another kind: the list never points at nothing.
  const listed =
    kind === EVERY_KIND
      ? ofWorkflow
      : ofWorkflow.filter(
          (node) =>
            workflowRunAsksKind(snapshot.workflows, node, kind) || node.run.runId === openRunId,
        );
  // With no run named, the one shown is one the list has: with a kind picked, one that asks it.
  const fallback = all.find((node) => node.run.runId === defaultWorkflowRunId(groups)) ?? null;
  const shown =
    selectedRunId !== null
      ? selected
      : kind === EVERY_KIND
        ? fallback !== null && listed.some((node) => node.run.runId === listedFor(fallback))
          ? fallback
          : (listed[0] ?? null)
        : askingKind(listed, kind);
  const pickKind = (next: string) => {
    setPickedKind(next);
    // Held here, so answering the kind's last question does not move the list on.
    setPickedTab("needs-you");
    if (selected === null || next === EVERY_KIND) return;
    // The open run would keep another kind's question and its answers beside the narrowed list,
    // so the address moves to a run that asks this kind, or to none.
    if (askingKind([selected], next)?.run.runId === selected.run.runId) return;
    onSelect(askingKind(ofWorkflow, next)?.run.runId ?? null);
  };
  const openListed = (runId: string | null) => {
    // Once its question is answered the run waits in no list, and the address alone would move
    // the list on to All: a run picked under a kind holds the list here, as picking the kind does.
    if (kind !== EVERY_KIND) setPickedTab("needs-you");
    // A run listed for a question a run it invoked asks opens on that run: its own questions are
    // of another kind, and would stand with their answers beside the narrowed list.
    const row = kind === EVERY_KIND ? undefined : listed.find((node) => node.run.runId === runId);
    onSelect((row === undefined ? null : askingKind([row], kind)?.run.runId) ?? runId);
  };
  const empty = snapshot.runs.length === 0 && snapshot.workflows.length === 0;
  const targetRunId =
    empty || (selectedRunId === null && !wide) ? null : (shown?.run.runId ?? selectedRunId);
  const targetTitle = shown?.run.title ?? gt`Workflow run`;
  const ready = Boolean(live.data && !live.error);
  const named = selectedRunId !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the right panel store's tab on the run shown
  useEffect(() => {
    if (!ready || rememberedRunId !== null) return;
    const panels = useRightPanelStore.getState();
    if (targetRunId !== null) {
      panels.openWorkflowRun(WORKFLOWS_PANEL_REF, {
        environmentId,
        runId: targetRunId,
        title: targetTitle,
      });
      if (named) panels.show(WORKFLOWS_PANEL_REF);
    } else if (staleSurfaceId !== undefined) {
      panels.closeSurface(WORKFLOWS_PANEL_REF, staleSurfaceId);
    }
  }, [environmentId, named, ready, rememberedRunId, staleSurfaceId, targetRunId, targetTitle]);
  if (live.error) {
    return <WorkflowsEmpty title={gt`Could not load workflow runs`} description={live.error} />;
  }
  const listColumn = cn(
    "min-h-0 min-w-0 flex-1 flex-col",
    selectedRunId === null || !panelOpen ? "flex" : "hidden",
    paneOpen ? "xl:flex" : "md:flex",
  );
  const panelMode = selectedRunId === null || listBeside ? "inline" : "embedded";
  if (!live.data) {
    return (
      <div role="status" className="flex min-h-0 min-w-0 flex-1">
        <span className="sr-only">
          <T>Loading workflow runs…</T>
        </span>
        <div className={listColumn}>
          <WorkflowRunListSkeleton />
        </div>
        {panelOpen && surface?.kind === "workflow-run" ? (
          <WorkflowRunPanel
            environmentId={environmentId}
            mode={panelMode}
            onClose={() => onSelect(null)}
          >
            <ScrollArea className="@container/feed min-h-0 min-w-0 flex-1">
              <WorkflowRunSkeleton />
            </ScrollArea>
          </WorkflowRunPanel>
        ) : wide && listBeside ? (
          <div
            aria-hidden
            data-slot="workflow-run-placeholder"
            className="flex min-h-0 shrink-0 flex-col border-l border-border/60"
            style={{ width: readWorkflowRunPanelWidth() }}
          >
            <ScrollArea className="@container/feed min-h-0 min-w-0 flex-1">
              <WorkflowRunSkeleton />
            </ScrollArea>
          </div>
        ) : null}
      </div>
    );
  }
  // A link to a run says it is not here, even where nothing has run at all.
  if (empty && selectedRunId !== null) {
    return withProblem(notHere);
  }
  if (empty) {
    return withProblem(
      <WorkflowsEmpty
        title={gt`No workflow runs yet`}
        description={
          <T>
            A workflow ties agents, code, schedules and questions to you into one run that survives
            restarts. Write one under{" "}
            <button
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              onClick={onOpenDefinitions}
            >
              Definitions
            </button>
            , or ask an agent to.{" "}
            <a
              href={WORKFLOWS_GUIDE_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              Read the guide
            </a>
          </T>
        }
      />,
    );
  }
  const currentRunId = listedFor(
    panelOpen || named ? shown : (all.find((node) => node.run.runId === rememberedRunId) ?? null),
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {problemAlert}
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Below md there is room for one of the two: the list, or the run picked from it. */}
        <div className={listColumn}>
          <div className="space-y-2 p-2 pb-1">
            <ToggleGroup
              aria-label={gt`Which runs`}
              className="w-full *:flex-1"
              value={[tab]}
              onValueChange={(next) => {
                const value = TABS.find((candidate) => candidate.value === next[0]);
                if (value !== undefined) setPickedTab(value.value);
              }}
            >
              {TABS.map(({ value, label }) => (
                <Toggle key={value} value={value}>
                  {m(label)}
                </Toggle>
              ))}
            </ToggleGroup>
            {groups.workflows.length > 1 ? (
              <Select
                value={workflow}
                onValueChange={(value) => setWorkflow(value ?? EVERY_WORKFLOW)}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt({ context: "picker that filters runs by workflow" })`Workflow`}
                >
                  <SelectValue>
                    {section === null
                      ? gt`All ${{ count: groups.workflows.length }} workflows`
                      : section.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={EVERY_WORKFLOW}>
                    <T>All workflows</T>
                  </SelectItem>
                  {groups.workflows.map((candidate) => (
                    <SelectItem key={candidate.name} value={candidate.name}>
                      <span className="flex items-center gap-2">
                        <WorkflowChip name={candidate.name} />
                        {candidate.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {kinds.length === 0 ? null : (
              <Select value={kind} onValueChange={(value) => pickKind(value ?? EVERY_KIND)}>
                <SelectTrigger
                  size="sm"
                  aria-label={gt({
                    context: "picker that filters workflow runs by the kind of question they ask",
                  })`Kind of question`}
                >
                  <SelectValue>
                    {kind === EVERY_KIND
                      ? gt`All kinds`
                      : kinds
                          .filter((candidate) => candidate.kind === kind)
                          .map((candidate) => `${kindLabel(candidate)} ${candidate.count}`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={EVERY_KIND}>
                    <T>All kinds</T>
                  </SelectItem>
                  {kinds.map((candidate) => (
                    <SelectItem key={candidate.kind} value={candidate.kind}>
                      <span className="flex w-full items-center gap-2">
                        <span className="min-w-0 flex-1 truncate">{kindLabel(candidate)}</span>
                        <span className="text-muted-foreground tabular-nums">
                          {candidate.count}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
            {section === null ? null : (
              <p className="px-1 text-xs text-muted-foreground">
                {workflowTriggerLine(section, m)}
              </p>
            )}
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <nav aria-label={gt`Workflow runs`} className="p-2 pt-1">
              {listed.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  {section?.neverRan
                    ? gt`Has not run yet.`
                    : kind === EVERY_KIND
                      ? m(NOTHING[tab])
                      : gt`No questions of this kind wait on you.`}
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {listed.map((node) => (
                    <WorkflowRunListItem
                      key={node.run.runId}
                      node={node}
                      current={node.run.runId === currentRunId}
                      subjectOpen={
                        node.run.runId === selectedRunId && subjectShows(node.run.subject, shownTab)
                      }
                      onSelect={openListed}
                      onOpenSubject={(subject, opener) =>
                        onOpenReference(node.run.runId, subject, opener)
                      }
                    />
                  ))}
                </ul>
              )}
              {tab === "all" && skipped > 0 && !openedSkipped ? (
                <div className="flex justify-center pt-2">
                  <Button size="xs" variant="ghost" onClick={() => setShowSkipped(!showSkipped)}>
                    {showSkipped ? gt`Hide skipped` : gt`Show ${{ count: skipped }} skipped`}
                  </Button>
                </div>
              ) : null}
            </nav>
          </ScrollArea>
        </div>
        {(shown === null && selectedRunId === null) || (selectedRunId === null && !wide) ? null : (
          <WorkflowRunPanel
            environmentId={environmentId}
            mode={panelMode}
            onClose={() => onSelect(null)}
          >
            <ScrollArea className="@container/feed min-h-0 min-w-0 flex-1">
              {shown === null ? (
                notHere
              ) : (
                <WorkflowRunFeed
                  key={shown.run.runId}
                  environmentId={environmentId}
                  node={shown}
                  parent={all.find((node) => node.run.runId === shown.run.parentRunId)?.run ?? null}
                  shownTab={shownTab}
                  onSelect={onSelect}
                  onOpenThread={(thread) => onOpenThread(shown.run.runId, thread)}
                  onOpenReference={(reference, opener) =>
                    onOpenReference(shown.run.runId, reference, opener)
                  }
                />
              )}
            </ScrollArea>
          </WorkflowRunPanel>
        )}
      </div>
    </div>
  );
}

const SKELETON_RUNS = ["w-3/5", "w-2/5", "w-1/2", "w-2/3"];
const WORKFLOW_RUN_PANEL_WIDTH_KEY = "t3code:workflow-run-panel-width";

function readWorkflowRunPanelWidth(): number {
  const fallback = typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2);
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(WORKFLOW_RUN_PANEL_WIDTH_KEY);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 320 && parsed <= window.innerWidth - 200) {
      return parsed;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function WorkflowRunListSkeleton() {
  return (
    <div aria-hidden className="flex min-h-0 flex-1 flex-col">
      <div className="p-2 pb-1">
        <Skeleton shape="card" className="h-7 w-full" />
      </div>
      <ul className="space-y-0.5 p-2 pt-1">
        {SKELETON_RUNS.map((width) => (
          <li key={width} className="flex flex-col gap-0.5 px-2 py-1.5">
            <span className="flex h-4 items-center gap-1.5">
              <Skeleton className="size-4 shrink-0" />
              <Skeleton shape="pill" className="h-3 w-24" />
              <Skeleton shape="pill" className="ms-auto h-3 w-10" />
            </span>
            <span className={cn("flex h-5 items-center", width)}>
              <Skeleton shape="pill" className="h-3.5 w-full" />
            </span>
            <span className="flex h-4 items-center">
              <Skeleton shape="pill" className="h-3 w-1/3" />
              <Skeleton shape="pill" className="ms-auto h-3 w-12" />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The app's right panel, holding the run shown as its one tab. */
function WorkflowRunPanel({
  environmentId,
  mode,
  onClose,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly mode: "inline" | "embedded";
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const panel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, WORKFLOWS_PANEL_REF),
  );
  const surface = panel.surfaces[0];
  if (!panel.isOpen || surface?.kind !== "workflow-run") return null;
  const close = () => {
    closeWorkflowRunTab();
    onClose();
  };
  return (
    <RightPanelTabs
      mode={mode}
      restoreFocusOnUnmount={runRowFocusOrigin}
      keybindings={keybindings}
      getShortcutContext={getWorkflowsShortcutContext}
      widthStorageKey={WORKFLOW_RUN_PANEL_WIDTH_KEY}
      defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
      surfaces={panel.surfaces}
      environmentId={environmentId}
      activeSurfaceId={surface.id}
      pendingSurfaceIds={EMPTY_SET}
      previewSessions={EMPTY_RECORD}
      desktopByTabId={EMPTY_RECORD}
      terminalLabelsById={EMPTY_MAP}
      onActivate={() => undefined}
      onCloseSurface={close}
      onCloseSelectedSurfaces={close}
      onCloseOtherSurfaces={() => undefined}
      onCloseSurfacesToRight={() => undefined}
      onCloseAllSurfaces={close}
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDevice={() => undefined}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      {children}
    </RightPanelTabs>
  );
}

/** Whether `shown` is the subject's tab: a thread's is its transcript, as `onOpenReference` opens it. */
function subjectShows(subject: WorkflowRunSubject | undefined, shown: WorkflowPaneTab | null) {
  if (subject === undefined || shown === null) return false;
  return "thread" in shown
    ? shown.thread === workflowReferenceThreadId(subject)
    : shown.kind === subject.kind && shown.key === subject.key;
}

/** A run in the thread list's own shape: which workflow, its state in a word, and what it is at. */
function WorkflowRunListItem({
  node,
  current,
  subjectOpen,
  onSelect,
  onOpenSubject,
}: {
  readonly node: WorkflowRunNode;
  readonly current: boolean;
  /** The run's subject shows beside it now. */
  readonly subjectOpen: boolean;
  readonly onSelect: (runId: string | null) => void;
  readonly onOpenSubject: (subject: WorkflowRunSubject, opener: HTMLButtonElement) => void;
}) {
  const { run } = node;
  const about = run.subject;
  const m = useMessages();
  return (
    <li className={cn("rounded-lg", current ? "bg-accent" : undefined)}>
      <button
        type="button"
        data-workflow-run-row
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
          current ? undefined : "hover:bg-accent/50",
        )}
        onClick={() => onSelect(run.runId)}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <WorkflowChip name={run.workflow} />
          <span className="min-w-0 flex-1 truncate">{run.workflow}</span>
          <WorkflowStateWord node={node} />
        </span>
        <span className="truncate text-sm text-foreground">{run.title}</span>
        <span className="flex min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{workflowRunNow(node, m)}</span>
          <span className="shrink-0">
            <RelativeLabel value={run.updatedAt} />
          </span>
        </span>
      </button>
      {about === undefined ? null : (
        <div className="flex min-w-0 px-2 pb-1.5">
          <WorkflowReferenceChip
            reference={about}
            small
            open={subjectOpen}
            onOpen={(opener) => onOpenSubject(about, opener)}
          />
        </div>
      )}
    </li>
  );
}
