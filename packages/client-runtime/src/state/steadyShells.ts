// oxlint-disable effecttsgo/global-timers -- The release timer runs in web and native clients, outside an Effect runtime.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { shellRuntime, threadRuntimeIsActive } from "./models.ts";
import { sameData } from "./sameData.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";
import { pendingSubagentRequestsByThread, sameQuietThread } from "./threadShell.ts";

/**
 * How long fresh rows wait for environments that are still catching up. Each environment gets
 * its server data at its own time, and a list that follows each one moves once per environment.
 * The wait starts with the first fresh rows and does not start again until they show.
 */
const STEADY_SHELL_RELEASE_WINDOW_MS = 3_000;
/**
 * The longest the rows of environments that missed an update wait for one more. A socket that
 * died in the background and whose replacement then fails once takes about this much longer
 * than the others. Rows that miss this update too show like any reconnect's.
 */
const STEADY_SHELL_TRAILING_WINDOW_MS = 5_000;
/**
 * How long rows must stay uncertain before they show as syncing. A resume whose socket answers
 * at once shows nothing.
 */
export const SYNCING_SHOW_DELAY_MS = 180;

export interface SteadyShellInput {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  /**
   * The snapshot's server sequence. It moves with new server data and with nothing else, and
   * it comes from the snapshot itself: a second atom could be one update behind the rows.
   */
  readonly serverSequence: number | null;
  readonly status: EnvironmentShellStatus;
  /** The shell state's generation: it grows with each server snapshot. */
  readonly generation: number;
  /**
   * The connection is opening or open, on any attempt, so fresh rows can come soon. Not while
   * a retry waits out its delay, the device is offline, or the host has not approved it.
   */
  readonly active: boolean;
  /** While a retry waits out its delay: when it connects again. Null otherwise. */
  readonly retryAt: number | null;
  /** How many times the user moved or removed a row of this environment. */
  readonly rowActions: number;
  /** The supervisor's `confirmedResumes`: it grows when the socket answers a resume probe. */
  readonly confirmedResumes: number;
}

/** Signals from outside the shells that decide when rows show. */
export interface SteadyShellSignals {
  /** Changes each time the app comes back from the background. */
  readonly foreground: number;
  /** Changes each time the user asks for the latest rows. */
  readonly requests: number;
  /** A list shows the rows. While none does, the rows show as they come. */
  readonly onScreen: boolean;
}

const NO_ENVIRONMENTS: ReadonlySet<EnvironmentId> = new Set();

const DEFAULT_SIGNALS: SteadyShellSignals = { foreground: 0, requests: 0, onScreen: true };

/**
 * - `following`: server changes show at once, except rows in `held`.
 * - `waiting`: server changes wait for the next update, which this environment can hold up.
 * - `parked`: it missed the last update. Its rows wait until it is live, then only the rows
 *   its catch-up changed (`held`), until the trailing update, which it can hold up.
 */
type SteadyShellMode = "following" | "waiting" | "parked";

type ThreadShell = OrchestrationV2ShellSnapshot["threads"][number];

/**
 * The rows that a late catch-up changed or added, kept where they were until the trailing
 * update. A row shows its server version sooner when that changes again.
 */
interface HeldRows {
  readonly threads: ReadonlyMap<ThreadId, HeldRow>;
  /** The live snapshot the shown rows were built from. */
  readonly source: OrchestrationV2ShellSnapshot;
}

interface HeldRow {
  /** Null for a new thread, which stays out of the list unless a request rolls up through it. */
  readonly shown: ThreadShell | null;
  readonly live: ThreadShell;
}

interface SteadyShell {
  readonly shown: OrchestrationV2ShellSnapshot | null;
  readonly shownSequence: number | null;
  readonly shownGeneration: number;
  readonly held: HeldRows | null;
  readonly mode: SteadyShellMode;
  /** A server snapshot came while the connection synchronizes, so the rows are current. */
  readonly caughtUp: boolean;
  /**
   * Read live when the app came back, and has not shown since that it still works: a socket
   * that died or stalled in the background reads live until it is replaced.
   */
  readonly unconfirmed: boolean;
  /** The `rowActions` count when the rows last showed while live. */
  readonly rowActions: number;
  /** The input's `confirmedResumes` at the last step. */
  readonly confirmedResumes: number;
}

export interface SteadyShellsState {
  readonly shells: ReadonlyMap<EnvironmentId, SteadyShell>;
  /** When waiting rows show at the latest; null while none wait. */
  readonly releaseAt: number | null;
  /** When the rows of environments that missed the last update show at the latest. */
  readonly trailingAt: number | null;
  readonly foreground: number;
  readonly requests: number;
}

export const EMPTY_STEADY_SHELLS_STATE: SteadyShellsState = {
  shells: new Map(),
  releaseAt: null,
  trailingAt: null,
  foreground: 0,
  requests: 0,
};

/** The environment can bring its rows by `deadline`: it connects, or its retry starts by then. */
function catchingUp(input: SteadyShellInput, deadline: number): boolean {
  return input.active || (input.retryAt !== null && input.retryAt <= deadline);
}

function sameShell(a: SteadyShell, b: SteadyShell): boolean {
  return (
    a.shown === b.shown &&
    a.shownSequence === b.shownSequence &&
    a.shownGeneration === b.shownGeneration &&
    a.held === b.held &&
    a.mode === b.mode &&
    a.caughtUp === b.caughtUp &&
    a.unconfirmed === b.unconfirmed &&
    a.rowActions === b.rowActions &&
    a.confirmedResumes === b.confirmedResumes
  );
}

interface ShellView {
  readonly shown: OrchestrationV2ShellSnapshot | null;
  readonly held: HeldRows | null;
}

/** The row asks the user for something, or its shown version did. Such a row never waits. */
function asksUser(shown: ThreadShell | undefined, live: ThreadShell): boolean {
  return (
    live.pendingRuntimeRequest !== null ||
    (shown !== undefined && shown.pendingRuntimeRequest !== null)
  );
}

/**
 * Holds the rows that `live` changed or added since `shown`. Rows that ask the user for
 * something, or did, show at once, and so do removals (an archive removes a row), changes a
 * list row does not show, and new parents that a subagent's request rolls up through.
 */
function holdChangedRows(
  shown: OrchestrationV2ShellSnapshot | null,
  live: OrchestrationV2ShellSnapshot | null,
): ShellView {
  if (shown === null || live === null) return { shown: live, held: null };
  const before = new Map(shown.threads.map((thread) => [thread.id, thread]));
  const threads = new Map<ThreadId, HeldRow>();
  for (const thread of live.threads) {
    const previous = before.get(thread.id);
    if (
      previous === thread ||
      asksUser(previous, thread) ||
      // A full snapshot replaces every object, changed or not.
      (previous !== undefined &&
        sameQuietThread(previous, thread, threadRuntimeIsActive(shellRuntime(thread))))
    ) {
      continue;
    }
    threads.set(thread.id, { shown: previous ?? null, live: thread });
  }
  return showHeldRows(threads, live);
}

/**
 * The result of `showUrgentRows` for each live snapshot. That result is its own fixed point, so
 * each step that another environment causes skips the scan.
 */
const urgentRowsShown = new WeakMap<
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellSnapshot | null
>();

/**
 * For an environment whose server changes all wait: `shown` with the rows of `live` that must
 * not wait (see `holdChangedRows`), or `shown` itself while there are none. `live` must be
 * complete, since a replay can pass through a request that later events answer.
 */
function showUrgentRows(
  shown: OrchestrationV2ShellSnapshot | null,
  live: OrchestrationV2ShellSnapshot | null,
): OrchestrationV2ShellSnapshot | null {
  if (shown === null || live === null || urgentRowsShown.get(live) === shown) return shown;
  const before = new Map(shown.threads.map((thread) => [thread.id, thread]));
  let kept = 0;
  let urgent = false;
  for (const thread of live.threads) {
    const previous = before.get(thread.id);
    if (previous !== undefined) kept += 1;
    urgent ||=
      previous !== thread &&
      asksUser(previous, thread) &&
      (previous === undefined || !sameData(previous, thread));
  }
  const next = urgent || kept < shown.threads.length ? holdChangedRows(shown, live).shown : shown;
  urgentRowsShown.set(live, next);
  return next;
}

/** `live` with the held rows in place of their server versions. */
function showHeldRows(
  held: ReadonlyMap<ThreadId, HeldRow>,
  live: OrchestrationV2ShellSnapshot | null,
): ShellView {
  if (live === null) return { shown: live, held: null };
  const threads = new Map<ThreadId, HeldRow>();
  const rows: Array<ThreadShell> = [];
  let rolledUp: ReadonlyMap<ThreadId, unknown> | undefined;
  for (const thread of live.threads) {
    const hold = held.get(thread.id);
    if (
      hold === undefined ||
      // A full snapshot, such as a socket's after a reload, replaces every object.
      (hold.live !== thread && !sameData(hold.live, thread)) ||
      // A held new parent would cut the walk from a subagent's request to its listed row.
      (hold.shown === null &&
        (rolledUp ??= pendingSubagentRequestsByThread(live.threads)).has(thread.id))
    ) {
      rows.push(thread);
      continue;
    }
    threads.set(thread.id, hold.live === thread ? hold : { shown: hold.shown, live: thread });
    if (hold.shown !== null) rows.push(hold.shown);
  }
  return threads.size === 0
    ? { shown: live, held: null }
    : { shown: { ...live, threads: rows }, held: { threads, source: live } };
}

/**
 * Decides which snapshot of each environment a list shows. After a resume or reconnect, rows
 * show in one update once no catching-up environment owes rows or the window ends, the rest in
 * a trailing update, and complete requests and removals at once. A socket read live at a resume
 * owes rows until it answers its probe or its replacement synchronizes. Returns `previous` if same.
 */
export function stepSteadyShells(
  previous: SteadyShellsState,
  inputs: ReadonlyArray<SteadyShellInput>,
  now: number,
  signals: SteadyShellSignals = DEFAULT_SIGNALS,
): SteadyShellsState {
  const resumed = signals.foreground !== previous.foreground;
  const requested = signals.requests !== previous.requests;
  const releaseBy = (resumed ? null : previous.releaseAt) ?? now + STEADY_SHELL_RELEASE_WINDOW_MS;
  const trailingBy = resumed ? null : previous.trailingAt;
  const shells = new Map<EnvironmentId, SteadyShell>();
  const put = (environmentId: EnvironmentId, next: SteadyShell) => {
    const current = previous.shells.get(environmentId);
    shells.set(environmentId, current !== undefined && sameShell(current, next) ? current : next);
  };
  const show = (
    input: SteadyShellInput,
    rest: Omit<
      SteadyShell,
      "shown" | "shownSequence" | "shownGeneration" | "held" | "confirmedResumes"
    >,
    view: ShellView = { shown: input.snapshot, held: null },
  ): SteadyShell => ({
    ...view,
    shownSequence: input.serverSequence,
    shownGeneration: input.generation,
    confirmedResumes: input.confirmedResumes,
    ...rest,
  });
  // Ready and held rows of each environment, for the update below.
  const ready = new Set<EnvironmentId>();
  const held = new Set<EnvironmentId>();
  let waitingRows = false;
  let owed = false;
  let trailingOwed = false;

  for (const input of inputs) {
    const current = previous.shells.get(input.environmentId);
    if (current === undefined) {
      const mode = input.status === "live" ? "following" : "waiting";
      owed ||= mode === "waiting" && catchingUp(input, releaseBy);
      put(
        input.environmentId,
        show(input, {
          mode,
          caughtUp: false,
          unconfirmed: false,
          rowActions: input.rowActions,
        }),
      );
      continue;
    }
    const newSnapshot = input.generation > current.shownGeneration;
    // Only the probe's answer confirms a socket. Server data does not: a socket the supervisor
    // gave up on can still deliver some while it closes. A replacement's shell synchronizes.
    const unconfirmed =
      input.status === "live" &&
      input.confirmedResumes === current.confirmedResumes &&
      (resumed ? input.active : current.unconfirmed);
    const live = input.status === "live" && !unconfirmed;
    const caughtUp = input.status === "synchronizing" && (current.caughtUp || newSnapshot);
    const isReady = live || caughtUp;
    // Replayed events are complete only when the environment is live or a server snapshot came.
    const complete = input.status !== "synchronizing" || caughtUp;
    // Without new server data the change is local (cached links, rows loaded on demand), and
    // an environment that shows nothing (its cache is not read yet) has nothing to hold back.
    const local =
      current.shown === null || (input.serverSequence === current.shownSequence && !newSnapshot);
    let mode: SteadyShellMode = resumed ? "waiting" : current.mode;
    if (mode === "following" && !isReady) mode = "waiting";
    // A parked environment finished catching up after the update.
    const late = mode === "parked" && live;
    if (late) mode = "following";
    // The hold stops changes the user did not cause. After the user moves or removes a row,
    // the environment's rows follow the live data until it is live.
    const userActed = input.rowActions !== current.rowActions;
    const rowActions = live ? input.rowActions : current.rowActions;

    let next: SteadyShell;
    if (userActed) {
      if (live) mode = "following";
      next = show(input, { mode, caughtUp, unconfirmed, rowActions });
    } else if (late && !local && signals.onScreen) {
      next = show(
        input,
        { mode, caughtUp, unconfirmed, rowActions },
        holdChangedRows(current.shown, input.snapshot),
      );
    } else if (local || (mode === "following" && live)) {
      const view =
        current.held === null || !signals.onScreen
          ? undefined
          : current.held.source === input.snapshot
            ? { shown: current.shown, held: current.held }
            : showHeldRows(current.held.threads, input.snapshot);
      next = show(input, { mode, caughtUp, unconfirmed, rowActions }, view);
      // Held rows show with the next update, such as the one after a resume.
      waitingRows ||= mode === "waiting" && next.held !== null;
    } else if (!signals.onScreen && complete) {
      mode = isReady ? "following" : "waiting";
      next = show(input, { mode, caughtUp, unconfirmed, rowActions });
    } else {
      // This includes a following environment finishing a sync it already showed: it holds the
      // replayed events until it is live, like any other replay.
      held.add(input.environmentId);
      waitingRows ||= mode === "waiting" && complete;
      next = {
        ...current,
        shown: complete ? showUrgentRows(current.shown, input.snapshot) : current.shown,
        mode,
        caughtUp,
        unconfirmed,
        confirmedResumes: input.confirmedResumes,
      };
    }
    if (isReady) ready.add(input.environmentId);
    owed ||= mode === "waiting" && !isReady && catchingUp(input, releaseBy);
    trailingOwed ||=
      mode === "parked" && !isReady && trailingBy !== null && catchingUp(input, trailingBy);
    put(input.environmentId, next);
  }

  // Nothing waits or is owed, as after a quiet resume or reconnect, so no update ends the wait.
  if (!waitingRows && !owed) {
    for (const environmentId of ready) {
      const shell = shells.get(environmentId);
      if (shell?.mode === "waiting") put(environmentId, { ...shell, mode: "following" });
    }
  }

  let releaseAt = waitingRows ? releaseBy : null;
  let trailingAt = trailingBy;
  // The trailing update, or a request, ends the wait for what missed the last update.
  const final = requested || (trailingBy !== null && (!trailingOwed || now >= trailingBy));
  if (final || (waitingRows && (!owed || now >= releaseBy))) {
    // The update: everything complete shows, rows a late catch-up held included. What is still
    // catching up is parked for the trailing update, or after that one waits like any reconnect.
    releaseAt = null;
    trailingAt = null;
    for (const input of inputs) {
      const shell = shells.get(input.environmentId);
      if (shell === undefined) continue;
      const rowActions = input.status === "live" ? input.rowActions : shell.rowActions;
      if (shell.mode === "following") {
        if (shell.held !== null && input.status === "live") {
          const { mode, caughtUp, unconfirmed } = shell;
          put(input.environmentId, show(input, { mode, caughtUp, unconfirmed, rowActions }));
        }
        continue;
      }
      const isReady = ready.has(input.environmentId);
      const mode: SteadyShellMode = isReady ? "following" : final ? "waiting" : "parked";
      // Set once: a later update does not move the trailing one.
      if (mode === "parked") trailingAt = trailingBy ?? now + STEADY_SHELL_TRAILING_WINDOW_MS;
      // A socket that has still not shown it works stays unconfirmed, so it parks until it does.
      const rest = {
        mode,
        caughtUp: shell.caughtUp,
        unconfirmed: shell.unconfirmed,
      };
      const complete = isReady || input.status !== "synchronizing";
      put(
        input.environmentId,
        (held.has(input.environmentId) || shell.held !== null) && complete
          ? show(input, { ...rest, rowActions })
          : { ...shell, ...rest },
      );
    }
  }

  const unchanged =
    releaseAt === previous.releaseAt &&
    trailingAt === previous.trailingAt &&
    signals.foreground === previous.foreground &&
    signals.requests === previous.requests &&
    shells.size === previous.shells.size &&
    [...shells].every(([environmentId, shell]) => previous.shells.get(environmentId) === shell);
  return unchanged
    ? previous
    : {
        shells,
        releaseAt,
        trailingAt,
        foreground: signals.foreground,
        requests: signals.requests,
      };
}

/**
 * The connection can bring fresh rows soon. An enabled environment starts out connecting,
 * before its supervisor reports. `alwaysOn` false: only a connected socket counts.
 */
function activeConnection(connection: SupervisorConnectionState, alwaysOn: boolean): boolean {
  if (connection === AVAILABLE_CONNECTION_STATE) return alwaysOn;
  if (connection.lastFailure?.reason === "approval-pending") return false;
  return connection.phase === "connected" || (connection.phase === "connecting" && alwaysOn);
}

/**
 * The connection is checking in: connected, or on its first attempt since it last worked, which
 * includes replacing a socket that missed its probe. Later retries are not, so a machine that is
 * down shows only the reconnect and error statuses in the header.
 */
function checkingIn(connection: SupervisorConnectionState): boolean {
  return (
    connection.phase === "connected" ||
    (connection.phase === "connecting" &&
      connection.attempt <= 1 &&
      connection.lastFailure?.reason !== "approval-pending")
  );
}

/**
 * The connection is checking in or retrying, so rows it has not refreshed can be out of date.
 * Offline, blocked and approval-pending hosts keep their own statuses.
 */
function refreshing(connection: SupervisorConnectionState): boolean {
  return (
    connection.phase === "connected" ||
    ((connection.phase === "connecting" || connection.phase === "backoff") &&
      connection.lastFailure?.reason !== "approval-pending")
  );
}

/** When a retry that waits out its delay connects again. Not for a host that must approve it. */
function retryingAt(connection: SupervisorConnectionState): number | null {
  return connection.phase === "backoff" && connection.lastFailure?.reason !== "approval-pending"
    ? connection.retryAt
    : null;
}

/**
 * Snapshots for lists that arrange threads across environments; see `stepSteadyShells`.
 * Point reads (a thread's own shell, route checks) keep the live snapshot, where a row
 * that the server just sent must not look missing.
 */
export function createSteadyShellAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly rowActionsAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  /** Counts returns of the app from the background. Without it, there are none. */
  readonly foregroundAtom?: Atom.Atom<number>;
  /** Whether a list shows the rows. Without it, one always does. */
  readonly onScreenAtom?: Atom.Atom<boolean>;
}) {
  // Config pushes arrive every few minutes; this value changes about once a day.
  const alwaysOnAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.serverConfigValueAtom(environmentId))?.environment.alwaysOn),
  );
  const now = () => {
    // oxlint-disable-next-line effecttsgo/global-date -- The release window is wall-clock time.
    return Date.now();
  };
  const latestRequestsAtom = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel("steady-shells-latest-requests"),
  );
  // Outlives the atom's rebuilds, and its unmount while no list is on screen.
  let state = EMPTY_STEADY_SHELLS_STATE;
  const stateAtom = Atom.make((get) => {
    const inputs: Array<SteadyShellInput> = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const snapshot = get(input.snapshotAtom(environmentId));
      const shell = get(input.shellStateAtom(environmentId));
      const connection = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const alwaysOn = get(alwaysOnAtom(environmentId)) !== false;
      inputs.push({
        environmentId,
        snapshot,
        serverSequence: snapshot?.snapshotSequence ?? null,
        status: shell.status,
        generation: shell.generation,
        // A machine that is often offline (`alwaysOn: false`) is not waited for until it connects.
        active: activeConnection(connection, alwaysOn),
        retryAt: alwaysOn ? retryingAt(connection) : null,
        rowActions: get(input.rowActionsAtom(environmentId)),
        confirmedResumes: connection.confirmedResumes ?? 0,
      });
    }
    state = stepSteadyShells(state, inputs, now(), {
      foreground: input.foregroundAtom === undefined ? 0 : get(input.foregroundAtom),
      requests: get(latestRequestsAtom),
      onScreen: input.onScreenAtom === undefined ? true : get(input.onScreenAtom),
    });
    const wakeAt = Math.min(state.releaseAt ?? Infinity, state.trailingAt ?? Infinity);
    if (wakeAt !== Infinity) {
      const timer = setTimeout(() => get.refreshSelf(), Math.max(0, wakeAt - now()));
      get.addFinalizer(() => clearTimeout(timer));
    }
    return state;
  }).pipe(Atom.withLabel("steady-shells"));

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): OrchestrationV2ShellSnapshot | null =>
        get(stateAtom).shells.get(environmentId)?.shown ?? null,
    ).pipe(Atom.withLabel(`steady-shell-snapshot:${environmentId}`)),
  );

  // Reads the live snapshots too, so it is current when a handler reads it once.
  const holdingEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const { shells } = get(stateAtom);
    const ids = new Set<EnvironmentId>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (shells.get(environmentId)?.shown !== get(input.snapshotAtom(environmentId))) {
        ids.add(environmentId);
      }
    }
    // Keeps the previous set while its members are the same, so views do not redraw.
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null &&
      previous.size === ids.size &&
      [...ids].every((id) => previous.has(id))
      ? previous
      : ids;
  }).pipe(Atom.withLabel("steady-shells-holding-environments"));
  const holdingAtom = Atom.make((get) => get(holdingEnvironmentIdsAtom).size > 0).pipe(
    Atom.withLabel("steady-shells-holding"),
  );
  const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      ),
    ),
  );
  const checkingInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => checkingIn(get(connectionAtom(environmentId)))),
  );

  /** Whether the environment shows rows that this connection has not refreshed yet. */
  const staleRows = (get: Atom.AtomContext, environmentId: EnvironmentId): boolean => {
    const shell = get(stateAtom).shells.get(environmentId);
    if (!shell?.shown?.threads.length) return false;
    const { status, error } = get(input.shellStateAtom(environmentId));
    // `cached` without an error: the rows came from the device cache or a dropped socket, and
    // this connection has not synchronized them yet, as on a cold start or a missed probe.
    return (
      (status === "cached" && Option.isNone(error)) ||
      shell.unconfirmed ||
      (status === "synchronizing" && !shell.caughtUp) ||
      shell.shown !== get(input.snapshotAtom(environmentId))
    );
  };

  /**
   * The enabled environments `matches` picks, each once it has matched for
   * `SYNCING_SHOW_DELAY_MS`, so a quick resume shows nothing.
   */
  const delayedEnvironmentIdsAtom = (
    label: string,
    matches: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean,
  ) => {
    // Kept outside the atom, like `state`: when each environment's current run of matches began.
    const since = new Map<EnvironmentId, number>();
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      const at = now();
      const matched = new Set<EnvironmentId>();
      const ids = new Set<EnvironmentId>();
      let wakeAt = Infinity;
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        if (!matches(get, environmentId)) continue;
        matched.add(environmentId);
        const start = since.get(environmentId) ?? at;
        since.set(environmentId, start);
        const showAt = start + SYNCING_SHOW_DELAY_MS;
        if (at >= showAt) ids.add(environmentId);
        else wakeAt = Math.min(wakeAt, showAt);
      }
      for (const environmentId of since.keys()) {
        if (!matched.has(environmentId)) since.delete(environmentId);
      }
      if (wakeAt !== Infinity) {
        const timer = setTimeout(() => get.refreshSelf(), wakeAt - at);
        get.addFinalizer(() => clearTimeout(timer));
      }
      if (ids.size === 0) return NO_ENVIRONMENTS;
      const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
      return previous !== null &&
        previous.size === ids.size &&
        [...ids].every((id) => previous.has(id))
        ? previous
        : ids;
    }).pipe(Atom.withLabel(label));
  };

  const staleRowEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-stale-row-environments",
    (get, environmentId) =>
      refreshing(get(connectionAtom(environmentId))) && staleRows(get, environmentId),
  );
  const syncingEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-syncing-environments",
    (get, environmentId) => {
      if (!get(checkingInAtom(environmentId)) || !staleRows(get, environmentId)) return false;
      // Keep a sleeping machine's cached rows dim without holding the whole list's sync status.
      return activeConnection(
        get(connectionAtom(environmentId)),
        get(alwaysOnAtom(environmentId)) !== false,
      );
    },
  );

  const unconfirmedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(stateAtom).shells.get(environmentId)?.unconfirmed === true &&
        get(checkingInAtom(environmentId)),
    ).pipe(Atom.withLabel(`steady-shells-unconfirmed:${environmentId}`)),
  );

  return {
    /** The snapshot a thread list shows for an environment. */
    snapshotAtom,
    /** True while a list shows rows older than the server data the client holds. */
    holdingAtom,
    /** The environments whose list rows are older than the server data the client holds. */
    holdingEnvironmentIdsAtom,
    /** Add one to show every environment's latest rows now, for an action that plans from them. */
    latestRequestsAtom,
    /**
     * Environments whose listed rows may be out of date while the host checks in or retries. A
     * shell error, offline, blocked or approval-pending host ends it. Empty until that lasts
     * `SYNCING_SHOW_DELAY_MS`, so a quick resume shows nothing. Rows read this.
     */
    staleRowEnvironmentIdsAtom,
    /**
     * The same, limited to hosts that are checking in rather than retrying, so a host that stays
     * down falls back to the reconnect statuses. The header reads this.
     */
    syncingEnvironmentIdsAtom,
    /**
     * The environment's socket read live when the app came back and has not answered since, so
     * a thread it shows can be out of date even though its state reads live.
     */
    unconfirmedAtom,
    confirmedSnapshotAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) =>
        get(connectionAtom(environmentId)).phase === "connected" &&
        !get(unconfirmedAtom(environmentId)) &&
        get(input.shellStateAtom(environmentId)).status === "live"
          ? get(input.snapshotAtom(environmentId))
          : null,
      ),
    ),
  };
}
