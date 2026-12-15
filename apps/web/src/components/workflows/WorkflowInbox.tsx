import { WORKSPACE_LIST_CARD } from "../WorkspaceListLayout";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowReferenceLabel,
  workflowResultLines,
  workflowRunInvolves,
  workflowRunLists,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowRunSubject,
  WorkflowRequestError,
  type WorkflowStep,
} from "@t3tools/contracts";
import { useMessages, part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  Maximize2Icon,
  PanelsTopLeftIcon,
  SearchIcon,
  WorkflowIcon,
  XIcon,
} from "~/lib/appIcons";
import { useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn, isMacPlatform } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import type { WorkflowPaneTab } from "./workflowPane.logic";
import {
  useOpenReferencePage,
  WorkflowReferenceChip,
  WorkflowReferenceMark,
  WorkflowReferencePanel,
} from "./WorkflowReferences";
import WorkflowThreadPane, { useOpenThreadPage } from "./WorkflowThreadPane";
import {
  RelativeLabel,
  WorkflowChip,
  WorkflowRunFeed,
  type WorkflowThreadTarget,
} from "./WorkflowRunFeed";
import { useWorkflowRunPhase, WORKFLOW_TONE_TEXT, WorkflowRunTrack } from "./WorkflowRunProgress";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import {
  workflowInboxLinks,
  workflowInboxNext,
  workflowInboxPrimaryLink,
  workflowInboxQueue,
  workflowInboxRows,
  workflowInboxRunList,
  workflowInboxRunRows,
  workflowInboxStep,
  type WorkflowInboxAsk,
  type WorkflowInboxFilter,
  type WorkflowInboxLinks,
  type WorkflowInboxRow,
} from "./workflowInbox.logic";

const isWorkflowRequestError = Schema.is(WorkflowRequestError);

const STEP_DOT_TONE: Record<WorkflowStep["status"], string> = {
  running: "bg-info",
  failed: "bg-destructive",
  completed: "bg-success",
};

// Unsent reasons outlive the inbox, which unmounts while its environment reconnects.
const workflowReasonsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive),
);

const EVERY_KIND = "*";
const EVERY_WORKFLOW = "";
const SKELETON_ROWS = Array.from({ length: 14 }, (_, index) => index);
const WORKFLOWS_GUIDE_URL = "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md";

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

// Where the numbers arm a choice. Not in a field or letter-taking widget, nor on a control of the
// run or linked item: those are another view's, whose own Enter must stay theirs.
const KEY_AREAS: ReadonlySet<FocusArea> = new Set<FocusArea>(["list", "viewer", "control", "page"]);

const rowId = (key: string) => `workflow-inbox-${encodeURIComponent(key)}`;

interface Answered {
  /** The question's row as Needs you lists it, so it keeps its place there once answered. */
  readonly row: WorkflowInboxRow;
  readonly choice: string;
}

export type WorkflowsScope = "needs-you" | "all";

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
 * Workflows as one workspace: a dense list to scan and filter, and the picked row beside it. A
 * row with a question open is decided right there, in either scope; one without shows its run.
 * Needs you lists the open questions and moves on once one is answered; All runs lists every
 * piece of work, with the same rows, keys and detail.
 */
export function WorkflowInbox({
  environmentId,
  scope,
  framed = false,
  selectedRunId,
  runOpen,
  onOpenRunDetail,
  onCloseRunDetail,
  onOpenRun,
  onPickRun,
  shownTab,
  onOpenReference,
  onCloseLinked,
  onOpenThread,
  onOpenDefinitions,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: WorkflowsScope;
  /** Frames the inbox inside a rounded card when shown below Level-1 navigation tabs. */
  readonly framed?: boolean;
  /** The run the address names: the list opens on it, and moves to it when it changes. */
  readonly selectedRunId: string | null;
  /** The picked question's run shows in place of the question, with the decision below. */
  readonly runOpen: boolean;
  readonly onOpenRunDetail: (runId: string) => void;
  readonly onCloseRunDetail: () => void;
  /** Shows another run, such as the one a run was started by. */
  readonly onOpenRun: (runId: string) => void;
  /** Reports the picked row's run label when the user selects another run in the list. */
  readonly onPickRun?: ((label: string | null) => void) | undefined;
  /** The linked item shown in place of the detail, or null while the detail shows. */
  readonly shownTab: WorkflowPaneTab | null;
  /** Shows a linked issue, pull request or thread in the app's own view, in place of the detail. */
  readonly onOpenReference: (
    runId: string,
    reference: WorkflowRunSubject,
    opener: HTMLButtonElement | null,
  ) => void;
  readonly onCloseLinked: () => void;
  /** Shows an agent step's thread in place of the detail, on the environment it runs in. */
  readonly onOpenThread: (runId: string, thread: WorkflowThreadTarget) => void;
  readonly onOpenDefinitions: () => void;
}) {
  const gt = useGT();
  const wide = useMediaQuery("lg");
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const [filter, setFilter] = useState<WorkflowInboxFilter>({
    text: "",
    kind: null,
    sort: "oldest",
  });
  const [workflow, setWorkflow] = useState(EVERY_WORKFLOW);
  const [showSkipped, setShowSkipped] = useState(false);
  // The row itself, not its key: one closed elsewhere stays shown where it was.
  const [picked, setPicked] = useState<WorkflowInboxRow | null>(null);
  // On narrow screens the list and the detail take turns; a link to a run opens on the run.
  const [reading, setReading] = useState(selectedRunId !== null || shownTab !== null);
  // Decisions are kept by question, so a draft or an answer is the same in either scope.
  const [answered, setAnswered] = useState<ReadonlyMap<string, Answered>>(() => new Map());
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Read on demand: only the preview shows the draft, so typing re-renders it, not the list.
  const registry = useContext(RegistryContext);
  const reasonFor = (key: string) =>
    registry.get(workflowReasonsAtom(environmentId)).get(key)?.trim() ?? "";
  const setReasons = useAtomSet(workflowReasonsAtom(environmentId));
  const [armed, setArmed] = useState<{ readonly key: string; readonly choice: string } | null>(
    null,
  );
  const root = useRef<HTMLDivElement | null>(null);
  const filterInput = useRef<HTMLInputElement | null>(null);
  const reasonInput = useRef<HTMLTextAreaElement | null>(null);
  // The linked item's whole box, and its scrolling body that takes focus to be read.
  const viewerBox = useRef<HTMLDivElement | null>(null);
  const viewerScroll = useRef<HTMLDivElement | null>(null);
  const viewerFocusPending = useRef(false);
  // The run, in place of a question or as the detail of a run that asks nothing.
  const runBox = useRef<HTMLDivElement | null>(null);
  const runScroll = useRef<HTMLDivElement | null>(null);
  const runFocusPending = useRef(false);
  const runOpenedFrom = useRef<HTMLElement | null>(null);
  const refocusUnderLinked = useRef<HTMLElement | null>(null);
  const [focusLayer, setFocusLayer] = useState<"viewer" | "run" | null>(null);
  // What opened the linked item with a pointer, which focus returns to; null for the keyboard.
  const openedFrom = useRef<HTMLElement | null>(null);
  const [focusArea, setFocusArea] = useState<FocusArea>("list");
  const listbox = useRef<HTMLDivElement | null>(null);
  const list = useRef<LegendListRef | null>(null);
  // Picks made by the person, so an answer that lands later knows whether they moved on.
  const picks = useRef(0);
  const detailSection = useRef<HTMLElement | null>(null);

  // A run the address comes to name, as from a link, shows as itself, whatever the list holds:
  // a run another invoked, or one this scope does not list. Picking a row leaves it.
  const [named, setNamed] = useState(selectedRunId);
  const [seenRunId, setSeenRunId] = useState(selectedRunId);
  if (selectedRunId !== seenRunId) {
    setSeenRunId(selectedRunId);
    setNamed(selectedRunId);
    if (selectedRunId !== null) setReading(true);
  }
  // A run the list leaves out is read on its own: the list holds only the newest runs. Picking it
  // after a link named it keeps it, though the pick lets go of the link.
  const wanted = named ?? picked?.runId ?? null;
  const lookUp =
    wanted !== null && live.data !== null && !live.data.runs.some((run) => run.runId === wanted);
  const unlisted = useEnvironmentQuery(
    lookUp ? serverEnvironment.workflowRun({ environmentId, input: { runId: wanted } }) : null,
  );
  const snapshot =
    live.data === null ||
    (named !== null && lookUp && unlisted.data === null && unlisted.error === null)
      ? undefined
      : withWorkflowRun(live.data, unlisted.data);
  const allRuns = scope === "all";
  const open = snapshot === undefined ? [] : workflowInboxRows(snapshot);
  const openKeys = new Set(open.map((row) => row.key));
  /** A question still to decide here: open on the server and not answered in this session. */
  const askOpen = (ask: WorkflowInboxAsk | null): ask is WorkflowInboxAsk =>
    ask !== null && openKeys.has(ask.key) && !answered.has(ask.key);
  const groups =
    snapshot === undefined
      ? null
      : groupWorkflowRuns(
          snapshot.workflows,
          listedWorkflowRuns(snapshot.runs, true).runs,
          snapshot.questions,
        );
  const nodes = groups === null ? [] : allWorkflowRunNodes(groups);
  const nodeById = new Map(nodes.map((node) => [node.run.runId, node]));
  // A run another invoked is reached through the piece of work it is part of.
  const rootOf = (runId: string) => {
    let node = nodeById.get(runId);
    while (node?.run.parentRunId != null && nodeById.has(node.run.parentRunId)) {
      node = nodeById.get(node.run.parentRunId);
    }
    return node?.run.runId ?? runId;
  };
  const skipped = snapshot === undefined ? 0 : listedWorkflowRuns(snapshot.runs, false).skipped;
  const workflowNames = groups?.workflows.filter((section) => !section.neverRan) ?? [];
  const section = workflowNames.find((candidate) => candidate.name === workflow) ?? null;
  const answeredRows = [...answered.values()].map((entry) => entry.row);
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
    ? workflowInboxRunList(
        workflowInboxRunRows(
          (groups === null ? [] : workflowRunLists(groups).all).filter(
            (node) =>
              (section === null || workflowRunInvolves(node, section.name)) &&
              (showSkipped || node.run.status !== "skipped" || node.run.runId === picked?.runId),
          ),
        ),
        filter.text,
      )
    : workflowInboxQueue(
        open,
        closedElsewhere === null ? answeredRows : [...answeredRows, closedElsewhere],
        filter,
      );
  const queueByKey = new Map(queue.map((row) => [row.key, row]));
  // Under Needs you the list moves over answered rows; under All runs every run is a stop.
  const stops = (key: string) => allRuns || askOpen(queueByKey.get(key)?.ask ?? null);
  const names = (row: WorkflowInboxRow, runId: string | null) =>
    runId !== null &&
    (row.runId === runId || row.runId === rootOf(runId) || row.ask?.question.runId === runId);
  const waiting = open.filter((row) => !answered.has(row.key)).length;
  const shownWaiting = allRuns ? 0 : queue.filter((row) => askOpen(row.ask)).length;
  const hiddenWaiting = waiting - shownWaiting;
  const namedNode = named === null ? undefined : nodeById.get(named);
  // Only once the runs have loaded can a link be said to name none of them.
  const namedMissing = named !== null && snapshot !== undefined && namedNode === undefined;
  const namedRow = namedNode === undefined ? null : (workflowInboxRunRows([namedNode])[0] ?? null);
  /** The row of the list that stands for `row`: itself, its question, or its piece of work. */
  const listedRow = (row: WorkflowInboxRow) =>
    queueByKey.get(row.key) ??
    (row.ask === null
      ? undefined
      : queue.find((candidate) => candidate.ask?.key === row.ask?.key)) ??
    (allRuns ? queueByKey.get(`run:${rootOf(row.runId)}`) : undefined) ??
    null;
  // The pick follows across scopes: the same question, else the same run, else the first stop.
  const pickedRow =
    picked === null
      ? null
      : (queueByKey.get(picked.key) ??
        queue.find(
          (row) =>
            names(row, picked.runId) || (picked.ask !== null && row.ask?.key === picked.ask.key),
        ) ??
        null);
  // Opening the picked question's run names that run; the question stays the one picked, even
  // while a filter hides it from the list.
  const selected: WorkflowInboxRow | null =
    named !== null && picked !== null && picked.runId === named
      ? (queueByKey.get(picked.key) ?? picked)
      : named !== null
        ? namedRow === null
          ? null
          : (queueByKey.get(namedRow.key) ?? namedRow)
        : (pickedRow ?? queue.find((row) => stops(row.key)) ?? null);
  /** The row the list highlights and J and K move from. */
  const current = selected === null ? null : listedRow(selected);
  const currentIndex = current === null ? -1 : queue.findIndex((row) => row.key === current.key);
  // What shows is kept as picked, so the list reordering under it, an answer closing its question
  // or a switch of scope never moves the detail to another run, including one a link opened.
  const shownRow = current ?? selected;
  if (shownRow !== null && (picked === null || (named !== null && picked.key !== shownRow.key))) {
    setPicked(shownRow);
  }
  const ask = selected?.ask ?? null;
  const deciding = askOpen(ask);
  // The run shows as the detail of a row that asks nothing, or in place of the question.
  const runLayer = runOpen && ask !== null;
  const runShown = selected !== null && (ask === null || runOpen);
  const runNode = selected === null ? undefined : nodeById.get(selected.runId);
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
  // An item belongs to the run the link names; a link that names none shows no other run's.
  const shownReference =
    shownTab === null || selectedRunId === null
      ? null
      : (runReferences.find((reference) => showsReference(shownTab, reference)) ?? null);
  const shownStep =
    shownTab !== null && "thread" in shownTab
      ? ([...(detail.data?.steps ?? []), ...(rowDetail.data?.steps ?? [])].find(
          (step) => step.threadId === shownTab.thread,
        ) ?? null)
      : null;
  const referencesError = detail.error ?? rowDetail.error ?? null;
  const referencesLoaded =
    detail.data != null && (selected?.runId === detailRunId || rowDetail.data != null);
  const kindLabels = new Map(
    (snapshot?.workflows ?? []).flatMap((workflow) =>
      (workflow.asks ?? []).map(({ kind, label }) => [kind, label] as const),
    ),
  );
  const kindLabel = (kind: string) =>
    kindLabels.get(kind) ?? gt({ context: "workflow questions that have no kind" })`Other`;
  const kindCounts = new Map<string, number>();
  for (const row of open) {
    const kind = row.ask?.kind ?? "";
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
  /** Where focus is, which decides what the keys do and what the footer says they do. */
  const focusAreaOf = (target: EventTarget | null): FocusArea => {
    if (target === null || target === document.body) return "list";
    if (!(target instanceof Element)) return "outside";
    if (target === viewerScroll.current || target === runScroll.current) return "viewer";
    if (viewerBox.current?.contains(target) || runBox.current?.contains(target)) {
      return takesLetters(target) ? "viewer-widget" : "viewer-control";
    }
    if (target === listbox.current) return "list";
    if (root.current?.contains(target)) {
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
    refocusUnderLinked.current = listbox.current;
  };
  // A picked filter or order goes back to the list, once the picker has handed focus back to
  // its trigger; closing one without a pick leaves focus where it was.
  const filterApplied = useRef(false);
  const backToListOnceApplied = (open: boolean) => {
    if (open || !filterApplied.current) return;
    filterApplied.current = false;
    focusList();
  };
  // A view that is not mounted yet takes focus as it mounts; see `attachViewerScroll`.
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
  const focusRun = () => {
    if (runScroll.current === null) runFocusPending.current = true;
    else runScroll.current.focus({ preventScroll: true });
  };
  /** O: the run, read in the detail; for a question, shown in its place. */
  const openRunDetail = (opener: HTMLElement | null) => {
    if (selected === null) return;
    // On a narrow screen the detail takes the list's place to show it.
    setReading(true);
    if (ask !== null) {
      runOpenedFrom.current = opener;
      onOpenRunDetail(selected.runId);
    }
    focusRun();
  };
  const closeRun = () => {
    const opener = runOpenedFrom.current;
    runOpenedFrom.current = null;
    runFocusPending.current = false;
    const active = document.activeElement;
    if (active === document.body || runBox.current?.contains(active)) {
      // The question's header is hidden while the run shows; its button takes focus once shown.
      if (opener !== null && opener.closest("[hidden]") !== null) {
        refocusUnderLinked.current = opener;
        focusList();
      } else if (opener?.isConnected) opener.focus({ preventScroll: true });
      else focusList();
    }
    onCloseRunDetail();
  };
  /** Esc in a layer: the linked item, then the run over the question, then back to the list. */
  const closeLayerOf = (target: EventTarget | null) => {
    if (target instanceof Node && viewerBox.current?.contains(target)) closeLinked();
    else if (runLayer) closeRun();
    else backToList();
  };
  const layerScrollOf = (target: EventTarget | null) =>
    target === viewerScroll.current ? viewerScroll.current : runScroll.current;

  const closeLinked = () => {
    const opener = openedFrom.current;
    openedFrom.current = null;
    viewerFocusPending.current = false;
    // Only focus inside the closing view moves: anywhere else, it stays where the person put it.
    // Moved before the view unmounts, which would otherwise hand focus to the page header.
    const active = document.activeElement;
    if (active === document.body || viewerBox.current?.contains(active)) {
      // The run under the item is inert, and the chip that opened it hidden, until it closes;
      // either takes focus back after that render.
      if (
        opener !== null &&
        (runBox.current?.contains(opener) === true || opener.closest("[hidden]") !== null)
      ) {
        refocusUnderLinked.current = opener;
        focusList();
      } else if (opener?.isConnected) opener.focus({ preventScroll: true });
      else focusList();
    }
    onCloseLinked();
  };

  // While a linked item is open, moving on shows the next row's own.
  const follow = (row: WorkflowInboxRow | null) => {
    if (shownTab === null || row === null || row.key === current?.key) return;
    const primary = workflowInboxPrimaryLink(row);
    if (primary === null) return closeLinked();
    // The opener belonged to the row being left.
    openedFrom.current = null;
    onOpenReference(row.runId, primary, null);
  };

  // The detail is rebuilt for each row. Focus left in it would be recovered to the page header,
  // out of the list's keys: reading goes on in the next row's linked item or run where it has
  // one, and anything else returns to the list.
  const keepFocusInQueue = (next: WorkflowInboxRow | null) => {
    const active = document.activeElement;
    if (!detailSection.current?.contains(active)) return;
    if (
      viewerBox.current?.contains(active) &&
      next !== null &&
      workflowInboxPrimaryLink(next) !== null
    ) {
      viewerFocusPending.current = true;
    } else if (
      runBox.current?.contains(active) &&
      next !== null &&
      (next.ask === null || runOpen)
    ) {
      runFocusPending.current = true;
    }
    focusList();
  };

  const pick = (key: string | null) => {
    const row = queue.find((candidate) => candidate.key === key) ?? null;
    if (row?.key !== current?.key) keepFocusInQueue(row);
    follow(row);
    setPicked(row);
    setNamed(null);
    setArmed(null);
    picks.current += 1;
    if (key !== null) setReading(true);
    onPickRun?.(
      row === null ? null : row.run?.title || row.run?.workflow || row.ask?.view.title || row.runId,
    );
  };

  // Called after an answer lands: moves on only if the person picked nothing else meanwhile and is
  // still in Needs you. Not by the row's key: the subscription can drop the question before the
  // answer's reply arrives.
  const advance = useStableCallback((from: string, picksAtAnswer: number) => {
    if (allRuns || picks.current !== picksAtAnswer) return;
    const next = workflowInboxNext(queue, from, (key) => key !== from && stops(key));
    const row = queue.find((candidate) => candidate.key === next) ?? null;
    keepFocusInQueue(row);
    follow(row);
    setPicked(row);
    setNamed(null);
  });

  /** L: the subject, or else the first linked item, in place of the detail; again, closed. */
  const toggleLinked = () => {
    if (selected === null || links === null) return;
    if (shownReference !== null) return closeLinked();
    const target = links.inApp[0];
    if (target === undefined) return;
    setReading(true);
    // Opened while reading the run, it goes back to the run; else to the list.
    const focused = document.activeElement;
    openedFrom.current =
      focused instanceof HTMLElement &&
      (focused === runScroll.current || runBox.current?.contains(focused) === true)
        ? focused
        : null;
    onOpenReference(selected.runId, target, null);
    focusViewer();
  };
  const openLink = (reference: WorkflowRunSubject, opener: HTMLButtonElement) => {
    if (selected === null) return;
    if (showsReference(shownTab, reference)) return closeLinked();
    if (shownTab === null) openedFrom.current = opener;
    onOpenReference(selected.runId, reference, opener);
    focusViewer();
  };

  const submit = async (row: WorkflowInboxRow, choice: WorkflowQuestionChoice) => {
    const question = row.ask;
    if (!askOpen(question) || pending.has(question.key) || !canAnswer) return;
    const reason = reasonFor(question.key);
    if (choice.requireReason && reason === "") {
      setArmed({ key: question.key, choice: choice.value });
      reasonInput.current?.focus();
      return;
    }
    setArmed(null);
    const picksAtAnswer = picks.current;
    setErrors((current) => setIn(current, question.key, undefined));
    setPending((current) => setIn(current, question.key, choice.value));
    const result = await answer({
      environmentId,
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
    setAnswered((current) => setIn(current, question.key, { row: listed, choice: choice.value }));
    setReasons((current) => setIn(current, question.key, undefined));
    // Needs you is worked through, so it moves on; All runs stays on the run, which goes on.
    if (!allRuns) advance(question.key, picksAtAnswer);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen()) return;
    const area = focusAreaOf(event.target);
    if (event.metaKey || event.ctrlKey || event.altKey) {
      // The reason field's own way to send the choice it is armed with.
      if (
        event.key === "Enter" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.target === reasonInput.current &&
        selected !== null &&
        ask !== null &&
        armed?.key === ask.key
      ) {
        const choice = ask.view.choices.find((candidate) => candidate.value === armed.choice);
        if (choice !== undefined) {
          event.preventDefault();
          void submit(selected, choice);
        }
      }
      return;
    }
    // A dialog keeps its keys. Not "any dialog on the page": the pull request view keeps a
    // non-modal composer popup mounted, and modals hold focus, so the target says enough.
    if (
      event.target instanceof Element &&
      event.target.closest("[role=dialog],[role=alertdialog]") !== null
    ) {
      return;
    }
    const escape = event.key === "Escape";
    // J, K and L move from anywhere they mean nothing else, and the numbers arm from the areas
    // in KEY_AREAS. A number only arms a choice and Enter sends it, so a stray key never answers.
    // A focused button's own Enter must not answer too, so arming from one hands focus to the
    // list, where the Enter that follows confirms.
    const arm = (toList: boolean) => {
      if (!/^[1-9]$/.test(event.key) || !deciding) return false;
      const choice = ask.view.choices[Number(event.key) - 1];
      if (choice === undefined || pending.has(ask.key)) return false;
      event.preventDefault();
      setArmed({ key: ask.key, choice: choice.value });
      if (choice.requireReason && reasonFor(ask.key) === "") {
        reasonInput.current?.focus();
      } else if (toList) {
        focusList();
        // Narrow, the list is hidden while the detail shows: leaving the button is what counts.
        if (document.activeElement === event.target && event.target instanceof HTMLElement) {
          event.target.blur();
        }
      }
      return true;
    };
    const confirm = () => {
      if (selected === null || ask === null || armed?.key !== ask.key) return;
      const choice = ask.view.choices.find((candidate) => candidate.value === armed.choice);
      if (choice === undefined) return;
      event.preventDefault();
      void submit(selected, choice);
    };
    const navigate = () => {
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        pick(workflowInboxStep(queue, current?.key ?? null, event.key === "j" ? 1 : -1, stops));
        return true;
      }
      if (event.key === "l" && links !== null && links.inApp.length > 0) {
        event.preventDefault();
        toggleLinked();
        return true;
      }
      return false;
    };
    switch (area) {
      case "outside":
      case "viewer-widget":
        return;
      case "page":
        if (!arm(true)) navigate();
        return;
      // The run's and linked item's own controls keep their keys; letters they have no use for
      // move on.
      case "viewer-control":
        if (escape) {
          event.preventDefault();
          closeLayerOf(event.target);
        } else navigate();
        return;
      // A field or letter-taking picker of the list's own keeps its keys; Esc goes back to the list.
      case "field":
      case "widget":
        if (escape) {
          event.preventDefault();
          backToList();
        }
        return;
      case "control":
        if (escape) {
          event.preventDefault();
          backToList();
        } else if (!arm(true)) navigate();
        return;
      // Reading the run or linked item: arrows and Page keys scroll it; J and K still move on.
      case "viewer": {
        const scroll = layerScrollOf(event.target);
        if (scroll !== null && scrollReading(scroll, event)) {
          event.preventDefault();
        } else if (escape) {
          event.preventDefault();
          closeLayerOf(event.target);
        } else if (event.key === "Enter") confirm();
        else if (!arm(false)) navigate();
        return;
      }
      case "list":
        break;
    }
    const move = (step: 1 | -1) => {
      event.preventDefault();
      pick(workflowInboxStep(queue, current?.key ?? null, step, stops));
    };
    switch (event.key) {
      case "j":
      case "ArrowDown":
        return move(1);
      case "k":
      case "ArrowUp":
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
          closeLinked();
        } else if (runLayer) {
          event.preventDefault();
          closeRun();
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
      case "o":
        if (selected === null) return;
        event.preventDefault();
        if (runLayer) closeRun();
        else openRunDetail(null);
        return;
      case "Enter":
        return confirm();
    }
    arm(false);
  });
  const onFocusMoved = useEffectEvent(() => {
    const focused = document.activeElement;
    setFocusArea(focusAreaOf(focused));
    // The scroll region takes focus as it mounts, before its box's ref is set.
    setFocusLayer(
      focused === viewerScroll.current || viewerBox.current?.contains(focused)
        ? "viewer"
        : focused === runScroll.current || runBox.current?.contains(focused)
          ? "run"
          : null,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document keys and focus for the list's shortcuts and their hints
  useEffect(() => {
    // Focus that leaves for another element is told by that element's focusin.
    const later = (event: FocusEvent) => {
      if (event.relatedTarget === null) queueMicrotask(onFocusMoved);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusMoved);
    document.addEventListener("focusout", later);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusMoved);
      document.removeEventListener("focusout", later);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns DOM focus to what opened a layer once the layer has closed and that element is no longer inert or hidden
  useEffect(() => {
    const target = refocusUnderLinked.current;
    if (target === null || target.closest("[inert],[hidden]") !== null) return;
    refocusUnderLinked.current = null;
    if (target.isConnected) target.focus({ preventScroll: true });
  });
  // Before LegendList loads, a scroll can move the rendered rows without moving the DOM scroller.
  const listLoaded = useRef(false);
  const scrolledTo = useRef<string | null>(null);
  const listHidden = !wide && reading && (selected !== null || namedMissing || shownTab !== null);
  const scrollToPick = () => {
    const key = current?.key ?? null;
    // Hidden, the list has no size to scroll in: it scrolls once it shows again.
    if (!listLoaded.current || key === scrolledTo.current || list.current === null || listHidden) {
      return;
    }
    scrolledTo.current = key;
    if (currentIndex >= 0) {
      void list.current.scrollIndexIntoView({ index: currentIndex, animated: false });
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the DOM scroller only when the picked row changes
  useEffect(scrollToPick);
  const handleListLoad = () => {
    listLoaded.current = true;
    scrollToPick();
  };
  // The list is where the keys work, so it takes focus when it appears and nothing else has it.
  // Once per list: a ref is called again on rerenders, some while focus is in passage.
  const claimedListbox = useRef<HTMLDivElement | null>(null);
  const attachListbox = (element: HTMLDivElement | null) => {
    listbox.current = element;
    if (element === null || claimedListbox.current === element) return;
    claimedListbox.current = element;
    listLoaded.current = false;
    scrolledTo.current = null;
    const active = document.activeElement;
    const idle =
      active === document.body ||
      (active instanceof Element &&
        element.closest("main")?.contains(active) === true &&
        !takesLetters(active));
    if (idle) element.focus({ preventScroll: true });
  };

  const framedCardClass = `relative flex min-h-0 min-w-0 flex-1 flex-col ${WORKSPACE_LIST_CARD}`;

  if (live.error) {
    const empty = (
      <WorkflowsEmpty title={gt`Could not load workflow runs`} description={live.error} />
    );
    return framed ? <div className={framedCardClass}>{empty}</div> : empty;
  }
  // A broken file is said even where nothing has run, or its workflows would just seem missing.
  const problemAlert =
    snapshot?.definition?.problem == null ? null : (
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
  // Only the server's answer says there is no such run; a dropped connection says why.
  const lookupFailed = unlisted.error !== null && !isWorkflowRequestError(unlisted.failure);
  const runProblem = namedMissing
    ? lookupFailed
      ? unlisted.error
      : gt`This run is not here`
    : selectedRunId === null
      ? gt`This link does not say which run this is from.`
      : null;
  // Why the linked item cannot show, once that is known; null while it loads or when it shows.
  const viewerProblem =
    shownReference !== null
      ? null
      : runProblem !== null
        ? runProblem
        : referencesError !== null
          ? String(referencesError)
          : referencesLoaded
            ? gt`This run no longer lists it.`
            : null;
  const viewer =
    shownTab === null ? null : (
      <LinkedViewer
        environmentId={environmentId}
        tab={shownTab}
        run={runNode?.run ?? selected?.run ?? null}
        step={shownStep}
        reference={shownReference}
        problem={viewerProblem}
        runProblem={runProblem}
        boxRef={viewerBox}
        scrollRef={attachViewerScroll}
        backTo={runShown ? "run" : "question"}
        onBack={closeLinked}
      />
    );
  const leaveNamed = () => {
    setNamed(null);
    setReading(false);
  };
  const notHere = (
    <WorkflowsEmpty
      title={gt`This run is not here`}
      description={
        !lookupFailed ? (
          <T>
            This environment has no run with that link.{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={leaveNamed}
            >
              Back to the runs
            </button>
          </T>
        ) : (
          <>
            {unlisted.error}{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={leaveNamed}
            >
              <T>Back to the list</T>
            </button>
          </>
        )
      }
    />
  );
  if (snapshot !== undefined && snapshot.runs.length === 0 && snapshot.workflows.length === 0) {
    // A link to an item or a run still shows, saying why it cannot, rather than vanishing.
    if (viewer !== null) {
      return (
        <div className={framed ? framedCardClass : "relative flex min-h-0 min-w-0 flex-1 flex-col"}>
          {viewer}
        </div>
      );
    }
    if (namedMissing) {
      return framed ? <div className={framedCardClass}>{notHere}</div> : notHere;
    }
    return (
      <div className={framed ? framedCardClass : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        {problemAlert}
        <WorkflowsEmpty
          title={gt`No workflow runs yet`}
          description={
            <T>
              A workflow ties agents, code, schedules and questions to you into one run that
              survives restarts. Write one under{" "}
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
        />
      </div>
    );
  }

  const previewHidden = !wide && !listHidden;
  const showQueueClear = !allRuns && selected === null && viewer === null && !namedMissing;
  const hideListEmptyState = framed && !previewHidden && showQueueClear;
  const linkActions = (
    <LinkActions hasInApp={(links?.inApp.length ?? 0) > 0} external={links?.external ?? []} />
  );
  // With `decides`, the question is decided below the run, so the feed's way to it closes the run.
  const runFeed = (node: WorkflowRunNode, context: ReactNode, decides = false) => (
    <WorkflowRunFeed
      key={node.run.runId}
      environmentId={environmentId}
      node={node}
      parent={nodeById.get(node.run.parentRunId ?? "")?.run ?? null}
      shownTab={shownTab}
      embedded
      onSelect={(runId) => {
        if (runId !== null) onOpenRun(runId);
      }}
      onOpenThread={(thread) => onOpenThread(node.run.runId, thread)}
      onOpenReference={(reference, opener) => openLink(reference, opener)}
      {...(decides ? { onDecide: closeRun } : {})}
      context={context}
      referencesAfter={linkActions}
    />
  );
  const loadingRun = (
    <p className="p-4 text-xs text-muted-foreground" role="status">
      <T>Loading the run…</T>
    </p>
  );

  return (
    <div
      ref={root}
      className={
        framed
          ? framedCardClass
          : "flex min-h-0 min-w-0 flex-1 flex-col border-t border-border/60 bg-background"
      }
    >
      {problemAlert}
      <div className="flex min-h-0 min-w-0 flex-1">
        <section
          aria-label={allRuns ? gt`Workflow runs` : gt`Questions waiting on you`}
          // An attribute, not a class: focus returns to the list once it is no longer hidden.
          hidden={listHidden}
          className={cn(
            "flex min-h-0 w-full flex-col lg:w-[272px] lg:shrink-0 lg:border-r lg:border-border/60 xl:w-[300px] 2xl:w-[336px]",
            framed ? "bg-card" : "bg-background",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-2.5 py-2.5">
            <InputGroup className="min-w-36 flex-1">
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                ref={filterInput}
                size="sm"
                type="search"
                value={filter.text}
                placeholder={gt`Filter`}
                aria-label={allRuns ? gt`Filter runs` : gt`Filter questions`}
                onChange={(event) => setFilter({ ...filter, text: event.currentTarget.value })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === "ArrowDown") {
                    event.preventDefault();
                    focusList();
                  }
                }}
              />
              <InputGroupAddon align="inline-end">
                {filter.text === "" ? (
                  <Kbd>/</Kbd>
                ) : (
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Clear search`}
                    onClick={() => {
                      setFilter({ ...filter, text: "" });
                      filterInput.current?.focus();
                    }}
                  >
                    <XIcon />
                  </Button>
                )}
              </InputGroupAddon>
            </InputGroup>
            {allRuns ? (
              workflowNames.length > 1 ? (
                <Select
                  value={workflow}
                  onOpenChangeComplete={backToListOnceApplied}
                  onValueChange={(value) => {
                    filterApplied.current = true;
                    setWorkflow(value ?? EVERY_WORKFLOW);
                  }}
                >
                  <SelectTrigger
                    size="xs"
                    variant="ghost"
                    className="w-auto"
                    aria-label={gt({ context: "picker that filters runs by workflow" })`Workflow`}
                  >
                    <SelectValue>{section === null ? gt`All workflows` : section.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={EVERY_WORKFLOW}>
                      <T>All workflows</T>
                    </SelectItem>
                    {workflowNames.map((candidate) => (
                      <SelectItem key={candidate.name} value={candidate.name}>
                        <span className="flex items-center gap-2">
                          <WorkflowChip name={candidate.name} />
                          {candidate.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null
            ) : (
              <>
                <Select
                  value={filter.kind ?? EVERY_KIND}
                  onOpenChangeComplete={backToListOnceApplied}
                  onValueChange={(value) => {
                    filterApplied.current = true;
                    setFilter({
                      ...filter,
                      kind: value === null || value === EVERY_KIND ? null : value,
                    });
                  }}
                >
                  <SelectTrigger
                    size="xs"
                    variant="ghost"
                    className="w-auto"
                    aria-label={gt`Kind of question`}
                  >
                    <SelectValue>
                      {filter.kind === null ? gt`All kinds` : kindLabel(filter.kind)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={EVERY_KIND}>
                      <T>All kinds</T>
                    </SelectItem>
                    {[...kindCounts].map(([kind, count]) => (
                      <SelectItem key={kind} value={kind}>
                        <span className="flex w-full items-center gap-3">
                          <span className="min-w-0 flex-1 truncate">{kindLabel(kind)}</span>
                          <span className="text-muted-foreground tabular-nums">{count}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={filter.sort}
                  onOpenChangeComplete={backToListOnceApplied}
                  onValueChange={(value) => {
                    filterApplied.current = true;
                    setFilter({ ...filter, sort: value === "newest" ? "newest" : "oldest" });
                  }}
                >
                  <SelectTrigger
                    size="xs"
                    variant="ghost"
                    className="w-auto"
                    aria-label={gt`Order`}
                  >
                    <SelectValue>
                      {filter.sort === "oldest" ? gt`Oldest first` : gt`Newest first`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="oldest">
                      <T>Oldest first</T>
                    </SelectItem>
                    <SelectItem value="newest">
                      <T>Newest first</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </>
            )}
          </div>
          {/* A pane scrolled by the keys of what is in it: its own focus ring would only outline
              the whole pane, clipped at its edges. */}
          {snapshot === undefined ? (
            <div role="status" aria-label={gt`Loading workflow runs`} className="flex-1 py-1.5">
              {SKELETON_ROWS.map((index) => (
                <div key={index} className="mx-2 my-1 space-y-2 rounded-lg px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    <span className="size-3.5 shrink-0 rounded-full bg-muted" />
                    <span
                      className="h-3 rounded bg-muted"
                      style={{ width: `${45 + ((index * 17) % 40)}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between ps-5.5">
                    <span className="h-2.5 w-20 rounded bg-muted/80" />
                    <span className="h-2 w-14 rounded bg-muted/80" />
                  </div>
                </div>
              ))}
            </div>
          ) : queue.length === 0 ? (
            hideListEmptyState ? null : (
              <p className="flex-1 px-3 py-8 text-center text-xs text-muted-foreground">
                {allRuns
                  ? section?.neverRan
                    ? gt`Has not run yet.`
                    : gt`No run matches the filter.`
                  : open.length === 0
                    ? gt`Nothing waits on you.`
                    : gt`No question matches the filter.`}
              </p>
            )
          ) : (
            <div
              ref={attachListbox}
              // Where the page puts focus back when what had it goes away, such as a choice
              // button disabled while its answer is sent; else it lands in the page header.
              data-workspace-focus-default
              role="listbox"
              tabIndex={0}
              aria-label={allRuns ? gt`Runs` : gt`Questions`}
              aria-activedescendant={current === null ? undefined : rowId(current.key)}
              className="group/list flex min-h-0 flex-1 flex-col outline-none"
            >
              <InboxList
                listRef={list}
                rows={queue}
                pinnedIndex={currentIndex}
                onLoad={handleListLoad}
                renderRow={(row, index, nowMs) => {
                  const askKey = row.ask?.key ?? "";
                  return (
                    <InboxRowItem
                      row={row}
                      index={index}
                      count={queue.length}
                      nowMs={nowMs}
                      node={nodeById.get(row.runId) ?? null}
                      kindLabel={kindLabel(row.ask?.kind ?? "")}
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
                }}
              />
            </div>
          )}
        </section>
        <section
          ref={detailSection}
          aria-label={allRuns ? gt`The picked run` : gt`The picked question`}
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            framed ? "bg-card" : "bg-background",
            previewHidden ? "hidden" : "flex",
          )}
        >
          {snapshot === undefined ? (
            <div className="flex-1" />
          ) : viewer !== null && (namedMissing || selected === null) ? (
            // The linked item says why it cannot show, whatever the run or list shows.
            <div className="relative flex min-h-0 flex-1 flex-col">{viewer}</div>
          ) : namedMissing ? (
            notHere
          ) : selected === null ? (
            allRuns ? (
              <div className="flex-1" />
            ) : (
              <QueueClear
                answered={answered.size}
                hiddenWaiting={hiddenWaiting}
                onShowAll={() => setFilter({ text: "", kind: null, sort: filter.sort })}
              />
            )
          ) : ask === null ? (
            // A run that asks nothing: its run is the detail, under any linked item.
            <div className="relative flex min-h-0 flex-1 flex-col">
              <RunLayer boxRef={runBox} scrollRef={attachRunScroll} covered={shownTab !== null}>
                {runNode === undefined
                  ? loadingRun
                  : runFeed(
                      runNode,
                      wide ? null : (
                        <Button
                          size="compact"
                          variant="ghost"
                          className="-ms-2.5 mb-2"
                          onClick={() => setReading(false)}
                        >
                          <ArrowLeftIcon aria-hidden />
                          <T>Back to the list</T>
                        </Button>
                      ),
                    )}
              </RunLayer>
              {viewer}
            </div>
          ) : (
            <InboxPreview
              key={ask.key}
              row={selected}
              ask={ask}
              kindLabel={kindLabel(ask.kind)}
              answered={answered.get(ask.key)?.choice ?? null}
              closedElsewhere={!openKeys.has(ask.key) && !answered.has(ask.key)}
              pending={pending.get(ask.key) ?? null}
              error={errors.get(ask.key) ?? null}
              armed={armed?.key === ask.key ? armed.choice : null}
              canAnswer={canAnswer}
              environmentId={environmentId}
              reasonRef={reasonInput}
              steps={detail.data?.steps ?? []}
              links={links ?? { inApp: [], external: [] }}
              isShown={(reference) => showsReference(shownTab, reference)}
              onOpenLink={openLink}
              keysHere={KEY_AREAS.has(focusArea)}
              viewer={viewer}
              narrow={!wide}
              onBack={() => setReading(false)}
              onReason={(value) =>
                setReasons((current) => setIn(current, ask.key, value === "" ? undefined : value))
              }
              onArm={(choice) => setArmed(choice === null ? null : { key: ask.key, choice })}
              onSubmit={(choice) => void submit(selected, choice)}
              onOpenRun={(opener) => (runLayer ? closeRun() : openRunDetail(opener))}
              runOpen={runLayer}
              runDetail={
                !runLayer ? null : (
                  <RunLayer boxRef={runBox} scrollRef={attachRunScroll} covered={shownTab !== null}>
                    {runNode === undefined
                      ? loadingRun
                      : runFeed(
                          runNode,
                          <RunContext
                            ask={ask}
                            kindLabel={kindLabel(ask.kind)}
                            runTitle={runNode.run.title}
                            onBack={closeRun}
                          />,
                          true,
                        )}
                  </RunLayer>
                )
              }
            />
          )}
        </section>
      </div>
      {wide || !listHidden ? (
        <footer
          className={cn(
            "flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border/60 px-3.5 py-1.5 text-2xs text-muted-foreground/80",
            framed ? "bg-card" : "bg-background",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate tabular-nums">
              {allRuns
                ? `${gt`${plural({ count: queue.length }, { one: part`${{ count: queue.length }} run`, other: part`${{ count: queue.length }} runs` })}`} · ${gt`${{ count: waiting }} waiting on you`}`
                : gt`${{ count: shownWaiting }} waiting`}
              {answered.size === 0 ? null : ` · ${gt`${{ count: answered.size }} answered`}`}
            </span>
            {allRuns && skipped > 0 ? (
              <Button
                size="micro"
                variant="ghost-muted"
                onClick={() => setShowSkipped(!showSkipped)}
              >
                {showSkipped ? gt`Hide skipped` : gt`Show ${{ count: skipped }} skipped`}
              </Button>
            ) : null}
          </div>
          {wide ? (
            <ShortcutLegend
              area={focusArea}
              back={focusLayer === "viewer" && runShown ? "run" : runLayer ? "decision" : "list"}
              deciding={deciding}
              hasLinks={(links?.inApp.length ?? 0) > 0}
            />
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}

function ItemGlyph({ item }: { readonly item: WorkflowInboxRow["item"] }) {
  const Icon =
    item === "pr" ? PullRequestGlyph.pullRequest : item === "issue" ? CircleDotIcon : WorkflowIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

/**
 * The rows, of which only those in view are mounted. One clock for the list: as the minute turns,
 * only the rows in view say their ages again.
 */
function InboxList({
  listRef,
  rows,
  pinnedIndex,
  onLoad,
  renderRow,
}: {
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly rows: ReadonlyArray<WorkflowInboxRow>;
  /** Kept mounted while scrolled away, so `aria-activedescendant` always names a row. */
  readonly pinnedIndex: number;
  readonly onLoad: () => void;
  /** Rows in view render again whenever this changes, so it closes over all they read. */
  readonly renderRow: (row: WorkflowInboxRow, index: number, nowMs: number) => ReactNode;
}) {
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  return (
    <LegendList<WorkflowInboxRow>
      ref={listRef}
      data={rows}
      keyExtractor={(row) => row.key}
      renderItem={({ item, index }) => renderRow(item, index, nowMs)}
      extraData={{ renderRow, nowMs }}
      {...(pinnedIndex >= 0 ? { alwaysRender: { indices: [pinnedIndex] } } : {})}
      onLoad={onLoad}
      // The listbox around it is the Tab stop; Chromium would make this scroller one too. A click
      // on a row still focuses the scroller, so focus moves on to the listbox, where the keys work.
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        event.currentTarget.closest<HTMLElement>("[role=listbox]")?.focus({ preventScroll: true });
      }}
      // Measured, not fixed: the row is two compact lines, which the interface font size setting scales.
      estimatedItemSize={62}
      // Legend counts style padding (not class padding) in its size and row positions.
      style={{ paddingTop: 6, paddingBottom: 6 }}
      className="min-h-0 flex-1 overflow-x-hidden overscroll-y-contain"
    />
  );
}

/**
 * One row, the same in either scope: title and age on top, current state and step progress below.
 * A row with a question open says the question's kind, in the colour of waiting.
 */
function InboxRowItem({
  row,
  index,
  count,
  nowMs,
  node,
  kindLabel,
  asks,
  current,
  answered,
  pending,
  failed,
  onPick,
}: {
  readonly row: WorkflowInboxRow;
  readonly index: number;
  readonly count: number;
  readonly nowMs: number;
  readonly node: WorkflowRunNode | null;
  readonly kindLabel: string;
  /** A question is open on it, to decide here. */
  readonly asks: boolean;
  readonly current: boolean;
  readonly answered: string | null;
  readonly pending: string | null;
  readonly failed: boolean;
  readonly onPick: () => void;
}) {
  const title = row.run?.title ?? row.ask?.view.title ?? row.runId;
  const usesRunPhase = answered === null && pending === null && !asks && node !== null;
  return (
    <div
      id={rowId(row.key)}
      role="option"
      aria-selected={current}
      // Only the rows in view are in the page, so each says where it is in the whole list.
      aria-posinset={index + 1}
      aria-setsize={count}
      data-inbox-row={row.key}
      className={cn(
        "group mx-2 my-0.5 flex cursor-pointer flex-col gap-1.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
        current
          ? "bg-accent text-foreground group-focus-visible/list:ring-1 group-focus-visible/list:ring-inset group-focus-visible/list:ring-ring forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-accent/60",
        answered !== null && "text-muted-foreground",
      )}
      onClick={onPick}
    >
      {usesRunPhase ? (
        <RunRowBody item={row.item} title={title} node={node} nowMs={nowMs} />
      ) : (
        <InboxRowLayout
          icon={
            answered !== null ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
            ) : pending !== null ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <ItemGlyph item={row.item} />
            )
          }
          title={title}
          struck={answered !== null}
          age={row.ask?.question.askedAt ?? row.run?.updatedAt ?? null}
          nowMs={nowMs}
          statusText={answered ?? pending ?? kindLabel}
          statusClassName={
            failed
              ? "text-destructive-foreground"
              : asks && pending === null
                ? "text-warning-foreground"
                : "text-muted-foreground"
          }
          node={node}
        />
      )}
    </div>
  );
}

function RunRowBody({
  item,
  title,
  node,
  nowMs,
}: {
  readonly item: WorkflowInboxRow["item"];
  readonly title: string;
  readonly node: WorkflowRunNode;
  readonly nowMs: number;
}) {
  const phase = useWorkflowRunPhase(node, nowMs);
  return (
    <InboxRowLayout
      icon={<ItemGlyph item={item} />}
      title={title}
      struck={false}
      age={phase.since}
      nowMs={nowMs}
      statusText={phase.text}
      statusClassName={WORKFLOW_TONE_TEXT[phase.tone]}
      node={node}
    />
  );
}

function InboxRowLayout({
  icon,
  title,
  struck,
  age,
  nowMs,
  statusText,
  statusClassName,
  node,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly struck: boolean;
  readonly age: string | null;
  readonly nowMs: number;
  readonly statusText: string;
  readonly statusClassName: string;
  readonly node: WorkflowRunNode | null;
}) {
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-5 font-medium",
            struck && "line-through",
          )}
        >
          {title}
        </span>
        <RowAge value={age} nowMs={nowMs} />
      </div>
      <div className="flex min-w-0 items-center gap-2 ps-5.5">
        <span className={cn("min-w-0 flex-1 truncate text-2xs font-medium", statusClassName)}>
          {statusText}
        </span>
        {node === null ? null : <WorkflowRunTrack node={node} />}
      </div>
    </>
  );
}

function RowAge({ value, nowMs }: { readonly value: string | null; readonly nowMs: number }) {
  const m = useMessages();
  return (
    <span
      data-row-age
      className="shrink-0 text-right text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {value === null ? null : formatRelativeTimeLabel(value, nowMs, m)}
    </span>
  );
}

function InboxPreview({
  row,
  ask,
  kindLabel,
  answered,
  closedElsewhere,
  pending,
  error,
  armed,
  canAnswer,
  environmentId,
  reasonRef,
  steps,
  links,
  isShown,
  onOpenLink,
  keysHere,
  viewer,
  narrow,
  onBack,
  onReason,
  onArm,
  onSubmit,
  onOpenRun,
  runOpen,
  runDetail,
}: {
  readonly row: WorkflowInboxRow;
  readonly ask: WorkflowInboxAsk;
  readonly kindLabel: string;
  readonly answered: string | null;
  readonly closedElsewhere: boolean;
  readonly pending: string | null;
  readonly error: string | null;
  readonly armed: string | null;
  readonly canAnswer: boolean;
  readonly environmentId: EnvironmentId;
  readonly reasonRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly links: WorkflowInboxLinks;
  readonly isShown: (reference: WorkflowRunSubject) => boolean;
  readonly onOpenLink: (reference: WorkflowRunSubject, opener: HTMLButtonElement) => void;
  /** Focus is where the queue's keys work, so the decision hint can offer them. */
  readonly keysHere: boolean;
  /** The linked item's own view, shown over the question; the decision below stays. */
  readonly viewer: ReactNode;
  readonly narrow: boolean;
  readonly onBack: () => void;
  readonly onReason: (value: string) => void;
  readonly onArm: (choice: string | null) => void;
  readonly onSubmit: (choice: WorkflowQuestionChoice) => void;
  readonly onOpenRun: (opener: HTMLButtonElement) => void;
  readonly runOpen: boolean;
  /** The question's run, shown in place of the question, under any linked item. */
  readonly runDetail: ReactNode;
}) {
  const gt = useGT();
  const reason = useAtomValue(workflowReasonsAtom(environmentId)).get(ask.key) ?? "";
  const [reasonFocused, setReasonFocused] = useState(false);
  const { view } = ask;
  const { run } = row;
  const armedChoice = view.choices.find((choice) => choice.value === armed) ?? null;
  const needsReason = armedChoice?.requireReason === true && reason.trim() === "";
  const locked = answered !== null || closedElsewhere || pending !== null || !canAnswer;
  if (locked && reasonFocused) setReasonFocused(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The run's own header stands in for this one while the run shows; kept mounted so the
          button that opened the run takes focus back when it closes. */}
      <header hidden={runOpen} className="flex shrink-0 items-start gap-2 px-5 pt-4 pb-2.5">
        {narrow ? (
          <Button size="icon-sm" variant="ghost" aria-label={gt`Back to the list`} onClick={onBack}>
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm leading-5 font-semibold break-words">
            {run?.title ?? view.title}
          </h2>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning-foreground">
              {kindLabel}
            </span>
            <span>{run?.workflow}</span>
            <span>
              <T>
                asked{" "}
                <Var>
                  <RelativeLabel value={ask.question.askedAt} />
                </Var>
              </T>
            </span>
          </p>
          {links.inApp.length === 0 && links.external.length === 0 ? null : (
            <div
              role="group"
              aria-label={gt`Linked items`}
              className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5"
            >
              {links.inApp.map((reference, index) => (
                // The item on screen is not offered again; kept mounted, hidden, so the chip
                // that opened it takes focus back when it closes.
                <span
                  key={`${reference.kind}:${reference.key}`}
                  hidden={isShown(reference)}
                  className="flex items-center gap-1"
                >
                  <WorkflowReferenceChip
                    reference={reference}
                    open={isShown(reference)}
                    onOpen={(opener) => onOpenLink(reference, opener)}
                  />
                  {index === 0 ? <Kbd>L</Kbd> : null}
                </span>
              ))}
              {/* Kinds the app has no view for open on the web, and say so with their icon. */}
              {links.external.map((link) => (
                <a
                  key={link.url}
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                >
                  {link.label}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ))}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="compact"
            variant="ghost"
            aria-pressed={runOpen}
            onClick={(event) => onOpenRun(event.currentTarget)}
          >
            <PanelsTopLeftIcon aria-hidden />
            <T>Open run</T>
            <Kbd>O</Kbd>
          </Button>
        </div>
      </header>
      {/* The linked item covers the question rather than replacing it, so the question keeps
          its scroll and nothing around it moves when the item opens or closes. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ScrollArea
          className="min-h-0 flex-1"
          focusRing={false}
          inert={viewer !== null || runDetail !== null}
        >
          <div className="max-w-[72ch] px-5 py-4">
            <h3 className="text-sm font-medium">{view.title}</h3>
            {view.body ? (
              <ChatMarkdown text={view.body} cwd={undefined} className="mt-1.5 text-sm" />
            ) : null}
            <Evidence steps={steps} />
          </div>
        </ScrollArea>
        {runDetail}
        {viewer}
      </div>
      <div className="shrink-0 border-t border-border/60 bg-muted/35 px-5 py-3.5 dark:bg-card">
        {closedElsewhere ? (
          <p className="text-sm text-muted-foreground">
            <T>
              This question was closed somewhere else, so nothing here can answer it. Press J for
              the next one.
            </T>
          </p>
        ) : answered !== null ? (
          <p className="flex items-center gap-2 text-sm">
            <CheckIcon aria-hidden className="size-4 text-success" />
            <T>
              Answered <Var>{answered}</Var>. The run goes on without you.
            </T>
          </p>
        ) : (
          <>
            <div className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]">
              {view.choices.map((choice, index) => {
                const isArmed = choice.value === armed;
                const isPending = choice.value === pending;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    disabled={locked}
                    aria-pressed={isArmed}
                    onClick={() => onSubmit(choice)}
                    className={cn(
                      "flex cursor-pointer flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:cursor-default disabled:opacity-60",
                      isArmed
                        ? "border-primary bg-primary/[0.06] ring-1 ring-primary/40"
                        : "border-border/60 bg-background hover:border-border hover:bg-accent/40",
                    )}
                  >
                    <span className="flex w-full items-center gap-2 text-sm font-medium">
                      <Kbd variant="outline">{index + 1}</Kbd>
                      <span className="min-w-0 flex-1 truncate">{choice.value}</span>
                      {isPending ? <Spinner className="size-3.5" /> : null}
                    </span>
                    {choice.description === null ? null : (
                      <span className="line-clamp-2 text-xs text-muted-foreground">
                        {choice.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <Textarea
              ref={reasonRef}
              size="sm"
              rows={2}
              className="mt-2"
              value={reason}
              dir={textDirection(reason) ?? "auto"}
              disabled={locked}
              aria-label={gt`Reason for ${{ title: view.title }}`}
              placeholder={gt`Reason (r). Goes with whichever answer you pick.`}
              onFocus={() => setReasonFocused(true)}
              onBlur={() => setReasonFocused(false)}
              onChange={(event) => onReason(event.currentTarget.value)}
            />
            <div className="mt-2 flex min-h-5 items-center gap-2 text-xs" aria-live="polite">
              {pending !== null ? (
                <span className="text-muted-foreground">
                  <T>
                    Sending <Var>{pending}</Var>…
                  </T>
                </span>
              ) : error !== null ? (
                <span className="text-destructive-foreground">
                  <T>
                    Not answered: <Var>{error}</Var>. Nothing changed; try again.
                  </T>
                </span>
              ) : armedChoice !== null ? (
                <>
                  <span>
                    {needsReason ? (
                      <T>
                        <Var>{armedChoice.value}</Var> needs a reason. Write it, then press
                      </T>
                    ) : (
                      <T>
                        Answer <Var>{armedChoice.value}</Var>? Press
                      </T>
                    )}
                  </span>
                  <Kbd>
                    {needsReason || reasonFocused
                      ? isMacPlatform(navigator.platform)
                        ? "⌘ Enter"
                        : "Ctrl Enter"
                      : "Enter"}
                  </Kbd>
                  <Button size="xs" variant="ghost" onClick={() => onArm(null)}>
                    <T>Cancel</T>
                    <Kbd>Esc</Kbd>
                  </Button>
                </>
              ) : !canAnswer ? (
                <span className="text-muted-foreground">
                  <T>You can read this question but not answer it here.</T>
                </span>
              ) : (
                <span className="text-muted-foreground">
                  {keysHere ? (
                    <T>Pick with a number, then confirm with Enter, or click a choice.</T>
                  ) : (
                    <T>Click a choice, or press Esc and pick with a number.</T>
                  )}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * What a question adds above its run's own header: the way back to the decision, and the question
 * where it says more than the run's title does.
 */
function RunContext({
  ask,
  kindLabel,
  runTitle,
  onBack,
}: {
  readonly ask: WorkflowInboxAsk;
  readonly kindLabel: string;
  readonly runTitle: string;
  readonly onBack: () => void;
}) {
  const asks = ask.view.title.trim() === runTitle.trim() ? null : ask.view.title;
  return (
    <div className="mb-3 space-y-0.5">
      <div className="-ms-2.5 flex items-center gap-1">
        <Button size="compact" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          <T>Back to decision</T>
          <Kbd>Esc</Kbd>
        </Button>
      </div>
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <span className="font-medium text-warning-foreground">{kindLabel}</span>
        {asks === null ? null : <span className="min-w-0 truncate text-foreground/80">{asks}</span>}
        <span aria-hidden>·</span>
        <span>
          <T>
            asked{" "}
            <Var>
              <RelativeLabel value={ask.question.askedAt} />
            </Var>
          </T>
        </span>
      </p>
    </div>
  );
}

/** Beside the run's linked items: the key that opens them, and links the app has no view for. */
function LinkActions({
  hasInApp,
  external,
}: {
  readonly hasInApp: boolean;
  readonly external: WorkflowInboxLinks["external"];
}) {
  return (
    <>
      {hasInApp ? <Kbd>L</Kbd> : null}
      {external.map((link) => (
        <a
          key={link.url}
          href={link.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        >
          {link.label}
          <ExternalLinkIcon aria-hidden className="size-3" />
        </a>
      ))}
    </>
  );
}

/** The picked row's run, as its detail or in place of its question: the one run detail. */
function RunLayer({
  boxRef,
  scrollRef,
  covered,
  children,
}: {
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  /** A linked item is open over it, so its controls are out of reach. */
  readonly covered: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    // Its own stacking context: the timeline's marks must not show through a layer over it.
    <div
      ref={boxRef}
      inert={covered}
      className="absolute inset-0 isolate z-10 flex flex-col bg-background"
    >
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt`The run`}
        className="@container/feed min-h-0 flex-1 overflow-y-auto outline-none"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A linked item in the Issues, Pull requests or chat view's own panel, over the question it
 * belongs to, with the way back above it.
 */
function LinkedViewer({
  environmentId,
  tab,
  run,
  step,
  reference,
  problem,
  runProblem,
  boxRef,
  scrollRef,
  backTo,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly tab: WorkflowPaneTab;
  readonly run: WorkflowRun | null;
  readonly step: WorkflowStep | null;
  /** What lies under the item, which Back returns to. */
  readonly backTo: "run" | "question";
  /** Null until the run's references load, or when the run has no such item. */
  readonly reference: WorkflowRunSubject | null;
  /** Why the item cannot show, once known: no run named, the run not loading, or no such item. */
  readonly problem: string | null;
  /** The link names no run, or one that is not here: nothing it opens belongs to anything. */
  readonly runProblem: string | null;
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  /** The scrolling body, which takes focus so the item can be read and tabbed through. */
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const openReferencePage = useOpenReferencePage(environmentId);
  const openThreadPage = useOpenThreadPage();
  // A subject read from the run list says nothing of its state; the panel only shows one it has.
  const full: WorkflowRunReference | null =
    reference === null ? null : { state: null, steps: [], origin: "step", ...reference };
  const threadTab = "thread" in tab ? tab : null;
  const threadRef =
    threadTab !== null && runProblem === null
      ? scopeThreadRef(
          threadTab.env === undefined ? environmentId : EnvironmentId.make(threadTab.env),
          ThreadId.make(threadTab.thread),
        )
      : null;
  const threadOpen = useWorkflowThreadOpen(
    environmentId,
    threadRef?.environmentId ?? environmentId,
  );
  const openPage =
    threadRef !== null
      ? threadOpen.open === "unavailable"
        ? null
        : () => openThreadPage(threadRef, threadOpen.open === "linked" ? environmentId : undefined)
      : full === null
        ? null
        : openReferencePage(full);
  const isThread = threadTab !== null;
  const refLabel = full === null ? null : workflowReferenceLabel(full);
  const hasContext = (isThread && (run !== null || step !== null)) || (!isThread && full !== null);
  return (
    <div ref={boxRef} className="absolute inset-0 isolate z-20 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 bg-background px-3.5">
        <Button size="xs" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          {backTo === "run" ? <T>Back to run</T> : <T>Back to question</T>}
          <Kbd>Esc</Kbd>
        </Button>
        {hasContext ? (
          <span aria-hidden className="text-muted-foreground/45">
            ·
          </span>
        ) : null}
        {isThread ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {run === null ? null : <WorkflowChip name={run.workflow} />}
            {step === null ? null : (
              <>
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", STEP_DOT_TONE[step.status])}
                />
                <span className="truncate text-xs font-medium text-foreground">{step.name}</span>
              </>
            )}
            {run === null ? null : (
              <span className="hidden min-w-0 truncate text-xs text-muted-foreground lg:inline">
                {run.title}
              </span>
            )}
          </div>
        ) : full !== null && refLabel !== null ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <WorkflowReferenceMark reference={full} />
            <span className="shrink-0 text-xs font-medium text-muted-foreground">{refLabel}</span>
            {full.title !== "" && full.title !== refLabel ? (
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {full.title}
              </span>
            ) : null}
          </div>
        ) : (
          <span className="flex-1" />
        )}
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {openPage === null ? null : (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Open on its own page`}
              onClick={openPage}
            >
              <Maximize2Icon />
            </Button>
          )}
          {reference?.url == null ? null : (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Open on the web`}
              render={<a href={reference.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon />
            </Button>
          )}
        </div>
      </div>
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt`Linked item`}
        className={cn(
          "flex min-h-0 flex-1 flex-col outline-none",
          threadRef !== null ? "overflow-hidden" : "overflow-y-auto",
        )}
      >
        {threadTab !== null && threadRef !== null ? (
          <WorkflowThreadPane
            key={threadTab.thread}
            viaEnvironmentId={environmentId}
            threadRef={threadRef}
          />
        ) : full === null ? (
          <p className="p-4 text-xs text-muted-foreground" role="status">
            {problem ?? <T>Loading…</T>}
          </p>
        ) : (
          <WorkflowReferencePanel
            key={`${full.kind}:${full.key}`}
            environmentId={environmentId}
            reference={full}
          />
        )}
      </div>
    </div>
  );
}

/** What the run did before it asked, one line per step: enough to decide without opening it. */
function Evidence({ steps: all }: { readonly steps: ReadonlyArray<WorkflowStep> }) {
  const steps = all.filter((step) => step.kind !== "ask");
  if (steps.length === 0) return null;
  return (
    <section className="mt-4 border-t border-border/40 pt-3">
      <h4 className="text-xs font-medium text-muted-foreground">
        <T>What the run did</T>
      </h4>
      <ul className="mt-1.5 space-y-1 text-xs">
        {steps.map((step) => (
          <li key={step.name} className="flex min-w-0 gap-2">
            <span
              className={cn(
                "w-24 shrink-0 truncate font-medium",
                step.status === "failed" && "text-destructive-foreground",
              )}
            >
              {step.name}
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {(step.said ??
                workflowResultLines(step.result)
                  .map((line) =>
                    line.label === null ? line.value : `${line.label}: ${line.value}`,
                  )
                  .join(", ")) ||
                step.status}
            </span>
          </li>
        ))}
      </ul>
    </section>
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
      <CheckIcon aria-hidden className="size-6 text-success" />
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

function Hint({
  keys,
  children,
}: {
  readonly keys: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
      {children}
    </span>
  );
}

/** The keys that work where focus is now, and only those. */
function ShortcutLegend({
  area,
  back,
  deciding,
  hasLinks,
}: {
  readonly area: FocusArea;
  /** What Esc in a layer goes back to. */
  readonly back: "decision" | "run" | "list";
  /** The picked row has a question open, which the list's keys decide. */
  readonly deciding: boolean;
  readonly hasLinks: boolean;
}) {
  const gt = useGT();
  if (area === "outside") return null;
  const backHint =
    back === "decision" ? (
      <T>back to the decision</T>
    ) : back === "run" ? (
      <T>back to the run</T>
    ) : (
      <T>back to the list</T>
    );
  return (
    <div
      aria-label={gt`Keyboard shortcuts`}
      className="flex shrink-0 flex-wrap items-center gap-x-3.5 gap-y-1 text-2xs text-muted-foreground/75"
    >
      {area === "viewer" ? (
        <>
          <Hint keys={["↑", "↓"]}>
            <T>scroll</T>
          </Hint>
          <Hint keys={["Tab"]}>
            <T>its controls</T>
          </Hint>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          <Hint keys={["Esc"]}>{backHint}</Hint>
        </>
      ) : area === "viewer-control" || area === "viewer-widget" ? (
        <>
          {area === "viewer-control" ? (
            <Hint keys={["J", "K"]}>
              <T>move</T>
            </Hint>
          ) : null}
          <Hint keys={["Tab", "⇧ Tab"]}>
            <T>move between controls</T>
          </Hint>
          {area === "viewer-control" ? <Hint keys={["Esc"]}>{backHint}</Hint> : null}
        </>
      ) : area === "field" || area === "widget" ? (
        <Hint keys={["Esc"]}>
          <T>back to the list</T>
        </Hint>
      ) : area === "control" || area === "page" ? (
        <>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          {area === "control" ? (
            <>
              <Hint keys={["Enter"]}>
                <T>press</T>
              </Hint>
              <Hint keys={["Esc"]}>
                <T>back to the list</T>
              </Hint>
            </>
          ) : null}
        </>
      ) : (
        <>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          {deciding ? (
            <>
              <Hint keys={["1–9"]}>
                <T>pick a choice</T>
              </Hint>
              <Hint keys={["Enter"]}>
                <T>confirm</T>
              </Hint>
              <Hint keys={["Esc"]}>
                <T>cancel</T>
              </Hint>
            </>
          ) : null}
          {hasLinks ? (
            <Hint keys={["L"]}>
              <T>open linked item</T>
            </Hint>
          ) : null}
          {deciding ? (
            <Hint keys={["R"]}>
              <T>reason</T>
            </Hint>
          ) : null}
          <Hint keys={["O"]}>{deciding ? <T>open run</T> : <T>read the run</T>}</Hint>
          <Hint keys={["/"]}>
            <T>filter</T>
          </Hint>
        </>
      )}
    </div>
  );
}
