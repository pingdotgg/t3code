import { WorkflowReferenceKind } from "@t3tools/contracts";

/**
 * What is open beside a run, as sibling tabs of its own: agent transcripts and the things the run
 * touched, one tab each. It lives in the address, so a reload or a shared link opens the same tabs.
 */
export type WorkflowPaneTab =
  /** An agent's thread, and the linked environment it is in when not the run's own. */
  | { readonly thread: string; readonly env?: string }
  /** One of the run's references, by its kind and key. */
  | { readonly kind: string; readonly key: string };

export interface WorkflowPaneState {
  readonly pane?: ReadonlyArray<WorkflowPaneTab> | undefined;
  /** Which tab shows: the last one when it names none, the run's own when `WORKFLOW_RUN_TAB`. */
  readonly tab?: number | undefined;
}

/** The `tab` that shows the run itself, with the tabs it opened still beside it. */
export const WORKFLOW_RUN_TAB = -1;

// A link is typed into an address bar: what it holds is capped like the rest of the address.
const MOST_TABS = 12;
const LONGEST = 400;
// A web address subject is keyed by the whole address, which can run past a short id.
const LONGEST_URL = 8192;

const text = (value: unknown, longest = LONGEST): value is string =>
  typeof value === "string" && value !== "" && value.length <= longest;

function readTab(raw: unknown): WorkflowPaneTab | null {
  if (typeof raw !== "object" || raw === null) return null;
  const fields = raw as Readonly<Record<string, unknown>>;
  if (text(fields.thread)) {
    // Blank ids cannot be made into a ThreadId or EnvironmentId, and a blank env is not this one.
    if (!fields.thread.trim() || (text(fields.env) && !fields.env.trim())) return null;
    return text(fields.env)
      ? { thread: fields.thread, env: fields.env }
      : { thread: fields.thread };
  }
  if (!text(fields.kind)) return null;
  return text(fields.key, fields.kind === WorkflowReferenceKind.url ? LONGEST_URL : LONGEST)
    ? { kind: fields.kind, key: fields.key }
    : null;
}

const sameWorkflowPaneTab = (left: WorkflowPaneTab, right: WorkflowPaneTab) =>
  "thread" in left
    ? "thread" in right && left.thread === right.thread && left.env === right.env
    : "kind" in right && left.kind === right.kind && left.key === right.key;

/** The pane an address names, without what it cannot read or holds twice. */
export function readWorkflowPane(rawPane: unknown, rawTab: unknown): WorkflowPaneState {
  const entries: ReadonlyArray<unknown> = Array.isArray(rawPane) ? rawPane : [];
  const tabs: Array<WorkflowPaneTab> = [];
  for (const raw of entries) {
    const tab = readTab(raw);
    if (tab === null || tabs.some((open) => sameWorkflowPaneTab(open, tab))) continue;
    tabs.push(tab);
    if (tabs.length === MOST_TABS) break;
  }
  // The router keeps any address value validateSearch leaves out, so what cannot be read is cleared, not omitted.
  if (tabs.length === 0) return { pane: undefined, tab: undefined };
  const tab =
    typeof rawTab === "number"
      ? rawTab
      : typeof rawTab === "string" && rawTab.trim() !== ""
        ? Number(rawTab)
        : Number.NaN;
  if (tab === WORKFLOW_RUN_TAB) return { pane: tabs, tab };
  const selected = readTab(entries[tab]);
  const at = selected === null ? -1 : tabs.findIndex((open) => sameWorkflowPaneTab(open, selected));
  return {
    pane: tabs,
    tab: at >= 0 && at < tabs.length - 1 ? at : undefined,
  };
}

/** The index of the tab that shows, or -1 when the run does. */
function activeWorkflowPaneIndex(state: WorkflowPaneState): number {
  const count = state.pane?.length ?? 0;
  return state.tab !== undefined && state.tab < count ? state.tab : count - 1;
}

/** Shows the run, keeping the tabs it opened beside it. */
export const showWorkflowRunTab = (state: WorkflowPaneState): WorkflowPaneState =>
  stateOf(state.pane ?? [], WORKFLOW_RUN_TAB);

export function activeWorkflowPaneTab(state: WorkflowPaneState): WorkflowPaneTab | null {
  return state.pane?.[activeWorkflowPaneIndex(state)] ?? null;
}

const stateOf = (tabs: ReadonlyArray<WorkflowPaneTab>, active: number): WorkflowPaneState =>
  tabs.length === 0
    ? {}
    : active === tabs.length - 1
      ? { pane: tabs }
      : { pane: tabs, tab: Math.max(active, WORKFLOW_RUN_TAB) };

/** Shows `tab`, opening it after the others when it is not open yet. */
export function openWorkflowPaneTab(
  state: WorkflowPaneState,
  tab: WorkflowPaneTab,
): WorkflowPaneState {
  const tabs = state.pane ?? [];
  const at = tabs.findIndex((open) => sameWorkflowPaneTab(open, tab));
  if (at !== -1) return stateOf(tabs, at);
  const next = [...tabs, tab].slice(-MOST_TABS);
  return stateOf(next, next.length - 1);
}

/** Closes the tab at `index`. The one beside it shows if it was showing. */
export function closeWorkflowPaneTab(state: WorkflowPaneState, index: number): WorkflowPaneState {
  const tabs = state.pane ?? [];
  if (index < 0 || index >= tabs.length) return state;
  const active = activeWorkflowPaneIndex(state);
  const rest = tabs.filter((_, at) => at !== index);
  return stateOf(rest, active > index ? active - 1 : Math.min(active, rest.length - 1));
}

/** Asking for the tab that shows goes back to the run, as the pressed control that asked says. */
export function toggleWorkflowPaneTab(
  state: WorkflowPaneState,
  tab: WorkflowPaneTab,
): WorkflowPaneState {
  const active = activeWorkflowPaneTab(state);
  return active !== null && sameWorkflowPaneTab(active, tab)
    ? showWorkflowRunTab(state)
    : openWorkflowPaneTab(state, tab);
}
