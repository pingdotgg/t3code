// oxlint-disable effecttsgo/global-timers -- The release timer runs in web and native clients, outside an Effect runtime.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { shellRuntime, threadRuntimeIsActive } from "./models.ts";
import { sameData } from "./sameData.ts";
import {
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  isEnvironmentShellPending,
} from "./environmentShells.ts";
import { pendingSubagentRequestsByThread, sameQuietThread } from "./threadShell.ts";

/**
 * How long fresh rows wait for environments that have not answered yet. Each environment gets
 * its server data at its own time, and a list that follows each one moves once per environment.
 * An environment that has not answered can be down, so this only groups those that answer
 * close together.
 */
const STEADY_SHELL_GROUP_WINDOW_MS = 500;
/** How long fresh rows wait for environments that answered, whose rows are about to land. */
const STEADY_SHELL_SYNC_WINDOW_MS = 3_000;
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
  /**
   * The session the server answered on, null until it does. The shell's `synchronizing` status
   * and the connection's `synchronizing` stage both start before the socket opens, so neither
   * tells.
   */
  readonly session: number | null;
  /** How many times the user moved or removed a row of this environment. */
  readonly rowActions: number;
  /** The supervisor's `confirmedResumes`: it grows when the socket answers a resume probe. */
  readonly confirmedResumes: number;
  /**
   * The session that last brought this shell up to date. A replaced socket confirms the rows with
   * it: its `synchronizing` status can come and go between two updates.
   */
  readonly synchronizedSession: object | null;
}

const now = () => {
  // oxlint-disable-next-line effecttsgo/global-date -- The release window and the app's return are wall-clock times.
  return Date.now();
};

/** When the app was last opened: null while it is closed, 0 while it is open since its launch. */
type AppOpenedAt = number | null;

/** How long a return of the app keeps a reconnect out of status labels. */
const RECONNECTING_SHOW_DELAY_MS = 800;

/**
 * True while the app is closed and for a moment after it is opened. A closed app rests its lost
 * connections, so opening it always finds them connecting, and that says nothing about them yet.
 */
export function createAppReturningAtom(appOpenedAtAtom: Atom.Atom<AppOpenedAt>) {
  return Atom.make((get) => {
    const openedAt = get(appOpenedAtAtom);
    if (openedAt === null) return true;
    const remaining = openedAt + RECONNECTING_SHOW_DELAY_MS - now();
    if (remaining <= 0) return false;
    const timer = setTimeout(() => get.refreshSelf(), remaining);
    get.addFinalizer(() => clearTimeout(timer));
    return true;
  }).pipe(Atom.withLabel("app-returning"));
}

/**
 * The connection phase to show in thread rows and drafts: a machine that connects again right
 * after the app is opened reads connected. Code that acts on the connection reads the real phase.
 */
export function createShownConnectionPhaseAtom(input: {
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  /** The phase rows show otherwise, where a machine that is likely switched off reads offline. */
  readonly rowConnectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly appReturningAtom: Atom.Atom<boolean>;
}) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const phase = get(input.connectionPhaseAtom(environmentId));
      const connecting = phase === "connecting" || phase === "reconnecting";
      return connecting && get(input.appReturningAtom)
        ? "connected"
        : get(input.rowConnectionPhaseAtom(environmentId));
    }).pipe(Atom.withLabel(`shown-connection-phase:${environmentId}`)),
  );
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
 * - `following`: server changes show at once.
 * - `waiting`: server changes wait for the next update, which this environment can hold up.
 * - `late`: it missed an update before it answered. The header leaves it out until it answers.
 * - `stalled`: it answered and still missed one, so updates wait for it as if it had not.
 */
type SteadyShellMode = "following" | "waiting" | "late" | "stalled";

type ThreadShell = OrchestrationV2ShellSnapshot["threads"][number];

interface SteadyShell {
  readonly shown: OrchestrationV2ShellSnapshot | null;
  readonly shownSequence: number | null;
  readonly shownGeneration: number;
  readonly mode: SteadyShellMode;
  /**
   * A server snapshot came for the session that synchronizes, or before it opened, and the app
   * has not come back since, so the rows are current.
   */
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
  /** The input's `synchronizedSession` at the last step. */
  readonly synchronizedSession: object | null;
  /** The input's `session` at the last step. */
  readonly session: number | null;
  /** That session answered since the app came back: it opened, or its probe did. */
  readonly answered: boolean;
}

export interface SteadyShellsState {
  readonly shells: ReadonlyMap<EnvironmentId, SteadyShell>;
  /** Fresh rows wait for the next update. */
  readonly rowsWait: boolean;
  /** When the wait for the next update began, for fresh rows or for an environment's header. */
  readonly waitingSince: number | null;
  /** When the next update comes at the latest; null while nothing waits. */
  readonly releaseAt: number | null;
  /**
   * An environment has current rows, and since the app came back there was a time the list
   * waited for no other. It stays true while single environments reconnect.
   */
  readonly settled: boolean;
  readonly foreground: number;
  readonly requests: number;
}

export const EMPTY_STEADY_SHELLS_STATE: SteadyShellsState = {
  shells: new Map(),
  rowsWait: false,
  waitingSince: null,
  releaseAt: null,
  settled: false,
  foreground: 0,
  requests: 0,
};

function sameShell(a: SteadyShell, b: SteadyShell): boolean {
  return (
    a.shown === b.shown &&
    a.shownSequence === b.shownSequence &&
    a.shownGeneration === b.shownGeneration &&
    a.mode === b.mode &&
    a.caughtUp === b.caughtUp &&
    a.unconfirmed === b.unconfirmed &&
    a.rowActions === b.rowActions &&
    a.confirmedResumes === b.confirmedResumes &&
    a.synchronizedSession === b.synchronizedSession &&
    a.session === b.session &&
    a.answered === b.answered
  );
}

/** The row asks the user for something, or its shown version did. Such a row never waits. */
function asksUser(shown: ThreadShell | undefined, live: ThreadShell): boolean {
  return (
    live.pendingRuntimeRequest !== null ||
    (shown !== undefined && shown.pendingRuntimeRequest !== null)
  );
}

/**
 * `live` without the rows it changed or added since `shown`. Rows that ask the user for
 * something, or did, stay, and so do removals (an archive removes a row), changes a list row
 * does not show, and new parents that a subagent's request rolls up through.
 */
function holdChangedRows(
  shown: OrchestrationV2ShellSnapshot,
  live: OrchestrationV2ShellSnapshot,
): OrchestrationV2ShellSnapshot {
  const before = new Map(shown.threads.map((thread) => [thread.id, thread]));
  let rolledUp: ReadonlyMap<ThreadId, unknown> | undefined;
  const threads: Array<ThreadShell> = [];
  let holds = false;
  for (const thread of live.threads) {
    const previous = before.get(thread.id);
    if (
      previous === thread ||
      asksUser(previous, thread) ||
      (previous === undefined
        ? // A held new parent would cut the walk from a subagent's request to its listed row.
          (rolledUp ??= pendingSubagentRequestsByThread(live.threads)).has(thread.id)
        : // A full snapshot replaces every object, changed or not.
          sameQuietThread(previous, thread, threadRuntimeIsActive(shellRuntime(thread))))
    ) {
      threads.push(thread);
      continue;
    }
    holds = true;
    if (previous !== undefined) threads.push(previous);
  }
  return holds ? { ...live, threads } : live;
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
  const next = urgent || kept < shown.threads.length ? holdChangedRows(shown, live) : shown;
  urgentRowsShown.set(live, next);
  return next;
}

/**
 * Decides which snapshot of each environment a list shows. After a resume or reconnect, rows
 * show in one update once no other environment can still bring its own, or its window ends.
 * Environments that miss an update share the next. Returns `previous` if nothing changed.
 */
export function stepSteadyShells(
  previous: SteadyShellsState,
  inputs: ReadonlyArray<SteadyShellInput>,
  now: number,
  signals: SteadyShellSignals = DEFAULT_SIGNALS,
): SteadyShellsState {
  const resumed = signals.foreground !== previous.foreground;
  const requested = signals.requests !== previous.requests;
  const shells = new Map<EnvironmentId, SteadyShell>();
  const put = (environmentId: EnvironmentId, next: SteadyShell) => {
    const current = previous.shells.get(environmentId);
    shells.set(environmentId, current !== undefined && sameShell(current, next) ? current : next);
  };
  const show = (
    input: SteadyShellInput,
    rest: Pick<SteadyShell, "mode" | "caughtUp" | "unconfirmed" | "answered" | "rowActions">,
  ): SteadyShell => ({
    shown: input.snapshot,
    shownSequence: input.serverSequence,
    shownGeneration: input.generation,
    confirmedResumes: input.confirmedResumes,
    synchronizedSession: input.synchronizedSession,
    session: input.session,
    ...rest,
  });
  // Environments with current rows, and those with rows the list does not show yet.
  const ready = new Set<EnvironmentId>();
  const held = new Set<EnvironmentId>();
  let rowsWait = false;
  // Environments that can still bring rows: any, one that answered and is not stalled, one the
  // header reports, and the first that is about to retry.
  let owed = false;
  let owedByAnswered = false;
  let awaited = false;
  let firstRetryAt = Infinity;

  for (const input of inputs) {
    const current = previous.shells.get(input.environmentId);
    // Only the probe's answer confirms a socket, or a new one that finished synchronizing. Server data does not: a socket the supervisor
    // gave up on can still deliver some while it closes. A replacement's shell synchronizes.
    const unconfirmed =
      current !== undefined &&
      input.status === "live" &&
      input.confirmedResumes === current.confirmedResumes &&
      (resumed
        ? input.active
        : current.unconfirmed && input.synchronizedSession === current.synchronizedSession);
    const live = input.status === "live" && !unconfirmed;
    const sameSocket =
      current !== undefined &&
      input.session === current.session &&
      input.confirmedResumes === current.confirmedResumes;
    const answered = input.session !== null && (!sameSocket || (!resumed && current.answered));
    const newSnapshot = current !== undefined && input.generation > current.shownGeneration;
    const caughtUp =
      input.status === "synchronizing" &&
      (newSnapshot ||
        (current?.caughtUp === true &&
          !resumed &&
          (current.session === null || current.session === input.session)));
    const isReady = live || caughtUp;
    let mode: SteadyShellMode = current?.mode ?? (live ? "following" : "waiting");
    if (mode === "following" && ((resumed && current !== undefined) || !isReady)) mode = "waiting";

    if (current === undefined) {
      put(
        input.environmentId,
        show(input, { mode, caughtUp, unconfirmed, answered, rowActions: input.rowActions }),
      );
    } else {
      // Replayed events are complete only when the environment is live or a server snapshot came.
      const complete = input.status !== "synchronizing" || caughtUp;
      // Without new server data the change is local (cached links, rows loaded on demand), and
      // an environment that shows nothing (its cache is not read yet) has nothing to hold back.
      const local =
        current.shown === null || (input.serverSequence === current.shownSequence && !newSnapshot);
      // The hold stops changes the user did not cause. After the user moves or removes a row,
      // the environment's rows follow the live data until it is live.
      const userActed = input.rowActions !== current.rowActions;
      const rowActions = live ? input.rowActions : current.rowActions;
      const offScreen = !signals.onScreen && complete;
      if ((userActed && live) || (offScreen && isReady)) mode = "following";
      if (userActed || local || offScreen || (mode === "following" && live)) {
        put(
          input.environmentId,
          show(input, { mode, caughtUp, unconfirmed, answered, rowActions }),
        );
      } else {
        // This includes a following environment finishing a sync it already showed: it holds the
        // replayed events until it is live, like any other replay.
        held.add(input.environmentId);
        rowsWait ||= mode !== "following" && complete;
        put(input.environmentId, {
          ...current,
          shown: complete ? showUrgentRows(current.shown, input.snapshot) : current.shown,
          mode,
          caughtUp,
          unconfirmed,
          session: input.session,
          answered,
          confirmedResumes: input.confirmedResumes,
          synchronizedSession: input.synchronizedSession,
        });
      }
    }

    if (isReady) {
      ready.add(input.environmentId);
      rowsWait ||= mode !== "following";
    } else if (input.active) {
      owed = true;
      owedByAnswered ||= mode !== "stalled" && answered;
      awaited ||= mode === "waiting" || (mode === "late" && answered);
    } else if (input.retryAt !== null) {
      firstRetryAt = Math.min(firstRetryAt, input.retryAt);
    }
  }

  let waitingSince: number | null = null;
  let releaseAt: number | null = null;
  if (rowsWait || (ready.size > 0 && awaited)) {
    // The first fresh rows start their own wait, so environments that answer with them join.
    waitingSince =
      resumed || (rowsWait && !previous.rowsWait) ? now : (previous.waitingSince ?? now);
    const groupUntil = waitingSince + STEADY_SHELL_GROUP_WINDOW_MS;
    releaseAt = owedByAnswered
      ? waitingSince + STEADY_SHELL_SYNC_WINDOW_MS
      : owed || firstRetryAt <= groupUntil
        ? groupUntil
        : waitingSince;
  }
  if (requested || (releaseAt !== null && now >= releaseAt)) {
    // The update: everything complete shows, and what is still catching up missed it.
    rowsWait = false;
    waitingSince = null;
    releaseAt = null;
    awaited = false;
    for (const input of inputs) {
      const shell = shells.get(input.environmentId);
      if (shell === undefined || shell.mode === "following") continue;
      const isReady = ready.has(input.environmentId);
      const mode: SteadyShellMode = isReady
        ? "following"
        : shell.answered || shell.mode === "stalled"
          ? "stalled"
          : "late";
      const complete = isReady || input.status !== "synchronizing";
      const { caughtUp, unconfirmed, answered, rowActions } = shell;
      put(
        input.environmentId,
        held.has(input.environmentId) && complete
          ? show(input, { mode, caughtUp, unconfirmed, answered, rowActions })
          : { ...shell, mode },
      );
    }
  }

  const settled = ready.size > 0 && (!awaited || (previous.settled && !resumed));
  const unchanged =
    rowsWait === previous.rowsWait &&
    waitingSince === previous.waitingSince &&
    releaseAt === previous.releaseAt &&
    settled === previous.settled &&
    signals.foreground === previous.foreground &&
    signals.requests === previous.requests &&
    shells.size === previous.shells.size &&
    [...shells].every(([environmentId, shell]) => previous.shells.get(environmentId) === shell);
  return unchanged
    ? previous
    : {
        shells,
        rowsWait,
        waitingSince,
        releaseAt,
        settled,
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
  /** Without it, the app is open since its launch. */
  readonly appOpenedAtAtom?: Atom.Atom<AppOpenedAt>;
  /** Whether a list shows the rows. Without it, one always does. */
  readonly onScreenAtom?: Atom.Atom<boolean>;
}) {
  // Config pushes arrive every few minutes; this value changes about once a day.
  const alwaysOnAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.serverConfigValueAtom(environmentId))?.environment.alwaysOn),
  );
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
        session: connection.phase === "connected" ? connection.generation : null,
        rowActions: get(input.rowActionsAtom(environmentId)),
        confirmedResumes: connection.confirmedResumes ?? 0,
        synchronizedSession: shell.commandHistory?.synchronizedSession ?? null,
      });
    }
    state = stepSteadyShells(state, inputs, now(), {
      foreground: input.foregroundAtom === undefined ? 0 : get(input.foregroundAtom),
      requests: get(latestRequestsAtom),
      onScreen: input.onScreenAtom === undefined ? true : get(input.onScreenAtom),
    });
    if (state.releaseAt !== null) {
      const timer = setTimeout(() => get.refreshSelf(), Math.max(0, state.releaseAt - now()));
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
   * `SYNCING_SHOW_DELAY_MS` in the open app, so a quick resume shows nothing.
   */
  const delayedEnvironmentIdsAtom = (
    label: string,
    matches: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean,
  ) => {
    // Kept outside the atom, like `state`: when each environment's current run of matches began.
    const since = new Map<EnvironmentId, number>();
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      const openedAt = input.appOpenedAtAtom === undefined ? 0 : get(input.appOpenedAtAtom);
      if (openedAt === null) return NO_ENVIRONMENTS;
      const at = now();
      const matched = new Set<EnvironmentId>();
      const ids = new Set<EnvironmentId>();
      let wakeAt = Infinity;
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        if (!matches(get, environmentId)) continue;
        matched.add(environmentId);
        const start = Math.max(since.get(environmentId) ?? at, openedAt);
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

  const settledAtom = Atom.make((get) => get(stateAtom).settled).pipe(
    Atom.withLabel("steady-shells-settled"),
  );
  const staleRowEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-stale-row-environments",
    (get, environmentId) =>
      refreshing(get(connectionAtom(environmentId))) && staleRows(get, environmentId),
  );
  const syncingEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-syncing-environments",
    (get, environmentId) => {
      if (get(settledAtom)) return false;
      if (!get(checkingInAtom(environmentId)) || !staleRows(get, environmentId)) return false;
      // Keep a sleeping machine's cached rows dim without holding the whole list's sync status.
      return activeConnection(
        get(connectionAtom(environmentId)),
        get(alwaysOnAtom(environmentId)) !== false,
      );
    },
  );

  // Quiet returns change `settled` but not this, so headers that read it do not redraw.
  const quietSyncAtom = Atom.make((get) => {
    if (!get(settledAtom)) return false;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (
        get(connectionAtom(environmentId)).phase === "connected" &&
        isEnvironmentShellPending(get(input.shellStateAtom(environmentId)))
      ) {
        return true;
      }
    }
    return false;
  }).pipe(Atom.withLabel("steady-shells-quiet-sync"));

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
     * down falls back to the reconnect statuses. The header reads this. Once a host's rows are
     * current and the list waits for no other, it stays empty until the app returns again or no
     * host is current.
     */
    syncingEnvironmentIdsAtom,
    /** A connected host still syncs while the above stays empty, so a header reports no sync. */
    quietSyncAtom,
    /**
     * The environment's socket read live when the app came back and has not answered since, so
     * a thread it shows can be out of date even though its state reads live.
     */
    unconfirmedAtom,
  };
}
