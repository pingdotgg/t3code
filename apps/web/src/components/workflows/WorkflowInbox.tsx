import { Atom } from "effect/reactivity";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
  workflowRunNow,
  workflowRunState,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type WorkflowRun,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CirclePauseIcon,
  CircleStopIcon,
  FileCode2Icon,
  ListFilterIcon,
  PlayIcon,
  MessageCircleQuestionMarkIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "~/env";
import { useClosedViewStore } from "../../closedViewStore";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { observeResize } from "../../lib/observeResize";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import {
  issueSurface,
  pullRequestSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  WORKFLOWS_PANEL_REF,
  type RightPanelSurface,
} from "../../rightPanelStore";
import { isRightPanelShortcutBlockedByContextMenu } from "../../shortcuts/rightPanelShortcuts";
import { useEnvironments } from "../../state/environments";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatRelativeTime } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { ComposerSurface } from "../chat/ComposerSurface";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../chat/composerFocusRedirect";
import { RightPanelTabs, type RightPanelTabsHandle } from "../RightPanelTabs";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Kbd } from "../ui/kbd";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInput, useSidebarMobile, useSidebarOpen } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { useWorkflowSidebarHost } from "../sidebar/workflowSidebarSlot";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useWorkflowSnapshots } from "./useWorkflowEnvironmentIds";
import {
  activeWorkflowPaneTab,
  closeWorkflowPaneTab,
  openWorkflowPaneTab,
  showWorkflowRunTab,
  toggleWorkflowPaneTab,
  WORKFLOW_RUN_TAB,
  type WorkflowPaneState,
  type WorkflowPaneTab,
} from "./workflowPane.logic";
import { WorkflowReferencePanel } from "./WorkflowReferences";
import WorkflowThreadPane from "./WorkflowThreadPane";
import {
  useWorkflowRunControls,
  WorkflowAge,
  WorkflowRunFeed,
  type WorkflowRunFeedAsk,
  type WorkflowThreadTarget,
} from "./WorkflowRunFeed";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import {
  cleanRunTitle,
  lastStepSegment,
  workflowInboxAllRuns,
  workflowInboxHeldRun,
  workflowInboxLinks,
  workflowInboxNext,
  workflowInboxQueue,
  workflowInboxRows,
  workflowInboxRunList,
  workflowInboxRunKey,
  workflowInboxRunRows,
  workflowInboxSources,
  workflowInboxRowKind,
  workflowInboxStep,
  workflowInboxTags,
  workflowInboxTier,
  workflowQuestionEvidence,
  WORKFLOW_INBOX_FILTER,
  WORKFLOW_INBOX_PAUSED_KIND,
  WORKFLOW_INBOX_TIERS,
  WORKFLOW_RUNS_FILTER,
  type WorkflowInboxAsk,
  type WorkflowInboxRow,
  type WorkflowInboxTier,
  type WorkflowRunsStatus,
} from "./workflowInbox.logic";

// A filter's "every" option. No ask kind, environment id or workflow name starts with a colon.
const EVERY = ":every";
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP: ReadonlyMap<string, string> = new Map();
const SKELETON_ROWS = Array.from({ length: 14 }, (_, index) => index);
const FINISHED_INITIAL_COUNT = 25;
const FINISHED_PAGE_COUNT = 30;
const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";

// Unsent reasons outlive the inbox, which unmounts while an environment reconnects.
const workflowReasonsAtom = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive);

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * The keys a page scrolls by, applied to what scrolls inside `region`. The views shown there
 * scroll an element of their own, so the focused region passes the keys on. False for other keys.
 */
function scrollReading(region: HTMLElement, event: KeyboardEvent): boolean {
  const scroller = [region, ...region.querySelectorAll<HTMLElement>("*")]
    .filter(
      (element) =>
        element.scrollHeight > element.clientHeight + 1 &&
        /(auto|scroll)/.test(getComputedStyle(element).overflowY),
    )
    .reduce<HTMLElement | null>(
      (largest, element) =>
        largest === null || element.clientHeight > largest.clientHeight ? element : largest,
      null,
    );
  if (scroller === null) return false;
  const page = scroller.clientHeight * 0.9;
  const by: Record<string, number> = {
    ArrowDown: 40,
    ArrowUp: -40,
    PageDown: page,
    PageUp: -page,
    " ": event.shiftKey ? -page : page,
  };
  const delta = by[event.key];
  if (event.key === "Home") scroller.scrollTop = 0;
  else if (event.key === "End") scroller.scrollTop = scroller.scrollHeight;
  else if (delta !== undefined) scroller.scrollBy({ top: delta });
  else return false;
  return true;
}

// Moving through the list keeps the picked row in view without recentring the list.
const keepInView = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest" });

const failureText = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as { problem?: unknown; message?: unknown };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
};

type FocusArea =
  /** The list, or nothing focused: every list key. */
  | "list"
  /** A reading region, the run's or the linked item's: its scroll keys, and moving on. */
  | "viewer"
  /** A control in the run or linked item with no use for letters: moving on, Esc back. */
  | "viewer-control"
  /** A field or letter-taking widget in the run or linked item: its keys alone. */
  | "viewer-widget"
  /** A field of the list or decision: its keys, and Esc back to the list. */
  | "field"
  /** A button, link or scroll area beside the list: moving on, Esc back to the list. */
  | "control"
  /** A widget beside the list that takes letters, such as a picker: its keys, and Esc back. */
  | "widget"
  /** Elsewhere on the Workflows page, such as its header: moving on. */
  | "page"
  | "outside";

// Widgets whose own keys include letters, by type-ahead or typing.
const LETTER_WIDGETS =
  "[role=combobox],[role=listbox],[role=menu],[role=menubar],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=grid],[role=tree],[role=treegrid],[role=slider],[role=spinbutton],[role=textbox],[role=searchbox],[role=application]";

const rowId = (key: string) => `workflow-inbox-${encodeURIComponent(key)}`;

interface Answered {
  /** The question's row as Needs you lists it, so it keeps its place there once answered. */
  readonly row: WorkflowInboxRow;
  readonly choice: string;
  readonly reason: string;
}

export type WorkflowsScope = "needs-you" | "approvals" | "all";

/** A run on one environment. The address can name a run without its environment. */
export interface WorkflowRunTarget {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

/** Whether `tab` in the pane beside the queue shows `reference`. */
const showsReference = (tab: WorkflowPaneTab | null, reference: WorkflowRunSubject) => {
  if (tab === null) return false;
  if ("thread" in tab) {
    const address = reference.address as { readonly threadId?: unknown } | null;
    return reference.kind === "thread" && address?.threadId === tab.thread;
  }
  return tab.kind === reference.kind && tab.key === reference.key;
};

/**
 * Two-column Workflows workspace: multi-environment list on the left, picked run or question in
 * the right panel beside it.
 */
export function WorkflowInbox({
  environmentIds,
  scope,
  onChangeView,
  selectedRun,
  onOpenRun,
  pane,
  onPaneChange,
  onOpenDefinitions,
}: {
  readonly environmentIds: readonly [EnvironmentId, ...EnvironmentId[]];
  readonly scope: WorkflowsScope;
  readonly onChangeView: (view: "approvals" | "all") => void;
  /** The run the address names: the list opens on it, and moves to it when it changes. */
  readonly selectedRun: {
    readonly environmentId: EnvironmentId | null;
    readonly runId: string;
  } | null;
  /** Shows another run, such as the one a run was started by. */
  readonly onOpenRun: (target: WorkflowRunTarget) => void;
  /** The tabs open beside the run the address names: its linked items and agent threads. */
  readonly pane: WorkflowPaneState;
  /** Names `target` in the address with `pane` beside it. */
  readonly onPaneChange: (target: WorkflowRunTarget, pane: WorkflowPaneState) => void;
  readonly onOpenDefinitions: (environmentId: EnvironmentId | null, workflowName?: string) => void;
}) {
  const gt = useGT();
  const wide = useMediaQuery("md");
  const [split, setSplit] = useState(false);
  const measureDetail = useStableCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const measure = () => setSplit(element.clientWidth >= 920);
    measure();
    return observeResize(element, measure);
  });
  const sources = useWorkflowSnapshots(environmentIds);
  const { environments } = useEnvironments();
  const environmentLabel = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label ?? id;
  const severalEnvironments = environmentIds.length > 1;
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const [queueFilter, setQueueFilter] = useState(WORKFLOW_INBOX_FILTER);
  const [runsFilter, setRunsFilter] = useState(WORKFLOW_RUNS_FILTER);
  // Mirror Threads' Settled shelf: Finished starts folded until opened, filtered, or targeted.
  const [collapsed, setCollapsed] = useState<ReadonlySet<WorkflowInboxTier>>(
    () => new Set<WorkflowInboxTier>(["finished"]),
  );
  const [finishedLimit, setFinishedLimit] = useState(FINISHED_INITIAL_COUNT);
  // The row itself, not its key: one closed elsewhere stays shown where it was.
  const [picked, setPicked] = useState<WorkflowInboxRow | null>(null);
  // On narrow screens the list and the detail take turns; a link to a run opens on the run.
  const [reading, setReading] = useState(selectedRun !== null);
  // Decisions are kept by question, so a draft or an answer is the same in either scope.
  const [answered, setAnswered] = useState<ReadonlyMap<string, Answered>>(() => new Map());
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const registry = useContext(RegistryContext);
  const reasonFor = (key: string) => registry.get(workflowReasonsAtom).get(key)?.trim() ?? "";
  const setReasons = useAtomSet(workflowReasonsAtom);
  const [armed, setArmed] = useState<{ readonly key: string; readonly choice: string } | null>(
    null,
  );
  const [inspected, setInspected] = useState<{
    readonly runKey: string;
    readonly key: string;
  } | null>(null);
  const [inspectorHost, setInspectorHost] = useState<HTMLDivElement | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const listSection = useRef<HTMLElement | null>(null);
  const sidebarHost = useWorkflowSidebarHost();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const filterInput = useRef<HTMLInputElement | null>(null);
  const reasonInput = useRef<HTMLTextAreaElement | null>(null);
  // A sibling tab's whole box, and its scrolling body that takes focus to be read.
  const viewerBox = useRef<HTMLDivElement | null>(null);
  const viewerScroll = useRef<HTMLDivElement | null>(null);
  const viewerFocusPending = useRef(false);
  // The run tab: its reading column and its action bar.
  const runBox = useRef<HTMLDivElement | null>(null);
  const runScroll = useRef<HTMLDivElement | null>(null);
  const runFocusPending = useRef(false);
  // An element hidden or inert while a tab showed, which takes focus back once it is not.
  const refocusUnder = useRef<HTMLElement | null>(null);
  // What opened the sibling tab with a pointer, which focus returns to; null for the keyboard.
  const openedFrom = useRef<HTMLElement | null>(null);
  const listbox = useRef<HTMLUListElement | null>(null);
  // Picks made by the person, so an answer that lands later knows whether they moved on.
  const picks = useRef(0);
  const detailSection = useRef<HTMLElement | null>(null);

  // Each environment's runs show as they arrive; one still loading says so in its own row.
  const settled = sources.every((source) => source.snapshot !== null || source.error !== null);
  const loaded = sources.flatMap(({ environmentId, snapshot }) =>
    snapshot === null ? [] : [{ environmentId, snapshot }],
  );
  const failed = sources.flatMap(({ environmentId, error }) =>
    error === null ? [] : [{ environmentId, error }],
  );
  const loadingIds = sources.flatMap(({ environmentId, snapshot, error }) =>
    snapshot === null && error === null ? [environmentId] : [],
  );
  const snapshot = loaded.length > 0 ? loaded : undefined;
  const allRuns = scope === "all";
  const approvals = scope === "approvals";
  const [previousScope, setPreviousScope] = useState(scope);
  if (previousScope !== scope) {
    setPreviousScope(scope);
    if (approvals) setPicked(null);
  }
  const waitingRows = (snapshot ?? []).flatMap(({ environmentId, snapshot: entry }) =>
    workflowInboxRows(environmentId, entry),
  );
  const decisions = waitingRows.filter(
    (row) => row.ask !== null && row.ask.view.choices.length > 0,
  );
  const approvalCount = decisions.filter((row) => !answered.has(row.key)).length;
  const open = approvals ? decisions : waitingRows;
  const openKeys = new Set(open.map((row) => row.key));
  /** A question still to decide here: open on the server and not answered in this session. */
  const askOpen = (ask: WorkflowInboxAsk | null): ask is WorkflowInboxAsk =>
    ask !== null && openKeys.has(ask.key) && !answered.has(ask.key);
  /** A Needs you row still waiting: its question open, or its run still paused for a person. */
  const rowWaits = (row: WorkflowInboxRow | undefined) =>
    row !== undefined && (row.ask === null ? openKeys.has(row.key) : askOpen(row.ask));
  const inboxSources = workflowInboxSources(snapshot ?? []);
  const nodeKey = (environmentId: EnvironmentId, runId: string) => `${environmentId}/${runId}`;
  const nodeByKey = new Map(
    inboxSources.flatMap(({ environmentId, groups }) =>
      allWorkflowRunNodes(groups).map((node) => [nodeKey(environmentId, node.run.runId), node]),
    ),
  );
  const nodeOf = (environmentId: EnvironmentId, runId: string) =>
    nodeByKey.get(nodeKey(environmentId, runId));
  // A run another invoked is reached through the piece of work it is part of.
  const rootOf = (environmentId: EnvironmentId, runId: string) => {
    let node = nodeOf(environmentId, runId);
    while (node?.run.parentRunId != null && nodeOf(environmentId, node.run.parentRunId)) {
      node = nodeOf(environmentId, node.run.parentRunId);
    }
    return node?.run.runId ?? runId;
  };
  const allNodes = workflowInboxAllRuns(inboxSources);
  const answeredRows = [...answered.values()].map((entry) => entry.row);
  // A workflow picked under Needs you stays offered, and applied, once its questions are answered.
  const workflowNames = [
    ...new Set(
      allRuns
        ? inboxSources.flatMap(({ groups }) =>
            groups.workflows.filter((section) => !section.neverRan).map((section) => section.name),
          )
        : [
            ...[...open, ...answeredRows].flatMap((row) =>
              row.run === null ? [] : [row.run.workflow],
            ),
            ...(queueFilter.workflow === null ? [] : [queueFilter.workflow]),
          ],
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  const tags = workflowInboxTags(allNodes);
  // A filter on what is no longer there, such as an environment that went away, filters nothing.
  const kept = <V,>(value: V | null, among: ReadonlyArray<V>) =>
    value !== null && among.includes(value) ? value : null;
  const workflowFilter = kept(allRuns ? runsFilter.workflow : queueFilter.workflow, workflowNames);
  const tagFilter = kept(runsFilter.tag, tags);
  const environmentFilter = kept(
    allRuns ? runsFilter.environmentId : queueFilter.environmentId,
    environmentIds,
  );
  const closedElsewhere =
    !allRuns &&
    picked !== null &&
    picked.ask !== null &&
    picked.key === picked.ask.key &&
    !openKeys.has(picked.key) &&
    !answered.has(picked.key)
      ? picked
      : null;
  const queue = allRuns
    ? workflowInboxRunList(allNodes, {
        ...runsFilter,
        workflow: workflowFilter,
        tag: tagFilter,
        environmentId: environmentFilter,
      })
    : workflowInboxQueue(
        open,
        closedElsewhere === null ? answeredRows : [...answeredRows, closedElsewhere],
        { ...queueFilter, workflow: workflowFilter, environmentId: environmentFilter },
      );
  const queueByKey = new Map(queue.map((row) => [row.key, row]));
  const hasRunsFilterActive =
    runsFilter.text.trim() !== "" ||
    runsFilter.status !== "all" ||
    workflowFilter !== null ||
    tagFilter !== null ||
    environmentFilter !== null ||
    runsFilter.sort !== "priority";
  const forceFinishedOpen =
    hasRunsFilterActive ||
    (selectedRun !== null &&
      queue.some(
        (row) =>
          row.tier === "finished" &&
          (selectedRun.environmentId === null || row.environmentId === selectedRun.environmentId) &&
          (row.runId === selectedRun.runId ||
            row.runId === rootOf(row.environmentId, selectedRun.runId)),
      )) ||
    queue.every((row) => row.tier === "finished");
  const tierClosed = (tier: WorkflowInboxTier) =>
    tier === "finished" ? !forceFinishedOpen && collapsed.has(tier) : collapsed.has(tier);
  const shown = (row: WorkflowInboxRow | undefined) =>
    row !== undefined && !(allRuns && tierClosed(row.tier));
  // Under Needs you the list moves over answered rows; under All runs every shown run is a stop.
  const stops = (key: string) =>
    allRuns ? shown(queueByKey.get(key)) : rowWaits(queueByKey.get(key));
  const names = (row: WorkflowInboxRow, target: WorkflowRunTarget | null) =>
    target !== null &&
    row.environmentId === target.environmentId &&
    (row.runId === target.runId ||
      row.runId === rootOf(target.environmentId, target.runId) ||
      row.ask?.question.runId === target.runId);
  const waiting = open.filter((row) => !answered.has(row.key)).length;
  const shownWaiting = allRuns ? 0 : queue.filter(rowWaits).length;
  const hiddenWaiting = waiting - shownWaiting;
  // A run the address comes to name, as from a link, shows as itself, whatever the list holds:
  // a run another invoked, or one this scope does not list. Picking a row leaves it.
  const selectedKey =
    selectedRun === null ? null : `${selectedRun.environmentId ?? ""}/${selectedRun.runId}`;
  const [named, setNamed] = useState(selectedRun);
  const [seenKey, setSeenKey] = useState(selectedKey);
  if (selectedKey !== seenKey) {
    setSeenKey(selectedKey);
    setNamed(selectedRun);
    if (selectedRun !== null) setReading(true);
  }
  // A link without its environment names the run on whichever environment has it.
  const namedEnvironmentId =
    named === null
      ? null
      : (named.environmentId ??
        inboxSources.find(({ environmentId }) => nodeOf(environmentId, named.runId) !== undefined)
          ?.environmentId ??
        null);
  const namedTarget: WorkflowRunTarget | null =
    named === null || namedEnvironmentId === null
      ? null
      : { environmentId: namedEnvironmentId, runId: named.runId };
  const namedNode =
    namedTarget === null ? undefined : nodeOf(namedTarget.environmentId, namedTarget.runId);
  // Only once the runs that could hold it have loaded can a link be said to name none of them.
  const namedMissing =
    named !== null &&
    snapshot !== undefined &&
    namedNode === undefined &&
    (named.environmentId === null
      ? loadingIds.length === 0
      : !loadingIds.includes(named.environmentId));
  const namedRow =
    namedNode === undefined || namedTarget === null
      ? null
      : (workflowInboxRunRows([
          {
            environmentId: namedTarget.environmentId,
            node: namedNode,
            tier: workflowInboxTier(namedNode),
          },
        ])[0] ?? null);
  /** The row of the list that stands for `row`: itself, its question, or its piece of work. */
  const listedRow = (row: WorkflowInboxRow) =>
    queueByKey.get(row.key) ??
    (row.ask === null
      ? queue.find(
          (candidate) =>
            candidate.ask === null &&
            candidate.environmentId === row.environmentId &&
            candidate.runId === row.runId,
        )
      : queue.find((candidate) => candidate.ask?.key === row.ask?.key)) ??
    (allRuns
      ? queueByKey.get(workflowInboxRunKey(row.environmentId, rootOf(row.environmentId, row.runId)))
      : undefined) ??
    null;
  // The pick follows across scopes: the same question, else the same run, else the first stop.
  const pickedRow =
    picked === null
      ? null
      : (queueByKey.get(picked.key) ??
        queue.find(
          (row) => names(row, picked) || (picked.ask !== null && row.ask?.key === picked.ask.key),
        ) ??
        null);
  // Opening the picked question's run names that run; the question stays the one picked, even
  // while a filter hides it from the list.
  const selected: WorkflowInboxRow | null =
    namedTarget !== null &&
    picked !== null &&
    picked.runId === namedTarget.runId &&
    picked.environmentId === namedTarget.environmentId
      ? (queueByKey.get(picked.key) ?? picked)
      : named !== null
        ? namedRow === null
          ? null
          : (queueByKey.get(namedRow.key) ?? namedRow)
        : (pickedRow ?? queue.find((row) => stops(row.key)) ?? null);
  /** The row the list highlights and J and K move from. */
  const current = selected === null ? null : listedRow(selected);
  const position = !approvals || current === null ? -1 : queue.indexOf(current);
  // What shows is kept as picked, so the list reordering under it, an answer closing its question
  // or a switch of scope never moves the detail to another run, including one a link opened.
  const shownRow = current ?? selected;
  if (shownRow !== null && (picked === null || (named !== null && picked.key !== shownRow.key))) {
    setPicked(shownRow);
  }
  const ask = selected?.ask ?? null;
  const deciding = askOpen(ask);
  const environmentId = selected?.environmentId ?? namedEnvironmentId ?? environmentIds[0];
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const runNode = selected === null ? undefined : nodeOf(environmentId, selected.runId);
  // A run paused until resumed, itself or one it invoked, when nothing else waits on the row.
  const heldNode = ask !== null || runNode === undefined ? null : workflowInboxHeldRun(runNode);
  const held = useWorkflowRunControls(environmentId, heldNode?.run ?? null);
  const detailRunId = ask?.question.runId ?? selected?.runId ?? null;
  const detail = useEnvironmentQuery(
    detailRunId === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: detailRunId } }),
  );
  // A question asked by a run the row's run invoked: the row's own run lists items too.
  const rowDetail = useEnvironmentQuery(
    selected === null || selected.runId === detailRunId
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: selected.runId } }),
  );
  const links =
    selected === null
      ? null
      : workflowInboxLinks(selected, [
          ...(detail.data?.references ?? []),
          ...(rowDetail.data?.references ?? []),
        ]);
  // A saved link can name any item the run lists, not only those with a view of their own.
  const runReferences = [
    ...(selected?.run?.subject === undefined ? [] : [selected.run.subject]),
    ...(detail.data?.references ?? []),
    ...(rowDetail.data?.references ?? []),
  ];
  // Sibling tabs belong to the run the address names, which is the one shown.
  const paneOwner: WorkflowRunTarget | null =
    selected === null ? null : { environmentId: selected.environmentId, runId: selected.runId };
  const ownPane: WorkflowPaneState =
    paneOwner !== null &&
    namedTarget !== null &&
    namedTarget.runId === paneOwner.runId &&
    namedTarget.environmentId === paneOwner.environmentId
      ? pane
      : {};
  const siblingTabs = ownPane.pane ?? [];
  const shownTab = activeWorkflowPaneTab(ownPane);
  const shownReference =
    shownTab === null
      ? null
      : (runReferences.find((reference) => showsReference(shownTab, reference)) ?? null);
  const referencesError = detail.error ?? rowDetail.error ?? null;
  const referencesLoaded =
    detail.data != null && (selected?.runId === detailRunId || rowDetail.data != null);
  const kindLabels = new Map(
    (snapshot ?? []).flatMap((entry) =>
      entry.snapshot.workflows.flatMap((workflow) =>
        (workflow.asks ?? []).map(({ kind, label }) => [kind, label] as const),
      ),
    ),
  );
  const kindLabel = (kind: string) =>
    kind === WORKFLOW_INBOX_PAUSED_KIND
      ? gt({ context: "workflow runs paused until the user resumes them" })`Paused`
      : (kindLabels.get(kind) ?? gt({ context: "a workflow question that has no kind" })`Question`);
  const kindCounts = new Map<string, number>();
  for (const row of open) {
    const kind = workflowInboxRowKind(row);
    if (!answered.has(row.key)) kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }

  const setIn = <V,>(map: ReadonlyMap<string, V>, key: string, value: V | undefined) => {
    const next = new Map(map);
    if (value === undefined) next.delete(key);
    else next.set(key, value);
    return next;
  };

  /** Whether letters typed at `target` are its own: text entry, type-ahead, a widget's keys. */
  const takesLetters = (target: Element) => {
    if (isEditable(target)) return true;
    const widget = target.closest(LETTER_WIDGETS);
    return widget !== null && widget !== listbox.current;
  };
  /** Where focus is, which decides what the keys do and what the action bar says they do. */
  const focusAreaOf = (target: EventTarget | null): FocusArea => {
    if (target === null || target === document.body) return "list";
    if (!(target instanceof Element)) return "outside";
    if (target === viewerScroll.current || target === runScroll.current) return "viewer";
    if (target === reasonInput.current) return "field";
    if (viewerBox.current?.contains(target) || runBox.current?.contains(target)) {
      return takesLetters(target) ? "viewer-widget" : "viewer-control";
    }
    if (target === listbox.current) return "list";
    if (listSection.current?.contains(target) || root.current?.contains(target)) {
      if (isEditable(target)) return "field";
      return takesLetters(target) ? "widget" : "control";
    }
    return root.current?.closest("main")?.contains(target) && !takesLetters(target)
      ? "page"
      : "outside";
  };
  const focusList = () => listbox.current?.focus({ preventScroll: true });
  // On a narrow screen the list is hidden while the detail shows: it is shown first, then focused.
  const backToList = () => {
    if (wide || !reading) return focusList();
    setReading(false);
    refocusUnder.current = listbox.current;
  };
  // A picked filter or order goes back to the list, once the picker has handed focus back to
  // its trigger; closing one without a pick leaves focus where it was.
  const filterApplied = useRef(false);
  const backToListOnceApplied = (open: boolean) => {
    if (open || !filterApplied.current) return;
    filterApplied.current = false;
    focusList();
  };
  // A tab that is not mounted yet takes focus as it mounts; see `attachViewerScroll`.
  const focusViewer = () => {
    if (viewerScroll.current === null) viewerFocusPending.current = true;
    else viewerScroll.current.focus({ preventScroll: true });
  };
  const attachViewerScroll = (element: HTMLDivElement | null) => {
    viewerScroll.current = element;
    if (element !== null && viewerFocusPending.current) {
      viewerFocusPending.current = false;
      element.focus({ preventScroll: true });
    }
  };

  const attachRunScroll = (element: HTMLDivElement | null) => {
    runScroll.current = element;
    if (element !== null && runFocusPending.current) {
      runFocusPending.current = false;
      element.focus({ preventScroll: true });
    }
  };

  const changePane = (next: WorkflowPaneState) => {
    if (paneOwner !== null) onPaneChange(paneOwner, next);
  };
  /** Esc in a sibling tab: the run again, with focus back where the tab was opened from. */
  const showRun = () => {
    const opener = openedFrom.current;
    openedFrom.current = null;
    viewerFocusPending.current = false;
    // Only focus inside the closing tab moves; it is moved before the tab unmounts.
    const active = document.activeElement;
    if (active === document.body || viewerBox.current?.contains(active)) {
      if (opener !== null && opener.closest("[hidden],[inert]") !== null) {
        refocusUnder.current = opener;
        focusList();
      } else if (opener?.isConnected) opener.focus({ preventScroll: true });
      else focusList();
    }
    changePane(showWorkflowRunTab(ownPane));
  };
  /** Opens `tab` beside the run, or goes back to the run when it already shows. */
  const toggleTab = (tab: WorkflowPaneTab, opener: HTMLElement | null) => {
    if (selected === null) return;
    const next = toggleWorkflowPaneTab(ownPane, tab);
    if (shownTab !== null && next.tab === WORKFLOW_RUN_TAB) return showRun();
    setReading(true);
    if (shownTab === null) openedFrom.current = opener;
    changePane(next);
    focusViewer();
  };
  const referenceTab = (reference: WorkflowRunSubject): WorkflowPaneTab => {
    const threadId = workflowReferenceThreadId(reference);
    return threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId };
  };
  /** L: the subject, or else the first linked item, in a tab beside the run; again, the run. */
  const toggleLinked = () => {
    const target = links?.inApp[0];
    if (target === undefined) return;
    // Opened while reading the run, it goes back to the run; else to the list.
    const focused = document.activeElement;
    toggleTab(
      referenceTab(target),
      focused instanceof HTMLElement && runBox.current?.contains(focused) === true ? focused : null,
    );
  };
  const openLink = (reference: WorkflowRunSubject, opener: HTMLButtonElement) => {
    setInspected(null);
    toggleTab(referenceTab(reference), opener);
  };
  const openThread = (thread: WorkflowThreadTarget) => {
    setInspected(null);
    toggleTab(
      {
        thread: thread.threadId,
        ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
      },
      document.activeElement instanceof HTMLElement ? document.activeElement : null,
    );
  };

  // The detail rebuilds per row: keep reading focus in the next run, else return it to the list.
  const keepFocusInQueue = (next: WorkflowInboxRow | null) => {
    const active = document.activeElement;
    if (!detailSection.current?.contains(active)) return;
    if (
      !approvals &&
      runBox.current?.contains(active) &&
      active !== reasonInput.current &&
      next !== null
    ) {
      runFocusPending.current = true;
    }
    focusList();
  };
  /** Shows `row` in the one run tab; the tabs the last run opened beside it close. */
  const show = (row: WorkflowInboxRow | null) => {
    if (row?.key !== current?.key) keepFocusInQueue(row);
    setPicked(row);
    // An address naming a run follows the pick, so reload and Back reopen what shows.
    if (row !== null && (siblingTabs.length > 0 || selectedRun !== null)) {
      const target = { environmentId: row.environmentId, runId: row.runId };
      openedFrom.current = null;
      setNamed(target);
      onPaneChange(target, {});
    } else setNamed(null);
    setArmed(null);
  };

  const pick = (key: string | null) => {
    const row = queue.find((candidate) => candidate.key === key) ?? null;
    show(row);
    picks.current += 1;
    if (key !== null) {
      setReading(true);
      if (sidebarHost.managed && isMobile) setOpenMobile(false);
    }
  };

  const changeView = (view: "approvals" | "all") => {
    if (scope === view) return;
    picks.current += 1;
    setNamed(null);
    setInspected(null);
    setArmed(null);
    setReading(view === "approvals");
    if (view === "approvals") setQueueFilter(WORKFLOW_INBOX_FILTER);
    if (sidebarHost.managed && isMobile) setOpenMobile(false);
    useRightPanelStore.getState().show(WORKFLOWS_PANEL_REF);
    focusList();
    onChangeView(view);
  };

  const move = (step: 1 | -1) => {
    const next = workflowInboxStep(queue, current?.key ?? null, step, stops);
    if (next !== current?.key) pick(next);
  };
  // Move on after answer/resume only if the user hasn't picked another row (key may already be gone).
  const advance = useStableCallback((from: string, picksAtAnswer: number) => {
    if (allRuns || picks.current !== picksAtAnswer) return;
    const next = workflowInboxNext(queue, from, (key) => key !== from && stops(key));
    show(queue.find((candidate) => candidate.key === next) ?? null);
  });

  const submit = async (row: WorkflowInboxRow, choice: WorkflowQuestionChoice) => {
    const question = row.ask;
    if (!askOpen(question) || pending.has(question.key) || !canAnswer) return;
    const reason = reasonFor(question.key);
    if (
      choice.requireReason &&
      (reason === "" || armed?.key !== question.key || armed.choice !== choice.value)
    ) {
      setArmed({ key: question.key, choice: choice.value });
      reasonInput.current?.focus();
      return;
    }
    setArmed(null);
    const picksAtAnswer = picks.current;
    setErrors((current) => setIn(current, question.key, undefined));
    setPending((current) => setIn(current, question.key, choice.value));
    const result = await answer({
      environmentId: row.environmentId,
      input: {
        runId: question.question.runId,
        name: question.question.name,
        choice: choice.value,
        ...(reason === "" ? {} : { reason }),
      },
    });
    setPending((current) => setIn(current, question.key, undefined));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setErrors((current) => setIn(current, question.key, failureText(result)));
      return;
    }
    // Kept as Needs you lists it, whichever scope it was answered in.
    const listed = open.find((candidate) => candidate.key === question.key) ?? row;
    setAnswered((current) =>
      setIn(current, question.key, { row: listed, choice: choice.value, reason }),
    );
    setReasons((current) => setIn(current, question.key, undefined));
    // Needs you is worked through, so it moves on; All runs stays on the run, which goes on.
    if (!allRuns) advance(question.key, picksAtAnswer);
  };

  const resumeHeld = async () => {
    if (selected === null || heldNode === null || !held.canResume) return;
    const from = selected.key;
    const picksAtResume = picks.current;
    if (await held.resume()) advance(from, picksAtResume);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || isCommandPaletteOpen()) return;
    if (event.repeat && (event.key === "Enter" || event.key === "a" || /^[1-9]$/.test(event.key)))
      return;
    const area = focusAreaOf(event.target);
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      event.target === reasonInput.current &&
      selected !== null &&
      ask !== null &&
      armed?.key === ask.key
    ) {
      event.preventDefault();
      const choice = ask.view.choices.find((candidate) => candidate.value === armed.choice);
      if (choice) void submit(selected, choice);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // A dialog keeps its keys. Not "any dialog on the page": the pull request view keeps a
    // non-modal composer popup mounted, and modals hold focus, so the target says enough.
    if (
      event.target instanceof Element &&
      event.target.closest("[role=dialog],[role=alertdialog]") !== null
    ) {
      return;
    }
    const escape = event.key === "Escape";
    // J, K and L move through the list from anywhere they mean nothing else. Numbers and Enter,
    // which decide, stay on the list: elsewhere a button's own Enter must not answer too.
    const navigate = () => {
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        move(event.key === "j" ? 1 : -1);
        return true;
      }
      if (event.key === "l" && links !== null && links.inApp.length > 0) {
        event.preventDefault();
        toggleLinked();
        return true;
      }
      return false;
    };
    // Esc in a sibling tab goes back to the run; in the run, back to the list.
    const back = (target: EventTarget | null) => {
      if (target instanceof Node && viewerBox.current?.contains(target)) {
        if (shownTab !== null) showRun();
        else setInspected(null);
      } else backToList();
    };
    switch (area) {
      case "outside":
      case "viewer-widget":
        return;
      case "page":
        navigate();
        return;
      // The run's and sibling tab's own controls keep their keys; letters they have no use for
      // move on.
      case "viewer-control":
        if (escape) {
          event.preventDefault();
          if (
            armed !== null &&
            event.target instanceof Node &&
            runBox.current?.contains(event.target)
          )
            setArmed(null);
          back(event.target);
        } else navigate();
        return;
      // A field or letter-taking picker keeps its keys; Esc goes back to the list, and from the
      // reason drops the armed choice too.
      case "field":
      case "widget":
        if (escape) {
          event.preventDefault();
          if (event.target === reasonInput.current) setArmed(null);
          backToList();
        }
        return;
      case "control":
        if (escape) {
          event.preventDefault();
          backToList();
        } else navigate();
        return;
      // Reading the run or a sibling tab: arrows and Page keys scroll it; J and K still move on.
      case "viewer": {
        const scroll =
          event.target === viewerScroll.current ? viewerScroll.current : runScroll.current;
        if (scroll !== null && scrollReading(scroll, event)) {
          event.preventDefault();
        } else if (escape) {
          event.preventDefault();
          back(event.target);
        } else navigate();
        return;
      }
      case "list":
        break;
    }
    switch (event.key) {
      case "a":
        if (allRuns && approvalCount > 0) {
          event.preventDefault();
          changeView("approvals");
        }
        return;
      case "j":
      case "ArrowDown":
        event.preventDefault();
        return move(1);
      case "k":
      case "ArrowUp":
        event.preventDefault();
        return move(-1);
      // The detail is no Tab stop of its own: the list's Page keys scroll it.
      case "PageDown":
      case "PageUp":
        if (detailSection.current !== null && scrollReading(detailSection.current, event)) {
          event.preventDefault();
        }
        return;
      case "/":
        event.preventDefault();
        filterInput.current?.focus();
        return;
      case "Escape":
        if (armed !== null) {
          event.preventDefault();
          setArmed(null);
        } else if (shownTab !== null) {
          event.preventDefault();
          showRun();
        } else if (inspected !== null) {
          event.preventDefault();
          setInspected(null);
        }
        return;
      case "l":
        if (links === null || links.inApp.length === 0) return;
        event.preventDefault();
        toggleLinked();
        return;
      case "r":
        if (!deciding) return;
        event.preventDefault();
        reasonInput.current?.focus();
        return;
      case "Enter": {
        if (selected === null) return;
        if (ask === null) {
          if (heldNode === null || !held.canResume || held.busy) return;
          event.preventDefault();
          void resumeHeld();
          return;
        }
        if (armed?.key !== ask.key) return;
        const choice = ask.view.choices.find((candidate) => candidate.value === armed.choice);
        if (choice === undefined) return;
        event.preventDefault();
        void submit(selected, choice);
        return;
      }
    }
    if (/^[1-9]$/.test(event.key) && deciding) {
      const choice = ask.view.choices[Number(event.key) - 1];
      if (choice === undefined || pending.has(ask.key)) return;
      event.preventDefault();
      // A number only arms the choice; Enter sends it, so a stray key never answers.
      setArmed({ key: ask.key, choice: choice.value });
      if (choice.requireReason) {
        reasonInput.current?.focus();
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document keys for the list's shortcuts
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns DOM focus to what opened a layer once the layer has closed and that element is no longer inert or hidden
  useEffect(() => {
    const target = refocusUnder.current;
    if (target === null || target.closest("[inert],[hidden]") !== null) return;
    refocusUnder.current = null;
    if (target.isConnected) target.focus({ preventScroll: true });
  });
  // The list is where the keys work, so it takes focus when it appears and nothing else has it.
  // Once per list: a ref is called again on rerenders, some while focus is in passage.
  const claimedListbox = useRef<HTMLUListElement | null>(null);
  const attachListbox = (element: HTMLUListElement | null) => {
    listbox.current = element;
    if (element === null || claimedListbox.current === element) return;
    claimedListbox.current = element;
    const active = document.activeElement;
    const idle =
      active === document.body ||
      (active instanceof Element &&
        element.closest("main")?.contains(active) === true &&
        !takesLetters(active));
    if (idle) element.focus({ preventScroll: true });
  };

  // The right panel's run tab: one, reused as the pick moves, never one per run.
  const rawPanelTitle =
    selected?.run?.title ?? selected?.ask?.view.title ?? selected?.runId ?? gt`Workflow run`;
  const panelTitle = cleanRunTitle(rawPanelTitle, selected?.run?.workflow);
  const sidebarOpen = useSidebarOpen();
  const panelRunId =
    selected?.runId ??
    (named !== null && snapshot !== undefined && namedMissing ? named.runId : null);
  const panelSurface =
    panelRunId === null
      ? null
      : ({
          id: `workflow-run:${environmentId}:${panelRunId}`,
          kind: "workflow-run",
          environmentId,
          runId: panelRunId,
          title: panelTitle,
        } as const);
  const panel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, WORKFLOWS_PANEL_REF),
  );
  // Each tab the run opened sits beside it, as the app's own tab for that kind of item.
  const siblings = siblingTabs.map((tab, index) => ({
    tab,
    index,
    surface: siblingSurface(tab, environmentId, runReferences, environmentLabel),
  }));
  const shownSibling =
    shownTab === null ? null : (siblings.find((entry) => entry.tab === shownTab) ?? null);
  const panelSurfaces: ReadonlyArray<RightPanelSurface> =
    panelSurface === null ? [] : [panelSurface, ...siblings.map((entry) => entry.surface)];
  const siblingOf = (surface: RightPanelSurface) =>
    siblings.find((entry) => entry.surface.id === surface.id) ?? null;
  const closeSiblings = (indices: ReadonlyArray<number>) =>
    changePane(
      indices.toSorted((left, right) => right - left).reduce(closeWorkflowPaneTab, ownPane),
    );
  // The first run opens the panel, as the store does once it holds the tab.
  const panelOpen = !wide || panel.surfaces.length === 0 || panel.isOpen;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the right panel store's run tab on the run shown, which its tab strip, toggle and closed-tab reopening read
  useEffect(() => {
    if (panelRunId === null) return;
    useRightPanelStore.getState().openWorkflowRun(WORKFLOWS_PANEL_REF, {
      environmentId,
      runId: panelRunId,
      title: panelTitle,
    });
  }, [environmentId, panelRunId, panelTitle]);
  const togglePanel = () => {
    const panels = useRightPanelStore.getState();
    if (panelOpen) panels.close(WORKFLOWS_PANEL_REF);
    else panels.show(WORKFLOWS_PANEL_REF);
  };
  /** The tab's close: the panel hides with the run in it, which reopening a closed tab brings back. */
  const closeRunTab = () => {
    const surface = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      WORKFLOWS_PANEL_REF,
    ).surfaces.find((candidate) => candidate.kind === "workflow-run");
    if (surface?.kind === "workflow-run") {
      useClosedViewStore
        .getState()
        .remember({ kind: "panel-tab", threadRef: WORKFLOWS_PANEL_REF, surface });
    }
    useRightPanelStore.getState().close(WORKFLOWS_PANEL_REF);
    if (!wide) setReading(false);
  };
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const rightPanelTabs = useRef<RightPanelTabsHandle>(null);
  const onRightPanelKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || panelSurface === null) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getWorkflowsShortcutContext(), rightPanelOpen: panelOpen },
    });
    if (command === "rightPanel.close" && !panelOpen) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") {
      if (!rightPanelTabs.current?.closeSelectedTabs()) closeRunTab();
    } else togglePanel();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document right panel shortcuts
  useEffect(() => {
    document.addEventListener("keydown", onRightPanelKeyDown);
    return () => document.removeEventListener("keydown", onRightPanelKeyDown);
  }, []);

  const layoutControls = (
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
      rightPanelAvailable={panelSurface !== null}
      rightPanelOpen={panelOpen && panelSurface !== null}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      rightPanelUnavailableLabel={gt`Select a run first`}
      onToggleTerminal={() => undefined}
      onToggleRightPanel={togglePanel}
    />
  );
  const problemAlerts = (
    <>
      {snapshot === undefined
        ? null
        : loadingIds.map((id) => (
            <div
              key={`loading:${id}`}
              role="status"
              className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground"
            >
              <Spinner className="size-3 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                <T>
                  Loading the runs on <Var>{environmentLabel(id)}</Var>…
                </T>
              </span>
            </div>
          ))}
      {failed.map(({ environmentId: id, error }) => (
        <div
          key={`failed:${id}`}
          role="alert"
          className="flex shrink-0 items-center gap-3 border-b bg-destructive/4 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1 text-muted-foreground">
            <T>
              <span className="font-medium text-destructive-foreground">
                Could not load the runs on <Var>{environmentLabel(id)}</Var>.
              </span>{" "}
              <Var>{error}</Var>
            </T>
          </span>
        </div>
      ))}
      {(snapshot ?? [])
        .filter((entry) => entry.snapshot.definition?.problem != null)
        .map(({ environmentId: id }) => (
          <div
            key={`problem:${id}`}
            role="alert"
            className="flex shrink-0 items-center gap-3 border-b bg-destructive/4 px-3 py-2 text-xs"
          >
            <span className="min-w-0 flex-1 text-muted-foreground">
              {severalEnvironments ? (
                <T>
                  <span className="font-medium text-destructive-foreground">
                    A workflow file on <Var>{environmentLabel(id)}</Var> has a problem.
                  </span>{" "}
                  The last version that did keeps running.
                </T>
              ) : (
                <T>
                  <span className="font-medium text-destructive-foreground">
                    A workflow file has a problem.
                  </span>{" "}
                  The last version that did keeps running.
                </T>
              )}
            </span>
            <Button size="xs" variant="outline" onClick={() => onOpenDefinitions(id)}>
              <T>Open the file</T>
            </Button>
          </div>
        ))}
    </>
  );

  if (settled && loaded.length === 0 && failed.length > 0) {
    const failedEmpty = (
      <WorkflowsEmpty
        title={gt`Could not load workflow runs`}
        description={failed.map(({ error }) => error).join(" ")}
      />
    );
    if (sidebarHost.managed) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <WorkspacePageHeader data-chat-header electron={isElectron}>
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current>
                <WorkspaceBreadcrumbText>
                  <T>Workflows</T>
                </WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
          {failedEmpty}
        </div>
      );
    }
    return <WorkflowsColumns>{failedEmpty}</WorkflowsColumns>;
  }
  // Why a sibling tab's item cannot show, once that is known; null while it loads or when it shows.
  const viewerProblem =
    shownReference !== null
      ? null
      : referencesError !== null
        ? String(referencesError)
        : referencesLoaded
          ? gt`This run no longer lists it.`
          : null;
  const notHere = (
    <WorkflowsEmpty
      title={gt`This run is not here`}
      description={
        <T>
          No connected environment has a run with that link.{" "}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2 hover:text-foreground"
            onClick={() => {
              setNamed(null);
              setReading(false);
            }}
          >
            Back to the runs
          </button>
        </T>
      }
    />
  );
  const nothingYet =
    settled &&
    snapshot !== undefined &&
    snapshot.every((entry) => entry.snapshot.runs.length === 0) &&
    snapshot.every((entry) => entry.snapshot.workflows.length === 0);
  if (nothingYet) {
    const emptyBody = namedMissing ? (
      notHere
    ) : (
      <WorkflowsEmpty
        title={gt`No workflow runs yet`}
        description={
          <T>
            A workflow ties agents, code, schedules and questions to you into one run that survives
            restarts. Write one under{" "}
            <button
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              onClick={() => onOpenDefinitions(null)}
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
      />
    );
    if (sidebarHost.managed) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {sidebarHost.slot === null ? null : createPortal(problemAlerts, sidebarHost.slot)}
          <WorkspacePageHeader data-chat-header electron={isElectron}>
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current>
                <WorkspaceBreadcrumbText>
                  <T>Workflows</T>
                </WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
          {emptyBody}
        </div>
      );
    }
    return <WorkflowsColumns sidebar={problemAlerts}>{emptyBody}</WorkflowsColumns>;
  }

  const listHidden =
    !sidebarHost.managed && !wide && reading && (selected !== null || namedMissing);
  const previewHidden = !sidebarHost.managed && !wide && !listHidden;
  const isShown = (reference: WorkflowRunSubject) => showsReference(shownTab, reference);
  const askSummary =
    ask === null
      ? null
      : {
          title: ask.view.title,
          body: ask.view.body,
          html: ask.view.html,
          kindLabel: kindLabel(ask.kind),
          askedAt: ask.question.askedAt,
          evidence: workflowQuestionEvidence(detail.data?.steps ?? [], ask.question.askedAt),
          environmentLabel: severalEnvironments ? environmentLabel(environmentId) : null,
        };
  const backHere = wide
    ? undefined
    : sidebarHost.managed
      ? () => setOpenMobile(true)
      : () => setReading(false);
  const currentRunKey = selected === null ? null : `${selected.environmentId}:${selected.runId}`;
  const activeInspectedKey =
    wide && shownTab === null && currentRunKey !== null && inspected?.runKey === currentRunKey
      ? inspected.key
      : null;
  const handleInspectKey = (key: string | null) => {
    if (key !== null && shownTab !== null) showRun();
    setInspected(key === null || currentRunKey === null ? null : { runKey: currentRunKey, key });
  };
  const runBody =
    runNode !== undefined ? (
      <WorkflowRunFeed
        key={`${runNode.run.runId}:${ask?.key ?? ""}`}
        environmentId={environmentId}
        node={runNode}
        parent={nodeOf(environmentId, runNode.run.parentRunId ?? "")?.run ?? null}
        ask={askSummary}
        links={links ?? { inApp: [], external: [] }}
        isShown={isShown}
        shownThread={shownTab !== null && "thread" in shownTab ? shownTab : null}
        inspectedKey={split ? activeInspectedKey : null}
        onInspectKey={split ? handleInspectKey : undefined}
        inspectorHost={split && shownTab === null ? inspectorHost : null}
        onSelect={(runId) => onOpenRun({ environmentId, runId })}
        onOpenThread={openThread}
        onOpenReference={openLink}
        onViewDefinition={() => onOpenDefinitions(environmentId, runNode.run.workflow)}
        onBack={backHere}
      />
    ) : askSummary !== null ? (
      // A question whose run has not loaded yet is still decided from its own words.
      <div className="px-5 pt-7">
        <h2 className="text-xl leading-7 font-semibold break-words">{askSummary.title}</h2>
        {askSummary.body ? (
          <ChatMarkdown
            text={askSummary.body}
            cwd={undefined}
            environmentId={environmentId}
            previewMarkdownFences
            className="mt-4 text-sm"
          />
        ) : null}
      </div>
    ) : (
      <p className="p-4 text-xs text-muted-foreground" role="status">
        <T>Loading the run…</T>
      </p>
    );
  const previousAnswer = approvals ? [...answered.values()].at(-1) : undefined;
  const actionBar =
    selected === null ? null : ask !== null ? (
      <DecisionBar
        key={ask.key}
        ask={ask}
        answered={answered.get(ask.key)?.choice ?? null}
        closedElsewhere={!openKeys.has(ask.key) && !answered.has(ask.key)}
        pending={pending.get(ask.key) ?? null}
        error={errors.get(ask.key) ?? null}
        armed={armed?.key === ask.key ? armed.choice : null}
        canAnswer={canAnswer}
        reasonRef={reasonInput}
        onReason={(value) =>
          setReasons((current) => setIn(current, ask.key, value === "" ? undefined : value))
        }
        onCancel={() => {
          setArmed(null);
          focusList();
        }}
        hint={wide}
        onSubmit={(choice) => void submit(selected, choice)}
      />
    ) : heldNode === null ? null : (
      <HeldBar
        environmentId={environmentId}
        run={heldNode.run}
        busy={held.busy}
        canResume={held.canResume}
        canStop={held.canCancel}
        hint={wide}
        onResume={() => void resumeHeld()}
        onStop={() => void held.stop()}
      />
    );
  const siblingBody =
    shownTab === null ? null : (
      <>
        <div
          ref={attachViewerScroll}
          role="region"
          tabIndex={-1}
          aria-label={gt`Linked item`}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto outline-none"
        >
          {"thread" in shownTab ? (
            <WorkflowThreadPane
              key={shownTab.thread}
              viaEnvironmentId={environmentId}
              threadRef={scopeThreadRef(
                shownTab.env === undefined ? environmentId : EnvironmentId.make(shownTab.env),
                ThreadId.make(shownTab.thread),
              )}
            />
          ) : shownReference === null ? (
            <p className="p-4 text-xs text-muted-foreground" role="status">
              {viewerProblem ?? <T>Loading…</T>}
            </p>
          ) : (
            <WorkflowReferencePanel
              key={`${shownReference.kind}:${shownReference.key}`}
              environmentId={environmentId}
              reference={{ state: null, steps: [], origin: "step", ...shownReference }}
            />
          )}
        </div>
        {deciding && askSummary !== null ? (
          <ReturnBar ask={askSummary} runTitle={selected?.run?.title ?? null} onBack={showRun} />
        ) : null}
      </>
    );
  const desktopInspector =
    !split ||
    (askSummary !== null &&
      (detail.data !== null || detail.error !== null) &&
      askSummary.evidence.length === 0 &&
      runReferences.length === 0 &&
      activeInspectedKey === null &&
      shownTab === null) ? null : (
      <div
        ref={viewerBox}
        data-workflows-inspector=""
        className="flex min-h-0 w-[44%] max-w-[520px] shrink-0 flex-col overflow-hidden border-s border-border"
      >
        {siblingBody}
        <div
          ref={setInspectorHost}
          hidden={shownTab !== null}
          className="flex min-h-0 flex-1 flex-col"
        />
      </div>
    );
  const mobileSibling =
    split || siblingBody === null ? null : (
      <div ref={viewerBox} data-workflows-inspector="" className="flex min-h-0 flex-1 flex-col">
        {siblingBody}
      </div>
    );
  const detailContent =
    snapshot === undefined ? null : namedMissing ? (
      notHere
    ) : selected === null ? null : (
      <div ref={measureDetail} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* Keep the question and its actions together when the inspector moves inline. */}
        <div
          ref={runBox}
          hidden={!split && shownTab !== null}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <div
            key={approvals ? ask?.key : undefined}
            ref={attachRunScroll}
            role="region"
            tabIndex={-1}
            aria-label={gt`The run`}
            className="min-h-0 flex-1 overflow-y-auto outline-none scrollbar-gutter-both"
          >
            <div className="w-full min-w-0">{runBody}</div>
          </div>
          {actionBar === null ? null : (
            <div className="max-h-[50%] shrink-0 overflow-y-auto border-t border-border bg-card/35">
              <div className="px-4 py-3 sm:px-6">
                {previousAnswer && previousAnswer.row.key !== current?.key ? (
                  <div role="status" className="mb-1 flex min-w-0 items-center gap-2 text-xs">
                    <AnswerMark choice={previousAnswer.choice} />
                    <span className="max-w-1/3 shrink-0 truncate font-medium">
                      <AnswerLabel choice={previousAnswer.choice} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {previousAnswer.row.run?.title ?? previousAnswer.row.ask?.view.title}
                      {previousAnswer.reason ? ` · ${previousAnswer.reason}` : null}
                    </span>
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() => onOpenRun(previousAnswer.row)}
                    >
                      <T>View run</T>
                      <ArrowUpRightIcon aria-hidden />
                    </Button>
                  </div>
                ) : null}
                {actionBar}
              </div>
            </div>
          )}
        </div>
        {desktopInspector}
        {mobileSibling}
      </div>
    );

  const filterText = allRuns ? runsFilter.text : queueFilter.text;
  const applyFilter = (apply: () => void) => {
    filterApplied.current = true;
    apply();
  };
  const tierLabel = (tier: WorkflowInboxTier) =>
    tier === "needs-you"
      ? gt({ context: "workflow runs that wait on the user" })`Needs you`
      : tier === "running"
        ? gt({ context: "workflow runs under way" })`Running`
        : gt({ context: "workflow runs that ended" })`Finished`;
  const statusOptions: ReadonlyArray<{
    readonly value: WorkflowRunsStatus;
    readonly label: string;
  }> = [
    { value: "all", label: gt({ context: "every workflow run, whatever its status" })`All` },
    { value: "needs-you", label: tierLabel("needs-you") },
    { value: "running", label: tierLabel("running") },
    {
      value: "paused",
      label: gt({ context: "workflow runs that are paused" })`Paused`,
    },
    { value: "finished", label: tierLabel("finished") },
    {
      value: "skipped",
      label: gt({ context: "workflow runs a workflow skipped" })`Skipped`,
    },
  ];
  const sortOptions = allRuns
    ? ([
        { value: "priority", label: gt({ context: "sort order of workflow runs" })`Priority` },
        { value: "newest", label: gt({ context: "sort order of workflow runs" })`Newest` },
        { value: "oldest", label: gt({ context: "sort order of workflow runs" })`Oldest` },
      ] as const)
    : ([
        { value: "oldest", label: gt`Oldest first` },
        { value: "newest", label: gt`Newest first` },
      ] as const);
  const activeFilters: Array<{
    readonly key: string;
    readonly label: string;
    readonly clear: () => void;
  }> = [];
  if (allRuns && runsFilter.status !== "all") {
    const label =
      statusOptions.find((o) => o.value === runsFilter.status)?.label ?? runsFilter.status;
    activeFilters.push({
      key: "status",
      label,
      clear: () => setRunsFilter({ ...runsFilter, status: "all" }),
    });
  }
  if (!allRuns && queueFilter.kind !== null) {
    activeFilters.push({
      key: "kind",
      label: kindLabel(queueFilter.kind),
      clear: () => setQueueFilter({ ...queueFilter, kind: null }),
    });
  }
  if (workflowFilter !== null) {
    activeFilters.push({
      key: "workflow",
      label: workflowFilter,
      clear: () =>
        allRuns
          ? setRunsFilter({ ...runsFilter, workflow: null })
          : setQueueFilter({ ...queueFilter, workflow: null }),
    });
  }
  if (allRuns && tagFilter !== null) {
    activeFilters.push({
      key: "tag",
      label: `#${tagFilter}`,
      clear: () => setRunsFilter({ ...runsFilter, tag: null }),
    });
  }
  if (environmentFilter !== null) {
    activeFilters.push({
      key: "env",
      label: environmentLabel(environmentFilter),
      clear: () =>
        allRuns
          ? setRunsFilter({ ...runsFilter, environmentId: null })
          : setQueueFilter({ ...queueFilter, environmentId: null }),
    });
  }
  const hasNonDefaultSort = allRuns
    ? runsFilter.sort !== "priority"
    : queueFilter.sort !== "oldest";
  const hasActiveFilter = activeFilters.length > 0 || hasNonDefaultSort;
  const renderRow = (row: WorkflowInboxRow) => {
    const askKey = row.ask?.key ?? "";
    return (
      <InboxRowItem
        key={row.key}
        row={row}
        node={nodeOf(row.environmentId, row.runId) ?? null}
        approvals={approvals}
        environmentLabel={severalEnvironments ? environmentLabel(row.environmentId) : null}
        asks={askOpen(row.ask)}
        current={row.key === current?.key}
        answered={
          answered.get(askKey)?.choice ??
          (row.key === closedElsewhere?.key ? gt`Closed elsewhere` : null)
        }
        pending={pending.get(askKey) ?? null}
        failed={errors.has(askKey)}
        onPick={() => pick(row.key)}
      />
    );
  };
  const panelShown = panelSurface !== null && !previewHidden && panelOpen;
  const clearQueue =
    snapshot !== undefined && !allRuns && selected === null && !namedMissing ? (
      <QueueClear
        answered={answered.size}
        hiddenWaiting={hiddenWaiting}
        onShowAll={() => setQueueFilter({ ...WORKFLOW_INBOX_FILTER, sort: queueFilter.sort })}
      />
    ) : null;
  const listSectionEl = (
    <section
      ref={listSection}
      aria-label={allRuns ? gt`Workflow runs` : gt`Questions waiting on you`}
      // An attribute, not a class: focus returns to the list once it is no longer hidden.
      hidden={listHidden}
      className={cn(
        "flex min-h-0 min-w-0 flex-col",
        sidebarHost.managed
          ? "flex-1"
          : cn(
              "bg-sidebar surface-grain text-sidebar-foreground",
              panelShown
                ? cn(
                    "w-full md:w-(--sidebar-width) md:shrink-0 md:border-r md:border-sidebar-border",
                    !sidebarOpen && "md:hidden",
                  )
                : "flex-1",
            ),
      )}
    >
      {/* Single control row matching SidebarThreadHeader: borderless search + filter + definitions. */}
      <div className="flex shrink-0 items-center gap-1 p-(--sidebar-content-inset)">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
          <SearchIcon aria-hidden className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <SidebarInput
            ref={filterInput}
            nativeInput
            type="search"
            value={filterText}
            placeholder={gt({ context: "search field placeholder" })`Search`}
            aria-label={allRuns ? gt`Search runs` : gt`Search questions`}
            onChange={(event) => {
              const text = event.currentTarget.value;
              if (allRuns) setRunsFilter({ ...runsFilter, text });
              else setQueueFilter({ ...queueFilter, text });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "ArrowDown") {
                event.preventDefault();
                focusList();
              }
            }}
            className="min-w-0 flex-1"
          />
          {filterText !== "" ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={gt`Clear search`}
              onClick={() => {
                if (allRuns) setRunsFilter({ ...runsFilter, text: "" });
                else setQueueFilter({ ...queueFilter, text: "" });
                filterInput.current?.focus();
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center">
          <Menu onOpenChangeComplete={backToListOnceApplied}>
            <MenuTrigger
              render={
                <SidebarHeaderIconButton label={gt`Filter runs`}>
                  <ListFilterIcon />
                  {hasActiveFilter ? (
                    <span
                      aria-hidden
                      className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
                    />
                  ) : null}
                </SidebarHeaderIconButton>
              }
            />
            <MenuPopup align="end" side="bottom">
              {allRuns ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                      <span>
                        <T context="filter of workflow runs by where they stand">Status</T>
                      </span>
                      {runsFilter.status !== "all" ? (
                        <MenuItemDetail>
                          {statusOptions.find((o) => o.value === runsFilter.status)?.label}
                        </MenuItemDetail>
                      ) : null}
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={runsFilter.status}
                      onValueChange={(next) => {
                        const picked = statusOptions.find((o) => o.value === next);
                        if (picked)
                          applyFilter(() => setRunsFilter({ ...runsFilter, status: picked.value }));
                      }}
                    >
                      {statusOptions.map((option) => (
                        <MenuRadioItem key={option.value} value={option.value} closeOnClick>
                          {option.label}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : kindCounts.size > 0 || queueFilter.kind !== null ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                      <span>
                        <T context="filter of workflow questions by their kind">Kind</T>
                      </span>
                      {queueFilter.kind !== null ? (
                        <MenuItemDetail>{kindLabel(queueFilter.kind)}</MenuItemDetail>
                      ) : null}
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={queueFilter.kind ?? EVERY}
                      onValueChange={(next) =>
                        applyFilter(() =>
                          setQueueFilter({ ...queueFilter, kind: next === EVERY ? null : next }),
                        )
                      }
                    >
                      <MenuRadioItem value={EVERY} closeOnClick>
                        {gt`All kinds`}
                      </MenuRadioItem>
                      {[...kindCounts].map(([kind, count]) => (
                        <MenuRadioItem key={kind} value={kind} closeOnClick>
                          <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                            <span className="truncate">{kindLabel(kind)}</span>
                            <MenuItemDetail>{count}</MenuItemDetail>
                          </span>
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              {workflowNames.length > 1 || workflowFilter !== null ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                      <span>
                        <T context="filter of workflow runs by workflow">Workflow</T>
                      </span>
                      {workflowFilter !== null ? (
                        <MenuItemDetail>{workflowFilter}</MenuItemDetail>
                      ) : null}
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={workflowFilter ?? EVERY}
                      onValueChange={(next) =>
                        applyFilter(() => {
                          const workflow = next === EVERY ? null : next;
                          if (allRuns) setRunsFilter({ ...runsFilter, workflow });
                          else setQueueFilter({ ...queueFilter, workflow });
                        })
                      }
                    >
                      <MenuRadioItem value={EVERY} closeOnClick>
                        {gt`All workflows`}
                      </MenuRadioItem>
                      {workflowNames.map((name) => (
                        <MenuRadioItem key={name} value={name} closeOnClick>
                          {name}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              {allRuns && tags.length > 0 ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                      <span>
                        <T context="filter of workflow runs by tag">Tag</T>
                      </span>
                      {tagFilter !== null ? <MenuItemDetail>#{tagFilter}</MenuItemDetail> : null}
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={tagFilter ?? EVERY}
                      onValueChange={(next) =>
                        applyFilter(() =>
                          setRunsFilter({ ...runsFilter, tag: next === EVERY ? null : next }),
                        )
                      }
                    >
                      <MenuRadioItem value={EVERY} closeOnClick>
                        {gt`All tags`}
                      </MenuRadioItem>
                      {tags.map((tag) => (
                        <MenuRadioItem key={tag} value={tag} closeOnClick>
                          #{tag}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              {severalEnvironments ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                      <span>
                        <T context="filter of workflow runs by T3 Code server">Environment</T>
                      </span>
                      {environmentFilter !== null ? (
                        <MenuItemDetail>{environmentLabel(environmentFilter)}</MenuItemDetail>
                      ) : null}
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={environmentFilter ?? EVERY}
                      onValueChange={(next) =>
                        applyFilter(() => {
                          const picked = environmentIds.find((c) => c === next) ?? null;
                          if (allRuns) setRunsFilter({ ...runsFilter, environmentId: picked });
                          else setQueueFilter({ ...queueFilter, environmentId: picked });
                        })
                      }
                    >
                      <MenuRadioItem value={EVERY} closeOnClick>
                        {gt`All environments`}
                      </MenuRadioItem>
                      {environmentIds.map((id) => (
                        <MenuRadioItem key={id} value={id} closeOnClick>
                          {environmentLabel(id)}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              <MenuSub>
                <MenuSubTrigger>
                  <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                    <span>
                      <T context="verb, button that sorts a list">Sort</T>
                    </span>
                    <MenuItemDetail>
                      {
                        sortOptions.find(
                          (o) => o.value === (allRuns ? runsFilter.sort : queueFilter.sort),
                        )?.label
                      }
                    </MenuItemDetail>
                  </span>
                </MenuSubTrigger>
                <MenuSubPopup>
                  <MenuRadioGroup
                    value={allRuns ? runsFilter.sort : queueFilter.sort}
                    onValueChange={(next) =>
                      applyFilter(() => {
                        if (allRuns) {
                          const picked = sortOptions.find((o) => o.value === next);
                          if (
                            picked &&
                            (picked.value === "priority" ||
                              picked.value === "newest" ||
                              picked.value === "oldest")
                          ) {
                            setRunsFilter({ ...runsFilter, sort: picked.value });
                          }
                        } else if (next === "oldest" || next === "newest") {
                          setQueueFilter({ ...queueFilter, sort: next });
                        }
                      })
                    }
                  >
                    {sortOptions.map((option) => (
                      <MenuRadioItem key={option.value} value={option.value} closeOnClick>
                        {option.label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuSubPopup>
              </MenuSub>
              {hasActiveFilter ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    onClick={() =>
                      applyFilter(() => {
                        if (allRuns)
                          setRunsFilter({ ...WORKFLOW_RUNS_FILTER, text: runsFilter.text });
                        else setQueueFilter({ ...WORKFLOW_INBOX_FILTER, text: queueFilter.text });
                      })
                    }
                  >
                    <T>Reset filters</T>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
          <SidebarHeaderIconButton
            label={gt({ context: "workflow definition files" })`Definitions`}
            onClick={() => onOpenDefinitions(null)}
          >
            <FileCode2Icon />
          </SidebarHeaderIconButton>
          {!sidebarHost.managed && wide && !panelOpen && panelSurface !== null
            ? layoutControls
            : null}
        </div>
      </div>
      <div className="mx-(--sidebar-content-inset) mb-2 flex shrink-0 gap-0.5 rounded-lg bg-sidebar-row-hover p-0.5">
        <Button
          variant={allRuns ? "outline" : "ghost-muted"}
          size="compact"
          aria-pressed={allRuns}
          className="min-w-0 flex-1"
          onClick={() => changeView("all")}
        >
          <span className="truncate">
            <T>All runs</T>
          </span>
        </Button>
        <Button
          variant={approvals ? "outline" : "ghost-muted"}
          size="compact"
          className="min-w-0 flex-[2]"
          aria-pressed={approvals}
          aria-keyshortcuts={allRuns && approvalCount > 0 ? "A" : undefined}
          onClick={() => changeView("approvals")}
        >
          <span className="truncate">
            <T>Needs approval</T>
          </span>
          <span className="tabular-nums">{approvalCount}</span>
        </Button>
      </div>
      {activeFilters.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 px-(--sidebar-content-inset) pb-1.5">
          {activeFilters.map((chip) => (
            <button
              key={chip.key}
              type="button"
              onClick={chip.clear}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md bg-sidebar-row-hover px-1.5 py-0.5 text-2xs text-sidebar-foreground hover:bg-sidebar-row-active"
            >
              <span className="truncate">{chip.label}</span>
              <XIcon aria-hidden className="size-2.5 shrink-0 opacity-70" />
            </button>
          ))}
        </div>
      ) : null}
      {problemAlerts}
      {/* A pane scrolled by the keys of what is in it: its own focus ring would only outline
            the whole pane, clipped at its edges. */}
      <ScrollArea
        hideScrollbars
        scrollFade
        scrollFadePadding={false}
        viewportTabIndex={-1}
        focusRing={false}
        className="h-auto min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:[--fade-size:0.75rem]"
      >
        {snapshot === undefined ? (
          <div
            role="status"
            aria-label={gt`Loading workflow runs`}
            className="px-(--sidebar-content-inset) py-1"
          >
            {SKELETON_ROWS.map((index) => (
              <div key={index} className="flex flex-col gap-1.5 px-2.5 py-2">
                <span className="h-2 w-1/3 rounded bg-muted/60" />
                <span
                  className="h-2.5 rounded bg-muted"
                  style={{ width: `${55 + ((index * 17) % 40)}%` }}
                />
              </div>
            ))}
          </div>
        ) : queue.length === 0 ? (
          allRuns ? (
            <p className="px-3 py-8 text-center text-xs text-sidebar-muted-foreground">
              {gt`No run matches the filter.`}
            </p>
          ) : null
        ) : (
          <ul
            ref={attachListbox}
            // Where the page puts focus back when what had it goes away, such as a choice
            // button disabled while its answer is sent; else it lands in the page header.
            data-workspace-focus-default
            role="listbox"
            tabIndex={0}
            aria-label={allRuns ? gt`Runs` : gt`Questions`}
            aria-activedescendant={
              current === null || !shown(current) ? undefined : rowId(current.key)
            }
            className="group/list flex min-h-full flex-col gap-0.5 px-(--sidebar-content-inset) pt-0 pb-2 outline-none"
          >
            {allRuns
              ? WORKFLOW_INBOX_TIERS.map((tier) => {
                  const rows = queue.filter((row) => row.tier === tier);
                  if (rows.length === 0) return null;
                  const closed = tierClosed(tier);
                  const visibleRows = tier === "finished" ? rows.slice(0, finishedLimit) : rows;
                  const hiddenCount = rows.length - visibleRows.length;
                  return (
                    <li
                      key={tier}
                      role="group"
                      aria-label={tierLabel(tier)}
                      className={tier === "finished" ? "mt-auto pt-2" : undefined}
                    >
                      {tier === "needs-you" ? null : (
                        <TierHeader
                          label={tierLabel(tier)}
                          count={rows.length}
                          expanded={!closed}
                          onToggle={() => {
                            const next = new Set(collapsed);
                            if (closed) next.delete(tier);
                            else next.add(tier);
                            setCollapsed(next);
                          }}
                        />
                      )}
                      {closed ? null : (
                        <ul role="presentation" className="flex flex-col gap-0.5">
                          {visibleRows.map(renderRow)}
                          {hiddenCount > 0 ? (
                            <li>
                              <button
                                type="button"
                                onClick={() => setFinishedLimit((n) => n + FINISHED_PAGE_COUNT)}
                                className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                              >
                                <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
                                {gt`${plural(
                                  { count: Math.min(hiddenCount, FINISHED_PAGE_COUNT) },
                                  {
                                    one: part`Show ${{ count: Math.min(hiddenCount, FINISHED_PAGE_COUNT) }} more`,
                                    other: part`Show ${{ count: Math.min(hiddenCount, FINISHED_PAGE_COUNT) }} more`,
                                  },
                                )}`}
                              </button>
                            </li>
                          ) : null}
                        </ul>
                      )}
                    </li>
                  );
                })
              : queue.map(renderRow)}
          </ul>
        )}
        {sidebarHost.managed && approvals ? null : clearQueue}
      </ScrollArea>
    </section>
  );
  return (
    <div
      ref={root}
      // The column's header keeps clear of window controls while it reaches the window's edge.
      data-workflows-panel={panelShown ? "shown" : "hidden"}
      className="flex min-h-0 min-w-0 flex-1"
    >
      {sidebarHost.managed
        ? sidebarHost.slot === null
          ? null
          : createPortal(listSectionEl, sidebarHost.slot)
        : listSectionEl}
      {panelSurface === null || previewHidden || !panelOpen ? (
        sidebarHost.managed ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <WorkspacePageHeader data-chat-header electron={isElectron}>
              <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
                <WorkspaceBreadcrumbItem current>
                  <WorkspaceBreadcrumbText>
                    <T>Workflows</T>
                  </WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbItem>
              </WorkspaceBreadcrumb>
              {wide && panelSurface !== null ? (
                <div className="mr-px flex shrink-0 items-center gap-1">{layoutControls}</div>
              ) : null}
            </WorkspacePageHeader>
            {approvals ? clearQueue : null}
          </div>
        ) : null
      ) : (
        <div data-workflows-detail-pane="" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <RightPanelTabs
            ref={rightPanelTabs}
            mode="embedded"
            open={panelOpen}
            header={
              siblings.length === 0 ? (
                <WorkspacePageHeader data-chat-header electron={isElectron}>
                  <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
                    <WorkspaceBreadcrumbItem
                      current={!approvals && selected?.run?.workflow === undefined}
                    >
                      {approvals ? (
                        <button
                          type="button"
                          className="cursor-pointer hover:text-foreground"
                          onClick={() => changeView("all")}
                        >
                          <WorkspaceBreadcrumbText>
                            <T>Workflows</T>
                          </WorkspaceBreadcrumbText>
                        </button>
                      ) : (
                        <WorkspaceBreadcrumbText>
                          <T>Workflows</T>
                        </WorkspaceBreadcrumbText>
                      )}
                    </WorkspaceBreadcrumbItem>
                    {approvals ? (
                      <>
                        <WorkspaceBreadcrumbSeparator />
                        <WorkspaceBreadcrumbItem current>
                          <WorkspaceBreadcrumbText>
                            <T>Needs approval</T>
                          </WorkspaceBreadcrumbText>
                        </WorkspaceBreadcrumbItem>
                      </>
                    ) : selected?.run?.workflow === undefined ? null : (
                      <>
                        <WorkspaceBreadcrumbSeparator>
                          <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                        </WorkspaceBreadcrumbSeparator>
                        <WorkspaceBreadcrumbItem current>
                          <WorkspaceBreadcrumbText>{selected.run.workflow}</WorkspaceBreadcrumbText>
                        </WorkspaceBreadcrumbItem>
                      </>
                    )}
                  </WorkspaceBreadcrumb>
                  {approvals && position >= 0 ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <span
                        aria-hidden
                        className="me-1 hidden h-1 w-10 overflow-hidden rounded-full bg-muted sm:block"
                      >
                        <span
                          className="block h-full bg-info"
                          style={{ width: `${((position + 1) / queue.length) * 100}%` }}
                        />
                      </span>
                      <span
                        role="status"
                        className="me-1 text-xs text-muted-foreground tabular-nums"
                      >
                        {gt`${{ current: position + 1 }} of ${{ total: queue.length }}`}
                      </span>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={!queue.slice(0, position).some(rowWaits)}
                        aria-label={gt`Previous question`}
                        onClick={() => {
                          move(-1);
                          focusList();
                        }}
                      >
                        <ChevronUpIcon aria-hidden />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={!queue.slice(position + 1).some(rowWaits)}
                        aria-label={gt`Next question`}
                        onClick={() => {
                          move(1);
                          focusList();
                        }}
                      >
                        <ChevronDownIcon aria-hidden />
                      </Button>
                    </div>
                  ) : null}
                  {wide && panelOpen ? (
                    <div className="mr-px flex shrink-0 items-center gap-1">{layoutControls}</div>
                  ) : null}
                </WorkspacePageHeader>
              ) : undefined
            }
            keybindings={keybindings}
            getShortcutContext={getWorkflowsShortcutContext}
            // While collapsed the toggle sits beside the search, so only one is ever in reach.
            layoutControls={
              wide && panelOpen ? (
                <div className="mr-px flex items-center gap-1">{layoutControls}</div>
              ) : null
            }
            surfaces={panelSurfaces}
            environmentId={environmentId}
            activeSurfaceId={shownSibling?.surface.id ?? panelSurface.id}
            pendingSurfaceIds={EMPTY_SET}
            previewSessions={EMPTY_RECORD}
            desktopByTabId={EMPTY_RECORD}
            terminalLabelsById={EMPTY_MAP}
            onActivate={(surface) => {
              const entry = siblingOf(surface);
              if (entry === null) showRun();
              else changePane(openWorkflowPaneTab(ownPane, entry.tab));
            }}
            onCloseSurface={(surface) => {
              const entry = siblingOf(surface);
              if (entry === null) closeRunTab();
              else closeSiblings([entry.index]);
            }}
            onCloseSelectedSurfaces={(surfaces) => {
              closeSiblings(surfaces.flatMap((surface) => siblingOf(surface)?.index ?? []));
              if (surfaces.some((surface) => siblingOf(surface) === null)) closeRunTab();
            }}
            onCloseOtherSurfaces={(surface) =>
              closeSiblings(
                siblings.flatMap((entry) => (entry.surface.id === surface.id ? [] : entry.index)),
              )
            }
            onCloseSurfacesToRight={(surface) => {
              const from = siblingOf(surface)?.index ?? -1;
              closeSiblings(siblings.flatMap((entry) => (entry.index > from ? entry.index : [])));
            }}
            onCloseAllSurfaces={() => {
              closeSiblings(siblings.map((entry) => entry.index));
              closeRunTab();
            }}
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
            <section
              ref={detailSection}
              aria-label={ask === null ? gt`The picked run` : gt`The picked question`}
              className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {detailContent}
            </section>
          </RightPanelTabs>
        </div>
      )}
    </div>
  );
}

function getWorkflowsShortcutContext() {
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

/** Two-column fallback matching the Threads sidebar width and surface when no right panel is rendered. */
const WORKFLOWS_COLUMN_CLASS =
  "flex min-h-0 w-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar surface-grain text-sidebar-foreground md:w-(--sidebar-width)";

function WorkflowsColumns({
  sidebar,
  children,
}: {
  readonly sidebar?: ReactNode;
  readonly children: ReactNode;
}) {
  const sidebarOpen = useSidebarOpen();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div className={cn(WORKFLOWS_COLUMN_CLASS, !sidebarOpen && "md:hidden")}>
        {sidebar}
        <div className="min-h-0 flex-1" />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}

function TierHeader({
  label,
  count,
  expanded,
  onToggle,
}: {
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <div className="mx-0.5 h-8">
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={onToggle}
        accessory={<span className="font-normal tabular-nums">{count}</span>}
      >
        {label}
      </CollapsibleSectionHeader>
    </div>
  );
}

type RowTone = "input" | "failed" | "working" | "quiet";
const ROW_TONE_DOT: Record<Exclude<RowTone, "quiet">, string> = {
  input: "bg-warning",
  failed: "bg-destructive",
  working: "bg-sidebar-foreground/60",
};
// Waiting on you reads at full contrast, work under way slightly softer, ended work quietest.
const TIER_TITLE: Record<WorkflowInboxTier, string> = {
  "needs-you": "text-sidebar-foreground",
  running: "text-sidebar-foreground/85",
  finished: "text-sidebar-muted-foreground",
};
// Past this long without a change, a run that says it is working is worth a second look.
const QUIET_MS = 15 * 60_000;

const retryingNode = (node: WorkflowRunNode): WorkflowRunNode | undefined =>
  node.run.status === "paused" && node.run.resumesAt !== null
    ? node
    : node.children.map(retryingNode).find((found) => found !== undefined);

function useRowState({
  node,
  questionTitle,
  asks,
  answered,
  pending,
  failed,
  nowMs,
}: {
  readonly node: WorkflowRunNode | null;
  readonly questionTitle: string;
  readonly asks: boolean;
  readonly answered: string | null;
  readonly pending: string | null;
  readonly failed: boolean;
  readonly nowMs: number;
}): { readonly indicator: ReactNode; readonly text: string; readonly tone: RowTone } {
  const gt = useGT();
  const m = useMessages();
  const dot = (tone: Exclude<RowTone, "quiet">) => (
    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", ROW_TONE_DOT[tone])} />
  );
  if (answered !== null) {
    return {
      indicator: <AnswerMark choice={answered} />,
      text: answered,
      tone: "quiet",
    };
  }
  if (pending !== null) {
    return { indicator: <Spinner className="size-3 shrink-0" />, text: pending, tone: "quiet" };
  }
  if (asks) {
    const tone = failed ? "failed" : "input";
    return { indicator: dot(tone), text: questionTitle, tone };
  }
  if (node === null) return { indicator: null, text: "", tone: "quiet" };
  const { run } = node;
  const state = workflowRunState(node, m);
  if (state.tone === "input") {
    return { indicator: dot("input"), text: state.word, tone: "input" };
  }
  if (state.tone === "failed") {
    return { indicator: dot("failed"), text: state.word, tone: "failed" };
  }
  const retrying = run.endedAt === null ? retryingNode(node) : undefined;
  if (retrying !== undefined) {
    return {
      indicator: (
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
      ),
      text: workflowRunNow(retrying, m, nowMs),
      tone: "quiet",
    };
  }
  if (run.endedAt !== null) {
    return {
      indicator: null,
      // Completed is the normal Finished state: keep finished rows clean and quiet.
      text: run.status === "completed" ? "" : state.word,
      tone: "quiet",
    };
  }
  const step = run.progress?.step ?? null;
  const childWorking = node.children.some(
    (child) => child.run.endedAt === null && child.run.status === "running",
  );
  const working = state.tone === "working" || step?.status === "running" || childWorking;
  const changedMs = Math.max(
    Date.parse(run.updatedAt),
    step === null ? 0 : Date.parse(step.startedAt),
  );
  const text =
    step !== null && step.status === "running"
      ? lastStepSegment(step.name, (pool) => gt`Waiting for ${{ pool }}`)
      : state.word;
  if (working && nowMs - changedMs > QUIET_MS && !childWorking) {
    return {
      // Quiet hollow ring instead of amber: amber is reserved for items waiting on the user.
      indicator: (
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full border border-muted-foreground/75"
        />
      ),
      text,
      tone: "quiet",
    };
  }
  return {
    indicator: working ? (
      dot("working")
    ) : (
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
    ),
    text,
    tone: working ? "working" : "quiet",
  };
}

/** Pulls `#123` from a GitHub/GitLab PR or issue URL when the stored reference has no typed number. */
function subjectNumberLabel(subject: WorkflowRunSubject, item: WorkflowInboxRow["item"]): string {
  const base = workflowReferenceLabel(subject);
  if (base.startsWith("#")) return base;
  const url = subject.url ?? "";
  if (item === "pr") {
    const match = url.match(/\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/);
    if (match?.[1]) return `#${match[1]}`;
  }
  if (item === "issue") {
    const match = url.match(/\/issues\/(\d+)(?:[/?#]|$)/);
    if (match?.[1]) return `#${match[1]}`;
  }
  return base;
}

/** When a row's age counts from: since it waits on you, since it started, or since it ended. */
const rowSince = (row: WorkflowInboxRow) => {
  if (row.tier === "needs-you" || row.ask !== null) {
    return row.ask?.question.askedAt ?? row.run?.updatedAt ?? null;
  }
  if (row.run === null) return null;
  return row.tier === "finished" ? (row.run.endedAt ?? row.run.updatedAt) : row.run.startedAt;
};

/** Display-cases lowercase choice labels ("file it" -> "File it") without mutating submitted values. */
function displayChoiceLabel(value: string): string {
  if (value.length === 0) return value;
  const first = value[0]!;
  return first === first.toLowerCase() && first !== first.toUpperCase()
    ? `${first.toUpperCase()}${value.slice(1)}`
    : value;
}

function AnswerLabel({ choice }: { readonly choice: string }) {
  switch (choice.toLowerCase()) {
    case "approve":
      return <T>Approved</T>;
    case "hold":
      return <T>Held</T>;
    default:
      return displayChoiceLabel(choice);
  }
}

function AnswerMark({ choice }: { readonly choice: string }) {
  return choice.toLowerCase() === "hold" ? (
    <CirclePauseIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
  ) : (
    <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />
  );
}

function InboxRowItem({
  approvals,
  row,
  node,
  environmentLabel,
  asks,
  current,
  answered,
  pending,
  failed,
  onPick,
}: {
  readonly row: WorkflowInboxRow;
  readonly node: WorkflowRunNode | null;
  readonly environmentLabel: string | null;
  readonly approvals: boolean;
  /** A question is open on it, to decide here. */
  readonly asks: boolean;
  readonly current: boolean;
  readonly answered: string | null;
  readonly pending: string | null;
  readonly failed: boolean;
  readonly onPick: () => void;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const state = useRowState({
    node,
    questionTitle: row.ask?.view.title ?? "",
    asks,
    answered,
    pending,
    failed,
    nowMs,
  });
  const rawTitle = row.run?.title ?? row.ask?.view.title ?? row.runId;
  const title = cleanRunTitle(rawTitle, row.run?.workflow);
  const subject = row.run?.subject;
  const subjectText = subject === undefined ? null : subjectNumberLabel(subject, row.item);
  const subjectLabel =
    subjectText === null
      ? null
      : row.item === "pr" && subjectText.startsWith("#")
        ? gt({ context: "a pull request's number, such as PR #12" })`PR ${{
            number: subjectText,
          }}`
        : row.item === "issue" && subjectText.startsWith("#")
          ? gt({ context: "an issue's number, such as Issue #12" })`Issue ${{
              number: subjectText,
            }}`
          : subjectText;
  const redundantSubject = subjectLabel !== null && title.includes(subjectLabel);
  const since = rowSince(row);
  const secondaryText = state.text || (row.tier === "finished" ? row.run?.workflow : "") || "";
  const showSecondaryText = secondaryText !== "" && secondaryText !== title;
  const tags = row.run?.tags ?? [];
  const hasSecondaryLine =
    showSecondaryText ||
    (!redundantSubject && subjectLabel !== null) ||
    tags.length > 0 ||
    environmentLabel !== null;
  return (
    <li
      id={rowId(row.key)}
      role="option"
      aria-selected={current}
      data-inbox-row={row.key}
      data-tier={row.tier}
      ref={current ? keepInView : undefined}
      className={cn(
        "flex cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-1.5 select-none",
        current
          ? "bg-info/15 text-sidebar-foreground ring-1 ring-info/30 ring-inset group-focus-visible/list:ring-info/60 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-sidebar-row-hover",
      )}
      onClick={onPick}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex w-2 shrink-0 items-center justify-center">
          {approvals && state.tone === "input" ? null : state.indicator}
        </span>
        <span
          data-row-title
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-5",
            answered === null
              ? current
                ? "font-medium text-sidebar-foreground"
                : TIER_TITLE[row.tier]
              : "text-sidebar-muted-foreground",
          )}
        >
          {title}
        </span>
        <RowAge value={since} nowMs={nowMs} />
      </span>
      {hasSecondaryLine ? (
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden ps-3.5 text-xs text-sidebar-muted-foreground/85">
          {showSecondaryText ? (
            <span
              data-row-status
              className={cn(
                "min-w-0 flex-1 truncate",
                state.tone === "failed" && "text-destructive-foreground",
              )}
            >
              {answered === null ? secondaryText : <AnswerLabel choice={answered} />}
            </span>
          ) : null}
          {!redundantSubject && subjectLabel !== null ? (
            <span className="shrink-0 truncate">{subjectLabel}</span>
          ) : null}
          {tags.map((tag) => (
            <span key={`tag:${tag}`} className="shrink-0 truncate">
              #{tag}
            </span>
          ))}
          {environmentLabel !== null ? (
            <span className="shrink-0 truncate">{environmentLabel}</span>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

function RowAge({ value, nowMs }: { readonly value: string | null; readonly nowMs: number }) {
  const age = value === null ? null : formatRelativeTime(value, nowMs);
  return (
    <span
      data-row-age
      className="shrink-0 text-right text-xs whitespace-nowrap text-sidebar-muted-foreground tabular-nums"
    >
      {age?.value}
    </span>
  );
}

function QueueClear({
  answered,
  hiddenWaiting,
  onShowAll,
}: {
  readonly answered: number;
  readonly hiddenWaiting: number;
  readonly onShowAll: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <CheckIcon aria-hidden className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium">
        {answered === 0 ? gt`Nothing here waits on you.` : gt`Queue clear.`}
      </p>
      <p className="text-xs text-muted-foreground">
        {answered === 0 ? null : gt`${{ count: answered }} answered in this session. `}
        {hiddenWaiting > 0
          ? gt`${plural(
              { count: hiddenWaiting },
              {
                one: part`${{ count: hiddenWaiting }} more waits outside this filter.`,
                other: part`${{ count: hiddenWaiting }} more wait outside this filter.`,
              },
            )}`
          : null}
      </p>
      {hiddenWaiting > 0 ? (
        <Button size="sm" variant="outline" onClick={onShowAll}>
          <T>Show all</T>
        </Button>
      ) : null}
    </div>
  );
}

/** A tab the run opened, as the app's own tab for its kind: a pull request, issue or thread. */
function siblingSurface(
  tab: WorkflowPaneTab,
  environmentId: EnvironmentId,
  references: ReadonlyArray<WorkflowRunSubject>,
  environmentLabel: (id: EnvironmentId) => string,
): RightPanelSurface {
  if ("thread" in tab) {
    const threadId = ThreadId.make(tab.thread);
    if (tab.env === undefined || tab.env === environmentId) {
      return { id: `thread:${threadId}`, kind: "thread", threadId };
    }
    const threadEnvironmentId = EnvironmentId.make(tab.env);
    return linkedThreadSurface({
      viaEnvironmentId: environmentId,
      environmentId: threadEnvironmentId,
      threadId,
      label: environmentLabel(threadEnvironmentId),
      title: null,
    });
  }
  const reference = references.find((candidate) => showsReference(tab, candidate));
  const pullRequest = reference === undefined ? null : workflowReferencePullRequest(reference);
  const url = reference?.url == null ? {} : { url: reference.url };
  if (pullRequest !== null) {
    return pullRequestSurface({
      environmentId,
      projectId: pullRequest.projectId,
      ...(pullRequest.host === undefined ? {} : { host: pullRequest.host }),
      repository: pullRequest.repository,
      number: pullRequest.number,
      ...url,
    });
  }
  const issue = reference === undefined ? null : workflowReferenceIssue(reference);
  if (issue !== null) {
    return issueSurface({
      environmentId,
      projectId: issue.projectId,
      tracker: issue.tracker,
      ...(issue.host === undefined ? {} : { host: issue.host }),
      scope: issue.scope,
      key: issue.key,
      ...url,
    });
  }
  // Until the run's references load, or once it no longer lists the item: named by its key.
  return {
    id: `workflow-run:${environmentId}:link:${tab.kind}:${tab.key}`,
    kind: "workflow-run",
    environmentId,
    runId: "",
    title: reference === undefined ? tab.key : workflowReferenceLabel(reference),
  };
}

/** The keys that move on from the action bar, quiet beside what it decides. */
function TriageHint({ choiceCount }: { readonly choiceCount?: number | undefined }) {
  return (
    <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      {choiceCount !== undefined && choiceCount > 0 ? (
        <>
          <Kbd>{choiceCount === 1 ? "1" : `1–${choiceCount}`}</Kbd>
          <T context="keys that choose an option in a workflow question">choose</T>
        </>
      ) : null}
      <Kbd>J K</Kbd>
      <T context="keys that move to the next workflow run">next run</T>
    </span>
  );
}

function DecisionBar({
  ask,
  answered,
  closedElsewhere,
  pending,
  error,
  armed,
  canAnswer,
  reasonRef,
  hint,
  onReason,
  onCancel,
  onSubmit,
}: {
  readonly ask: WorkflowInboxAsk;
  readonly answered: string | null;
  readonly closedElsewhere: boolean;
  readonly pending: string | null;
  readonly error: string | null;
  readonly armed: string | null;
  readonly canAnswer: boolean;
  readonly reasonRef: React.RefObject<HTMLTextAreaElement | null>;
  /** The keys that move on are told beside the status. */
  readonly hint: boolean;
  readonly onReason: (value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: (choice: WorkflowQuestionChoice) => void;
}) {
  const gt = useGT();
  const reason = useAtomValue(workflowReasonsAtom).get(ask.key) ?? "";
  const { view } = ask;
  if (closedElsewhere) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>
          This question was closed somewhere else, so nothing here can answer it. Press J for the
          next one.
        </T>
      </p>
    );
  }
  if (answered !== null) {
    return (
      <p className="flex items-center gap-2 text-sm">
        <CheckIcon aria-hidden className="size-4 text-muted-foreground" />
        <T>
          Answered <Var>{answered}</Var>. The run goes on without you.
        </T>
      </p>
    );
  }
  const armedChoice = view.choices.find((choice) => choice.value === armed) ?? null;
  const needsReason = armedChoice?.requireReason === true && reason.trim() === "";
  const locked = pending !== null || !canAnswer;
  return (
    <div>
      <div className="-mx-2.5 flex flex-col gap-0.5">
        {view.choices.map((choice, index) => {
          const isArmed = choice.value === armed;
          return (
            <button
              key={choice.value}
              type="button"
              disabled={locked}
              aria-pressed={isArmed}
              onClick={(event) => {
                if (event.detail <= 1) onSubmit(choice);
              }}
              className={cn(
                "flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:cursor-default disabled:opacity-60",
                isArmed ? "bg-info/15" : "hover:bg-accent/50",
              )}
            >
              <Kbd variant="outline" className="mt-0.5 w-5 shrink-0 justify-center">
                {index + 1}
              </Kbd>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium wrap-anywhere text-foreground">
                    {displayChoiceLabel(choice.value)}
                  </span>
                  {choice.value === pending ? <Spinner className="size-3.5 self-center" /> : null}
                  {choice.requireReason ? (
                    <span className="text-xs font-normal text-muted-foreground">
                      <T>Reason required</T>
                    </span>
                  ) : null}
                </span>
                {choice.description === null ? null : (
                  <span className="text-xs leading-relaxed text-muted-foreground">
                    {choice.description}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      <ComposerSurface.Shell className="mt-2">
        <ComposerSurface.Host className="flex flex-col p-2 text-sm focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset [&_textarea]:max-h-24 [&_textarea]:resize-none">
          <Textarea
            ref={reasonRef}
            unstyled
            rows={1}
            size="sm"
            className="flex"
            value={reason}
            dir={textDirection(reason) ?? "auto"}
            disabled={locked}
            aria-label={gt`Reason for ${{ title: view.title }}`}
            placeholder={
              armedChoice?.requireReason === true
                ? gt`Reason required for ${{ choice: displayChoiceLabel(armedChoice.value) }}`
                : gt`Add a reason…`
            }
            onChange={(event) => onReason(event.currentTarget.value)}
          />
          <div
            className="mt-1 flex min-h-6 flex-wrap items-center gap-1 ps-2 text-xs text-muted-foreground"
            aria-live="polite"
          >
            {pending !== null ? (
              <T>
                Sending <Var>{pending}</Var>…
              </T>
            ) : error !== null && armedChoice === null ? (
              <span className="text-destructive-foreground">
                <T>
                  Not answered: <Var>{error}</Var>. Nothing changed; try again.
                </T>
              </span>
            ) : !canAnswer ? (
              <T>You can read this question but not answer it here.</T>
            ) : armedChoice !== null ? (
              <>
                <Button size="xs" variant="ghost-muted" className="ms-auto" onClick={onCancel}>
                  <Kbd>Esc</Kbd>
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  className="max-w-full"
                  disabled={needsReason}
                  onClick={() => onSubmit(armedChoice)}
                >
                  <span className="truncate">{displayChoiceLabel(armedChoice.value)}</span>
                  <span aria-hidden>↵</span>
                </Button>
              </>
            ) : hint ? (
              <>
                <Kbd>R</Kbd>
                <TriageHint choiceCount={Math.min(9, view.choices.length)} />
              </>
            ) : null}
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

/** A run paused until a person resumes it: Resume, Stop, and where it goes on from. */
function HeldBar({
  environmentId,
  run,
  busy,
  canResume,
  canStop,
  hint,
  onResume,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly busy: boolean;
  readonly canResume: boolean;
  readonly canStop: boolean;
  readonly hint: boolean;
  readonly onResume: () => void;
  readonly onStop: () => void;
}) {
  const steps = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  ).data?.steps;
  const failedAt = steps?.findLast((step) => step.status === "failed")?.name ?? null;
  return (
    <div className="flex flex-wrap items-center gap-2" aria-live="polite">
      <Button disabled={busy || !canResume} onClick={onResume}>
        <PlayIcon aria-hidden />
        <T>Resume</T>
        <Kbd>Enter</Kbd>
      </Button>
      <Button variant="destructive-outline" disabled={busy || !canStop} onClick={onStop}>
        <CircleStopIcon aria-hidden />
        <T>Stop</T>
      </Button>
      <span className="text-xs text-muted-foreground">
        {!canResume ? (
          run.retired ? (
            <T>It cannot go on until its workflow version is registered again.</T>
          ) : (
            <T>You can read this run but not resume it here.</T>
          )
        ) : failedAt === null ? null : (
          <T>
            Resumes at <Var>{failedAt}</Var>
          </T>
        )}
      </span>
      {hint ? <TriageHint /> : null}
    </div>
  );
}

/** Under a sibling tab while the run's question waits: what it asks, how long, and the way back. */
function ReturnBar({
  ask,
  runTitle,
  onBack,
}: {
  readonly ask: WorkflowRunFeedAsk;
  readonly runTitle: string | null;
  readonly onBack: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-t px-5 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{ask.title}</p>
        <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="flex shrink-0 items-center gap-1 font-medium text-foreground">
            <MessageCircleQuestionMarkIcon aria-hidden className="size-3.5" />
            {ask.kindLabel}
          </span>
          <span className="truncate">
            {runTitle === null ? (
              <T>
                waiting{" "}
                <Var>
                  <WorkflowAge value={ask.askedAt} />
                </Var>
              </T>
            ) : (
              <T>
                waiting{" "}
                <Var>
                  <WorkflowAge value={ask.askedAt} />
                </Var>{" "}
                in <Var>{runTitle}</Var>
              </T>
            )}
          </span>
        </p>
      </div>
      <Button size="sm" variant="ghost" onClick={onBack}>
        <Kbd>Esc</Kbd>
        <T>back to run</T>
      </Button>
    </div>
  );
}
