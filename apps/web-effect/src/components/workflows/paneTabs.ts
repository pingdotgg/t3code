import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import * as Schema from "effect/Schema";

// apps/web's workflowPane.logic: what is open beside a run, one tab per transcript or reference.
// It lives in the address, as apps/web's `pane` (a JSON array) and `tab` search params, so a link
// from either app opens the same tabs.

export const WorkflowPaneTabSchema = Schema.Union([
  /** An agent's thread, and the linked environment it is in when not the run's own. */
  Schema.Struct({ thread: Schema.String, env: Schema.optionalKey(Schema.String) }),
  /** One of the run's references, by its kind and key. */
  Schema.Struct({ kind: Schema.String, key: Schema.String }),
]);
export type WorkflowPaneTab = typeof WorkflowPaneTabSchema.Type;

export interface WorkflowPaneState {
  readonly pane?: ReadonlyArray<WorkflowPaneTab> | undefined;
  /** Which tab shows; the last one when it names none. */
  readonly tab?: number | undefined;
}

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
  if (tabs.length === 0) return {};
  const tab =
    typeof rawTab === "number"
      ? rawTab
      : typeof rawTab === "string" && rawTab.trim() !== ""
        ? Number(rawTab)
        : Number.NaN;
  // The tab a link selected stays selected, wherever the tabs dropped before it moved it.
  const selected = readTab(entries[tab]);
  const at = selected === null ? -1 : tabs.findIndex((open) => sameWorkflowPaneTab(open, selected));
  return at >= 0 && at < tabs.length - 1 ? { pane: tabs, tab: at } : { pane: tabs };
}

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

/** The pane the route's raw `pane` and `tab` search params name. */
export const workflowPaneFromSearch = (search: {
  readonly pane?: string | undefined;
  readonly tab?: string | undefined;
}): WorkflowPaneState =>
  search.pane === undefined ? {} : readWorkflowPane(parseJson(search.pane), search.tab);

/** The `pane` and `tab` search params for `state`, as apps/web's router writes them. */
export const workflowPaneSearch = (
  state: WorkflowPaneState,
): { readonly pane?: string; readonly tab?: string } =>
  state.pane === undefined || state.pane.length === 0
    ? {}
    : {
        pane: JSON.stringify(state.pane),
        ...(state.tab === undefined ? {} : { tab: String(state.tab) }),
      };

/** The index of the tab that shows, or -1 when nothing is open. */
function activeWorkflowPaneIndex(state: WorkflowPaneState): number {
  const count = state.pane?.length ?? 0;
  return state.tab !== undefined && state.tab < count ? state.tab : count - 1;
}

export function activeWorkflowPaneTab(state: WorkflowPaneState): WorkflowPaneTab | null {
  return state.pane?.[activeWorkflowPaneIndex(state)] ?? null;
}

const stateOf = (tabs: ReadonlyArray<WorkflowPaneTab>, active: number): WorkflowPaneState =>
  tabs.length === 0
    ? {}
    : active === tabs.length - 1
      ? { pane: tabs }
      : { pane: tabs, tab: active };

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

/** Asking for the tab that shows closes it, as the pressed control that asked says it will. */
export function toggleWorkflowPaneTab(
  state: WorkflowPaneState,
  tab: WorkflowPaneTab,
): WorkflowPaneState {
  const active = activeWorkflowPaneTab(state);
  return active !== null && sameWorkflowPaneTab(active, tab)
    ? closeWorkflowPaneTab(state, activeWorkflowPaneIndex(state))
    : openWorkflowPaneTab(state, tab);
}
