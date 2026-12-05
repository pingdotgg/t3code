// Read by evals/mobile-behavior through the Hermes inspector; product modules load lazily so import order is unchanged.

interface Fiber {
  readonly tag: number;
  readonly type: unknown;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly memoizedProps: Record<string, unknown> | null;
}
interface DevToolsHook {
  onCommitFiberRoot?: (
    id: unknown,
    root: { current: Fiber & { readonly actualDuration?: number } },
    ...rest: unknown[]
  ) => unknown;
  __t3BehaviorProbe?: true;
}
interface ListState {
  readonly scroll: number;
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly isAtEnd: boolean;
  readonly start: number;
  readonly end: number;
  readonly data: ReadonlyArray<{ readonly id?: string; readonly key?: string }>;
  readonly positionAtIndex: (index: number) => number;
}
interface Feed {
  readonly threadId: string;
  readonly environmentId: string;
  readonly list: { readonly current: { getState?: () => ListState } | null } | undefined;
  following: boolean | null;
}
interface Atom {
  readonly _atom: true;
}
interface ObservedRegistry {
  readonly getNodes: () => ReadonlyMap<unknown, unknown>;
}

// Every root React has committed; LogBox and other overlays commit their own.
const roots = new Set<{ current: Fiber }>();

// Set once the timeline exists; the commit hook is defined above it.
let timelineMark: ((name: string) => void) | null = null;
// Captured passively from RegistryContext.Provider or perfProbe.registerRegistry so startup never requires app modules.
let observedRegistry: ObservedRegistry | null = null;

function isAtomRegistry(value: unknown): value is ObservedRegistry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getNodes?: unknown }).getNodes === "function" &&
    typeof (value as { get?: unknown }).get === "function" &&
    typeof (value as { mount?: unknown }).mount === "function"
  );
}

function discoverRegistry(fiber: Fiber | null): ObservedRegistry | null {
  let node = fiber;
  while (node) {
    const value = node.memoizedProps?.value;
    if (isAtomRegistry(value)) return value;
    if (node.child) {
      const found = discoverRegistry(node.child);
      if (found) return found;
    }
    node = node.sibling;
  }
  return null;
}

function installCommitHook() {
  const hook = (globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: DevToolsHook })
    .__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook || typeof hook.onCommitFiberRoot !== "function") {
    setTimeout(installCommitHook, 50);
    return;
  }
  if (hook.__t3BehaviorProbe) return;
  hook.__t3BehaviorProbe = true;
  const original = hook.onCommitFiberRoot.bind(hook);
  hook.onCommitFiberRoot = (id, next, ...rest) => {
    roots.add(next);
    if (observedRegistry === null) observedRegistry = discoverRegistry(next.current);
    timelineMark?.("commit");
    // Development builds time each commit's render work on the root fiber.
    if (perf) perf.commits.push({ at: performance.now(), ms: next.current.actualDuration ?? 0 });
    return original(id, next, ...rest);
  };
}

/** What one measured interaction did, from `perfStart` to `perfStop`; read by mobile:metrics. */
interface PerfWindow {
  readonly startedAt: number;
  readonly inputs: Array<{ readonly kind: string; readonly at: number }>;
  readonly commits: Array<{ readonly at: number; readonly ms: number }>;
  readonly content: Array<{ readonly thread: string; readonly at: number; frameAt: number | null }>;
  readonly keys: number[];
}
let perf: PerfWindow | null = null;
const perfInput = (kind: string) => perf?.inputs.push({ kind, at: performance.now() });

/**
 * What happened since the process started: app marks, app state changes, and each change of
 * mounted environment/thread sync atoms. mobile:metrics' reopen cases read it without triggering
 * eager module loads on frame 1.
 */
const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const timeline: Array<{ readonly at: number; readonly mark: string }> = [];
const TIMELINE_LIMIT = 4_000;
const TIMELINE_TRIM = 500;
// Where a launch is judged, the timeline also says what Hermes's collections cost up to there.
const GC_MARKS = new Set(["splash-hidden", "home-rows-committed", "home-rows-loaded"]);
const pushMark = (name: string) => {
  if (timeline.length >= TIMELINE_LIMIT) {
    // Keep index 0 (`js-start`) pinned while bounding long sessions before warm-reopen cases.
    timeline.splice(1, TIMELINE_TRIM);
  }
  timeline.push({ at: performance.now(), mark: name });
};
const mark = (name: string) => {
  pushMark(name);
  if (!GC_MARKS.has(name)) return;
  const hermes = (
    globalThis as {
      HermesInternal?: {
        getInstrumentedStats?: () => Record<string, number>;
        ttiReached?: unknown;
      };
    }
  ).HermesInternal;
  const stats = hermes?.getInstrumentedStats?.();
  if (!stats) return;
  pushMark(
    `gc:${stats.js_numGCs}:${Math.round((stats.js_gcTime ?? 0) * 1000)}ms:heap${Math.round((stats.js_heapSize ?? 0) / 1048576)}mb:alloc${Math.round((stats.js_totalAllocatedBytes ?? 0) / 1048576)}mb:tti-${typeof hermes?.ttiReached}`,
  );
};
mark("js-start");
timelineMark = mark;

const lastSync = new Map<string, string>();
const lastSampledSync = new Map<string, string>();
const directSyncSeen = new Set<string>();
function markChange(key: string, value: string) {
  if (lastSync.get(key) === value) return;
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}
function recordSampledSync(key: string, value: string, isCompletion: boolean) {
  if (lastSampledSync.get(key) === value) return;
  lastSampledSync.set(key, value);
  // Skip duplicating a completion mark that a direct sync hook already recorded before this rAF.
  if (isCompletion && directSyncSeen.has(key) && lastSync.get(key) === value) return;
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}
function recordDirectSyncCompletion(key: string, value: string) {
  directSyncSeen.add(key);
  lastSync.set(key, value);
  mark(`${key}:${value}`);
}

function atomLabel(key: unknown): string {
  if (typeof key !== "object" || key === null) return "";
  const label = (key as { readonly label?: readonly [string, ...unknown[]] | string }).label;
  if (Array.isArray(label)) return String(label[0]);
  return typeof label === "string" ? label : "";
}

let cachedCatalogKey: unknown = null;
let cachedCatalogVal: unknown = null;
let cachedCatalogReady = false;
const enabledEnvIds = new Set<string>();
let cachedNodeMapSize = -1;
const cachedSyncNodes: Array<{
  readonly kind: "presentation" | "shell-state" | "shell-status" | "thread";
  readonly id: string;
  readonly node: { readonly _value?: unknown };
}> = [];
const seenShellStateEnvs = new Set<string>();

function updateCatalogCache(val: unknown) {
  if (val === cachedCatalogVal) return;
  cachedCatalogVal = val;
  cachedCatalogReady = false;
  enabledEnvIds.clear();
  const catalog = val as
    | {
        readonly isReady?: boolean;
        readonly entries?: ReadonlyMap<
          string,
          { readonly enabled?: boolean; readonly unsupportedReason?: unknown }
        >;
      }
    | null
    | undefined;
  if (!catalog?.isReady || !(catalog.entries instanceof Map)) return;
  cachedCatalogReady = true;
  for (const [envId, entry] of catalog.entries) {
    if (entry?.enabled && entry.unsupportedReason === undefined) enabledEnvIds.add(envId);
  }
}

function isEnabledEnvironment(environmentId: string): boolean {
  if (observedRegistry !== null) {
    const nodes = observedRegistry.getNodes();
    if (cachedCatalogKey !== null) {
      const cachedNode = nodes.get(cachedCatalogKey) as { readonly _value?: unknown } | undefined;
      if (cachedNode !== undefined) updateCatalogCache(cachedNode._value);
      else rebuildSyncNodeIndex(nodes);
    } else if (nodes.size !== cachedNodeMapSize) {
      rebuildSyncNodeIndex(nodes);
    }
  }
  return !cachedCatalogReady || enabledEnvIds.has(environmentId);
}

function rebuildSyncNodeIndex(nodes: ReadonlyMap<unknown, unknown>) {
  cachedSyncNodes.length = 0;
  cachedCatalogKey = null;
  for (const [key, rawNode] of nodes) {
    const label = atomLabel(key);
    if (!label || !rawNode || typeof rawNode !== "object") continue;
    const node = rawNode as { readonly _value?: unknown };
    if (label === "environment-catalog-value") {
      cachedCatalogKey = key;
      updateCatalogCache(node._value);
      continue;
    }
    if (label.startsWith("environment-presentation:")) {
      cachedSyncNodes.push({
        kind: "presentation",
        id: label.slice("environment-presentation:".length),
        node,
      });
      continue;
    }
    if (label.startsWith("environment-shell-state-value:")) {
      cachedSyncNodes.push({
        kind: "shell-state",
        id: label.slice("environment-shell-state-value:".length),
        node,
      });
      continue;
    }
    if (label.startsWith("environment-shell-status:")) {
      cachedSyncNodes.push({
        kind: "shell-status",
        id: label.slice("environment-shell-status:".length),
        node,
      });
      continue;
    }
    if (label.startsWith("environment-thread-state:")) {
      const rest = label.slice("environment-thread-state:".length);
      const sep = rest.indexOf("\u0000");
      const threadId = sep >= 0 ? rest.slice(sep + 1) : rest;
      if (threadId) cachedSyncNodes.push({ kind: "thread", id: threadId, node });
    }
  }
  cachedNodeMapSize = nodes.size;
}

/**
 * Observes already-mounted sync atoms directly from the registry's node map so sampling never
 * calls `require()` on app modules or mounts atoms the app has not yet touched.
 */
function sampleSync() {
  requestAnimationFrame(sampleSync);
  if (observedRegistry === null) return;
  const nodes = observedRegistry.getNodes();
  if (nodes.size !== cachedNodeMapSize) {
    rebuildSyncNodeIndex(nodes);
  } else if (cachedCatalogKey !== null) {
    const cachedNode = nodes.get(cachedCatalogKey) as { readonly _value?: unknown } | undefined;
    if (cachedNode !== undefined) updateCatalogCache(cachedNode._value);
    else rebuildSyncNodeIndex(nodes);
  }
  seenShellStateEnvs.clear();
  for (let i = 0; i < cachedSyncNodes.length; i++) {
    const entry = cachedSyncNodes[i]!;
    const val = entry.node._value;
    if (entry.kind === "presentation") {
      if (cachedCatalogReady && !enabledEnvIds.has(entry.id)) continue;
      const phase =
        (val as { readonly connection?: { readonly phase?: string } } | null | undefined)
          ?.connection?.phase ?? "none";
      recordSampledSync(`connection:${entry.id}`, phase, phase === "connected");
      continue;
    }
    if (entry.kind === "shell-state") {
      if (cachedCatalogReady && !enabledEnvIds.has(entry.id)) continue;
      const status = (val as { readonly status?: unknown } | null | undefined)?.status;
      if (typeof status === "string") {
        seenShellStateEnvs.add(entry.id);
        recordSampledSync(`shell:${entry.id}`, status, status === "live");
      }
      continue;
    }
    if (entry.kind === "shell-status") {
      if (cachedCatalogReady && !enabledEnvIds.has(entry.id)) continue;
      if (!seenShellStateEnvs.has(entry.id) && typeof val === "string") {
        recordSampledSync(`shell:${entry.id}`, val, val === "live");
      }
      continue;
    }
    const thread = (
      val as
        | {
            readonly value?: {
              readonly status?: string;
              readonly data?: {
                readonly value?: { readonly messages?: ReadonlyArray<unknown> };
              };
            };
          }
        | null
        | undefined
    )?.value;
    if (!thread) continue;
    const status = thread.status ?? "none";
    recordSampledSync(
      `thread:${entry.id}`,
      `${status}:${thread.data?.value?.messages?.length ?? 0}`,
      status === "live",
    );
  }
}

// Marks each stretch where the JS thread held a frame longer than 50 ms.
let lastJsFrame = 0;
function watchJsGaps(time: number) {
  if (lastJsFrame !== 0 && time - lastJsFrame > 50)
    mark(`js-gap:${Math.round(time - lastJsFrame)}`);
  lastJsFrame = time;
  requestAnimationFrame(watchJsGaps);
}
requestAnimationFrame(watchJsGaps);

function startTimeline() {
  const { AppState } = require("react-native") as typeof import("react-native");
  AppState.addEventListener("change", (state) => mark(`app:${state}`));
  requestAnimationFrame(sampleSync);
}
setTimeout(startTimeline, 0);

// The app's input points (see perf-probe-hooks.ts); they record only inside a window.
Object.assign(globalThis, {
  __t3PerfProbe: {
    touchStart: () => perfInput("touch-start"),
    touchEnd: () => perfInput("touch-end"),
    menuAction: () => perfInput("menu-action"),
    key: () => {
      const window = perf;
      if (!window) return;
      const at = performance.now();
      window.inputs.push({ kind: "key", at });
      requestAnimationFrame(() => window.keys.push(performance.now() - at));
    },
    mark,
    markChange,
    onEnvironmentConnected: (environmentId: string) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`connection:${environmentId}`, "connected");
    },
    onShellSynchronized: (environmentId: string) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`shell:${environmentId}`, "live");
    },
    onThreadSynchronized: (environmentId: string, threadId: string, messageCount: number) => {
      if (!isEnabledEnvironment(environmentId)) return;
      recordDirectSyncCompletion(`thread:${threadId}`, `live:${messageCount}`);
    },
    registerRegistry: (registry: ObservedRegistry) => {
      observedRegistry = registry;
    },
    contentShown: (thread: string) => {
      requestAnimationFrame(() => mark(`content:${thread}`));
      const window = perf;
      if (!window) return;
      const entry = { thread, at: performance.now(), frameAt: null as number | null };
      window.content.push(entry);
      requestAnimationFrame(() => {
        entry.frameAt = performance.now();
      });
    },
  },
});

/** Visits every mounted fiber; `enter` returns the context passed to the fiber's children. */
function walk<C>(fiber: Fiber | null, context: C, enter: (fiber: Fiber, context: C) => C) {
  let node = fiber;
  while (node) {
    const next = enter(node, context);
    if (node.child) walk(node.child, next, enter);
    node = node.sibling;
  }
}

const readAtom = <T>(atom: Atom): T => {
  const { appAtomRegistry } = require("../../state/atom-registry") as {
    appAtomRegistry: { get: (atom: Atom) => unknown };
  };
  return appAtomRegistry.get(atom) as T;
};

/** Mounted thread feeds, the composer text the native editor was given, and the status pill. */
function scanTree() {
  const feeds = new Map<string, Feed>();
  const editors: Array<{ value: string; expanded: boolean }> = [];
  let floatingStatus: string | null = null;
  let homeList: Array<{
    type: string;
    threadId?: string;
    status?: string;
    pinned?: boolean;
    count?: number;
    expanded?: boolean;
  }> | null = null;
  const enter = (fiber: Fiber, feed: Feed | null): Feed | null => {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== "object") return feed;
    if ("listRef" in props && typeof props.threadId === "string" && "detailRef" in props) {
      const existing = feeds.get(props.threadId);
      if (existing) return existing;
      const created: Feed = {
        threadId: props.threadId,
        environmentId: String(props.environmentId),
        list: props.listRef as Feed["list"],
        following: null,
      };
      feeds.set(props.threadId, created);
      return created;
    }
    if (feed && "maintainScrollAtEnd" in props && "maintainVisibleContentPosition" in props)
      feed.following = props.maintainScrollAtEnd !== false;
    if (typeof props.value === "string" && "chipsInert" in props)
      editors.push({ value: props.value, expanded: props.chipsInert === false });
    if ("status" in props && "showScrollToEnd" in props) {
      const status = props.status as { kind?: string } | null;
      floatingStatus = status?.kind ?? null;
    }
    if (homeList === null && Array.isArray(props.data) && "renderItem" in props) {
      const data = props.data as ReadonlyArray<{
        type?: string;
        item?: { thread?: { id?: string }; pinned?: boolean };
        count?: number;
        expanded?: boolean;
      }>;
      if (data.some((entry) => entry?.type?.startsWith("v2-"))) {
        const { resolveThreadListV2Status } = require("../threads/threadListV2") as {
          resolveThreadListV2Status: (thread: unknown) => string;
        };
        homeList = data.map((entry) => ({
          type: String(entry.type),
          ...(entry.item?.thread?.id
            ? {
                threadId: entry.item.thread.id,
                status: resolveThreadListV2Status(entry.item.thread),
                pinned: entry.item.pinned === true,
              }
            : {}),
          ...(typeof entry.count === "number" ? { count: entry.count } : {}),
          ...(typeof entry.expanded === "boolean" ? { expanded: entry.expanded } : {}),
        }));
      }
    }
    return feed;
  };
  for (const root of roots) walk(root.current, null, enter);
  return { feeds: [...feeds.values()], editors, floatingStatus, homeList };
}

function feedState(feed: Feed) {
  const state = feed.list?.current?.getState?.();
  if (!state) return { threadId: feed.threadId, ready: false as const };
  const start = Math.max(0, state.start);
  const end = Math.min(state.data.length - 1, state.end);
  const rows: Record<string, number> = {};
  for (let index = start; index <= end; index++) {
    const row = state.data[index];
    const key = row?.id ?? row?.key;
    if (key) rows[key] = Math.round(state.positionAtIndex(index) - state.scroll);
  }
  return {
    threadId: feed.threadId,
    ready: true as const,
    scroll: Math.round(state.scroll),
    viewport: Math.round(state.scrollLength),
    content: Math.round(state.contentLength),
    fromEnd: Math.round(state.contentLength - state.scroll - state.scrollLength),
    atEnd: state.isAtEnd,
    following: feed.following,
    count: state.data.length,
    /** Screen y of each visible row, keyed by row id. */
    rows,
  };
}

function route() {
  const { rootNavigationRef } =
    require("../../lib/rootNavigation") as typeof import("../../lib/rootNavigation");
  if (!rootNavigationRef.isReady()) return null;
  const current = rootNavigationRef.getCurrentRoute();
  const { workspaceHasColumns } = require("../layout/workspace/workspace-selection-store") as {
    workspaceHasColumns: () => boolean;
  };
  return {
    name: current?.name ?? null,
    params: (current?.params ?? {}) as Record<string, unknown>,
    columns: workspaceHasColumns(),
  };
}

function snapshot() {
  const scan = scanTree();
  const at = route();
  const threadId = typeof at?.params.threadId === "string" ? at.params.threadId : null;
  const environmentId =
    typeof at?.params.environmentId === "string" ? at.params.environmentId : null;
  const threadKey = threadId && environmentId ? `${environmentId}:${threadId}` : null;
  const { composerDraftsAtom } = require("../../state/use-composer-drafts") as {
    composerDraftsAtom: Atom;
  };
  const { threadComposerErrorsAtom } = require("../../state/thread-composer-error") as {
    threadComposerErrorsAtom: Atom;
  };
  const drafts = readAtom<Record<string, { text?: string }>>(composerDraftsAtom);
  const errors = readAtom<Record<string, { message: string }>>(threadComposerErrorsAtom);
  const { KeyboardController } = require("react-native-keyboard-controller") as {
    KeyboardController: { isVisible: () => boolean };
  };
  const feed = visibleFeed(scan.feeds);
  const { environmentThreadShells } = require("../../state/threads") as {
    environmentThreadShells: { threadShellsAtom: Atom };
  };
  const { resolveThreadListV2Status } = require("../threads/threadListV2") as {
    resolveThreadListV2Status: (thread: unknown) => string;
  };
  const shells = readAtom<ReadonlyArray<{ id: string; environmentId: string }>>(
    environmentThreadShells.threadShellsAtom,
  );
  return {
    /** Saved environments the app has threads from. */
    environments: [...new Set(shells.map((shell) => shell.environmentId))],
    /** The app's own status for every thread it knows, including rows folded into a shelf. */
    threads: Object.fromEntries(
      shells.map((shell) => [shell.id, resolveThreadListV2Status(shell)]),
    ),
    route: at,
    feed: feed ? feedState(feed) : null,
    composer: {
      key: threadKey,
      draft: threadKey ? (drafts[threadKey]?.text ?? "") : null,
      drafts: Object.fromEntries(
        Object.entries(drafts).map(([key, draft]) => [key, draft.text ?? ""]),
      ),
      editors: scan.editors,
      error: threadKey ? (errors[threadKey]?.message ?? null) : null,
      keyboard: KeyboardController.isVisible(),
    },
    floatingStatus: scan.floatingStatus,
    homeList: scan.homeList,
  };
}

const frames = { js: [] as number[], on: false };

function jsFrame(time: number) {
  if (!frames.on) return;
  frames.js.push(time);
  requestAnimationFrame(jsFrame);
}

function uiFramesStart() {
  "worklet";
  const ui = globalThis as { __t3UiFrames?: number[]; __t3UiFramesOn?: boolean };
  ui.__t3UiFrames = [];
  ui.__t3UiFramesOn = true;
  const tick = (time: number) => {
    if (!ui.__t3UiFramesOn) return;
    ui.__t3UiFrames!.push(time);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function uiFramesStop() {
  "worklet";
  const ui = globalThis as { __t3UiFrames?: number[]; __t3UiFramesOn?: boolean };
  ui.__t3UiFramesOn = false;
  return ui.__t3UiFrames ?? [];
}

let samples: Array<Record<string, unknown>> = [];
let sampled: Feed | null = null;

// The feed is found once per recording; a tree walk on every frame would itself cause jank.
function sampleFeed(time: number) {
  if (!sampled) return;
  const { following: _following, ...state } = feedState(sampled);
  samples.push({ at: time, ...state });
  requestAnimationFrame(sampleFeed);
}

function visibleFeed(feeds: ReadonlyArray<Feed>) {
  const threadId = route()?.params.threadId;
  return feeds.find((feed) => feed.threadId === threadId) ?? feeds.at(-1) ?? null;
}

installCommitHook();

Object.assign(globalThis, {
  __t3Behavior: {
    open(url: string) {
      const { Linking } = require("react-native") as typeof import("react-native");
      void Linking.openURL(url);
      return true;
    },
    /** Restarts the JS app; deferred so the inspector call can reply first. */
    reload() {
      const { DevSettings } = require("react-native") as typeof import("react-native");
      setTimeout(() => DevSettings.reload(), 100);
      return true;
    },
    state: () => JSON.stringify(snapshot()),
    /** The marks since the process started, on the clock of `nativeStart` (React Native's launch). */
    timeline() {
      const startup = (
        performance as {
          rnStartupTiming?: {
            startTime?: number | null;
            executeJavaScriptBundleEntryPointStart?: number | null;
          };
        }
      ).rnStartupTiming;
      return JSON.stringify({
        bootId,
        nativeStart: startup?.startTime ?? null,
        bundleStart: startup?.executeJavaScriptBundleEntryPointStart ?? null,
        now: performance.now(),
        sync: Object.fromEntries(lastSync),
        marks: timeline,
      });
    },
    /** Removes these saved environments (and their cached threads) through the app's own command. */
    async forgetEnvironments(ids: ReadonlyArray<string>) {
      const { runAtomCommand } = require("@t3tools/client-runtime/state/runtime") as {
        runAtomCommand: (
          registry: unknown,
          command: unknown,
          value: unknown,
          options: object,
        ) => Promise<unknown>;
      };
      const { appAtomRegistry } = require("../../state/atom-registry") as {
        appAtomRegistry: unknown;
      };
      const { environmentCatalog } = require("../../connection/catalog") as {
        environmentCatalog: { remove: unknown };
      };
      for (const id of ids)
        await runAtomCommand(appAtomRegistry, environmentCatalog.remove, id, {
          label: "behavior probe",
        });
      return true;
    },
    /** Records JS and UI frame times, and the visible feed on every JS frame. */
    recordStart(withFeed: boolean) {
      const { scheduleOnUI } =
        require("react-native-worklets") as typeof import("react-native-worklets");
      frames.js = [];
      frames.on = true;
      requestAnimationFrame(jsFrame);
      scheduleOnUI(uiFramesStart);
      samples = [];
      sampled = withFeed ? visibleFeed(scanTree().feeds) : null;
      if (sampled) requestAnimationFrame(sampleFeed);
      return true;
    },
    recordStop() {
      const { runOnUISync } =
        require("react-native-worklets") as typeof import("react-native-worklets");
      frames.on = false;
      sampled = null;
      return JSON.stringify({ js: frames.js, ui: runOnUISync(uiFramesStop), feed: samples });
    },
    /** Opens a perf window: inputs, commits, timeline content and frames until `perfStop`. */
    perfStart() {
      perf = { startedAt: performance.now(), inputs: [], commits: [], content: [], keys: [] };
      const counter = globalThis as { __t3RenderCounterStart?: () => boolean };
      counter.__t3RenderCounterStart?.();
      return this.recordStart(false);
    },
    /** Cheap progress of the open window, so the harness can wait for quiet without a tree walk. */
    perfPeek() {
      const window = perf;
      const last = Math.max(
        window?.inputs.at(-1)?.at ?? 0,
        window?.commits.at(-1)?.at ?? 0,
        window?.content.at(-1)?.frameAt ?? 0,
      );
      return JSON.stringify({
        now: performance.now(),
        last,
        inputs: window?.inputs.length ?? 0,
        content: window?.content.flatMap((entry) => (entry.frameAt === null ? [] : [entry.thread])),
      });
    },
    perfStop() {
      const window = perf;
      perf = null;
      const counter = globalThis as { __t3RenderCounterStop?: () => unknown };
      const { js, ui } = JSON.parse(this.recordStop()) as { js: number[]; ui: number[] };
      const hermes = (
        globalThis as { HermesInternal?: { getInstrumentedStats?: () => Record<string, number> } }
      ).HermesInternal?.getInstrumentedStats?.();
      return JSON.stringify({
        ...window,
        js,
        ui,
        renders: counter.__t3RenderCounterStop?.() ?? null,
        heapBytes: hermes?.js_heapSize ?? null,
      });
    },
    /** What the app holds: atom registry nodes by label, and mounted fibers by component. */
    retention() {
      const { appAtomRegistry } = require("../../state/atom-registry") as {
        appAtomRegistry: { getNodes: () => ReadonlyMap<unknown, unknown> };
      };
      const atoms = new Map<string, number>();
      for (const key of appAtomRegistry.getNodes().keys()) {
        const label =
          typeof key === "string"
            ? `key:${key.split(/[:/]/)[0]}`
            : ((key as { label?: readonly [string, ...unknown[]] | string }).label ?? "unlabeled");
        const name = Array.isArray(label) ? String(label[0]) : String(label);
        atoms.set(name, (atoms.get(name) ?? 0) + 1);
      }
      const fibers = new Map<string, number>();
      let fiberCount = 0;
      for (const root of roots)
        walk(root.current, null, (fiber) => {
          fiberCount += 1;
          const type = fiber.type as { displayName?: string; name?: string } | string | null;
          const name = typeof type === "string" ? type : (type?.displayName ?? type?.name ?? "");
          if (name) fibers.set(name, (fibers.get(name) ?? 0) + 1);
          return null;
        });
      const top = (map: Map<string, number>) =>
        Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, 25));
      return JSON.stringify({
        atomCount: appAtomRegistry.getNodes().size,
        fiberCount,
        atoms: top(atoms),
        fibers: top(fibers),
      });
    },
    /** The Hermes heap, after a full collection when this runtime exposes `gc`. */
    heap() {
      const internal = globalThis as {
        gc?: () => void;
        HermesInternal?: { getInstrumentedStats?: () => Record<string, number> };
      };
      internal.gc?.();
      return JSON.stringify({
        bytes: internal.HermesInternal?.getInstrumentedStats?.().js_heapSize ?? null,
        collected: typeof internal.gc === "function",
      });
    },
  },
});
