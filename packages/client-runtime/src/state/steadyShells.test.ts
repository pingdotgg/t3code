import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState, ShellSyncError } from "./shell.ts";
import {
  createSteadyShellAtoms,
  EMPTY_STEADY_SHELLS_STATE,
  stepSteadyShells,
  SYNCING_SHOW_DELAY_MS,
  type SteadyShellInput,
  type SteadyShellSignals,
  type SteadyShellsState,
} from "./steadyShells.ts";

const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");
const C = EnvironmentId.make("c");
const GROUP = 500;
const SYNC = 3_000;

const snapshot = (snapshotSequence: number): OrchestrationV2ShellSnapshot => ({
  ...v2ShellSnapshot,
  snapshotSequence,
});
type Thread = OrchestrationV2ShellSnapshot["threads"][number];
const thread = (id: string, title = id): Thread => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title,
});
const rows = (snapshotSequence: number, threads: ReadonlyArray<Thread>) => ({
  ...snapshot(snapshotSequence),
  threads,
});
const asking = (row: Thread): Thread => ({
  ...row,
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`request-${row.id}`),
    kind: "permission",
    createdAt: v2ThreadShell.updatedAt,
  },
});
/** A running subagent of `parent`. Its requests roll up through `parent` to the listed row. */
const subagent = (id: string, parent: string): Thread => ({
  ...thread(id),
  activityRunStatus: "running",
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
  },
});
type Phase = "connecting" | "synchronizing" | "disconnected" | "offline" | "live";
/**
 * `connecting`: the server has not answered yet, though the shell already synchronizes.
 * `synchronizing`: it answered and the shell catches up. `offline`: a retry waits, so nothing
 * comes soon.
 */
const shell = (
  environmentId: EnvironmentId,
  value: OrchestrationV2ShellSnapshot | null,
  phase: Phase,
  generation = 0,
  rowActions = 0,
  confirmedResumes = 0,
  session = 1,
): SteadyShellInput => ({
  environmentId,
  snapshot: value,
  serverSequence: value?.snapshotSequence ?? null,
  status:
    phase === "live"
      ? "live"
      : phase === "synchronizing" || phase === "connecting"
        ? "synchronizing"
        : "cached",
  generation,
  active: phase !== "disconnected" && phase !== "offline",
  retryAt: null,
  session: phase === "synchronizing" || phase === "live" ? session : null,
  rowActions,
  confirmedResumes,
});
const shown = (state: SteadyShellsState, environmentId: EnvironmentId) =>
  state.shells.get(environmentId)?.shown;
const signals = (foreground = 0, requests = 0, onScreen = true): SteadyShellSignals => ({
  foreground,
  requests,
  onScreen,
});

describe("stepSteadyShells", () => {
  it("shows cached rows at once and holds server rows until the environment is synchronized", () => {
    const cached = snapshot(7);
    const withLinks = { ...cached };
    const fromServer = snapshot(9);
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, cached, "connecting")], 0);
    expect(shown(state, A)).toBe(cached);

    // The cached links fill in without new server data.
    state = stepSteadyShells(state, [shell(A, withLinks, "connecting")], 10);
    expect(shown(state, A)).toBe(withLinks);

    state = stepSteadyShells(state, [shell(A, fromServer, "synchronizing")], 20);
    expect(shown(state, A)).toBe(withLinks);

    state = stepSteadyShells(state, [shell(A, fromServer, "live")], 30);
    expect(shown(state, A)).toBe(fromServer);
    expect(state.releaseAt).toBeNull();
  });

  it("shows a connection's server snapshot when it arrives, and the events after it when live", () => {
    const [cached, fromServer, withEvents] = [snapshot(7), snapshot(9), snapshot(10)];
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, cached, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, fromServer, "synchronizing", 1)], 10);
    expect(shown(state, A)).toBe(fromServer);
    state = stepSteadyShells(state, [shell(A, withEvents, "synchronizing", 1)], 20);
    expect(shown(state, A)).toBe(fromServer);
    // The rows stop being current when the app returns or another session starts.
    const syncing = (session: number) => [shell(A, withEvents, "synchronizing", 1, 0, 0, session)];
    expect(stepSteadyShells(state, syncing(1), 25).settled).toBe(true);
    expect(stepSteadyShells(state, syncing(1), 25, signals(1)).settled).toBe(false);
    expect(stepSteadyShells(state, syncing(2), 25).settled).toBe(false);
    state = stepSteadyShells(state, [shell(A, withEvents, "live", 1)], 30);
    expect(shown(state, A)).toBe(withEvents);

    // A snapshot that lands over HTTP while the socket still opens stays current once it does.
    state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, cached, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, fromServer, "connecting", 1)], 10);
    state = stepSteadyShells(state, [shell(A, fromServer, "synchronizing", 1)], 20);
    expect(state.settled).toBe(true);
  });

  it("shows the cache of an environment that was first seen before its cache was read", () => {
    const cached = snapshot(7);
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, null, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, cached, "connecting")], 10);
    expect(shown(state, A)).toBe(cached);
    state = stepSteadyShells(state, [shell(A, snapshot(9), "synchronizing")], 20);
    expect(shown(state, A)).toBe(cached);
  });

  it("groups environments that answer together, and never waits long for one that hangs", () => {
    const [cachedA, cachedB, cachedC] = [snapshot(1), snapshot(2), snapshot(3)];
    const [liveA, liveB, liveC] = [snapshot(4), snapshot(5), snapshot(6)];
    const [a, b] = [shell(A, liveA, "live"), shell(B, liveB, "live")];
    const c = shell(C, cachedC, "connecting");
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting"), c],
      0,
    );
    const waiting = [a, shell(B, cachedB, "connecting"), c];
    state = stepSteadyShells(state, waiting, 400);
    expect(stepSteadyShells(state, waiting, 400 + GROUP - 1)).toBe(state);
    // B answers within the group's wait, so the list also waits for its sync.
    state = stepSteadyShells(state, [a, shell(B, cachedB, "synchronizing"), c], 700);
    expect(state.releaseAt).toBe(400 + SYNC);
    // C still hangs once B is live, which is not worth more waiting.
    state = stepSteadyShells(state, [a, b, c], 1_000);
    expect([shown(state, A), shown(state, B), shown(state, C)]).toEqual([liveA, liveB, cachedC]);
    expect(state.settled).toBe(true);

    // The network switches, B stays offline and C answers first. A's new rows wait for C's sync, so the header
    // says so until they show.
    const [movedA, bOffline] = [shell(A, snapshot(7), "live", 1), shell(B, liveB, "offline")];
    const cSyncs = shell(C, cachedC, "synchronizing");
    let moved = stepSteadyShells(state, [shell(A, liveA, "connecting"), bOffline, c], 1_200);
    moved = stepSteadyShells(moved, [shell(A, liveA, "connecting"), bOffline, cSyncs], 1_500);
    moved = stepSteadyShells(moved, [movedA, bOffline, cSyncs], 1_800);
    expect([shown(moved, A), moved.settled]).toEqual([liveA, false]);
    moved = stepSteadyShells(moved, [movedA, bOffline, shell(C, liveC, "live", 1)], 4_000);
    expect([shown(moved, A), moved.settled]).toEqual([movedA.snapshot, true]);

    // B reconnects while C hangs on. Its rows wait for the group only, and the header stays quiet.
    const [replayedB, laterB] = [snapshot(7), snapshot(8)];
    state = stepSteadyShells(state, [a, shell(B, replayedB, "synchronizing"), c], 2_000);
    expect(state.settled).toBe(true);
    const again = [a, shell(B, laterB, "live"), c];
    state = stepSteadyShells(state, again, 2_100);
    expect(shown(state, B)).toBe(liveB);
    state = stepSteadyShells(state, again, 2_100 + GROUP);
    expect(shown(state, B)).toBe(laterB);

    // C answers at last, so other rows wait for its sync, once. Its second return is on a new
    // session.
    const c1 = (answers: number) =>
      shell(C, cachedC, "synchronizing", 0, 0, answers, Math.max(1, answers));
    const next = (sequence: number, answers: number) => [
      shell(A, liveA, "live", 0, 0, answers),
      shell(B, snapshot(sequence), "live", sequence, 0, answers),
      c1(answers),
    ];
    const bSyncs = shell(B, laterB, "synchronizing");
    // That wait also runs out while no rows wait for it.
    let unseen = stepSteadyShells(state, [a, shell(B, laterB, "live"), c1(0)], 5_000);
    unseen = stepSteadyShells(unseen, [a, shell(B, laterB, "live"), c1(0)], 5_000 + SYNC);
    unseen = stepSteadyShells(unseen, [a, bSyncs, c1(0)], 9_000);
    expect(stepSteadyShells(unseen, next(9, 0), 9_100).releaseAt).toBe(9_100 + GROUP);

    state = stepSteadyShells(state, [a, bSyncs, c1(0)], 5_000);
    state = stepSteadyShells(state, next(9, 0), 5_100);
    expect(state.releaseAt).toBe(5_100 + SYNC);
    state = stepSteadyShells(state, next(9, 0), 5_100 + SYNC);

    // The app returns twice. C answers each time while its sync still hangs, which is not worth
    // that wait again.
    for (const [answers, at] of [
      [1, 20_000],
      [2, 40_000],
    ] as const) {
      const returned = signals(answers);
      state = stepSteadyShells(state, next(8 + answers, answers - 1), at, returned);
      expect(state.settled).toBe(false);
      state = stepSteadyShells(state, next(9 + answers, answers), at + 50, returned);
      expect(state.releaseAt).toBe(at + 50 + GROUP);
      state = stepSteadyShells(state, next(9 + answers, answers), at + 50 + GROUP, returned);
      expect(shown(state, B)?.snapshotSequence).toBe(9 + answers);
      expect(state.settled).toBe(true);
    }
    // Nor after C redials and misses an update before it answers.
    const liveA2 = shell(A, liveA, "live", 0, 0, 2);
    const b2 = (sequence: number, phase: Phase) => shell(B, snapshot(sequence), phase, 11, 0, 2);
    const redials = shell(C, cachedC, "connecting", 0, 0, 2);
    state = stepSteadyShells(state, [liveA2, b2(11, "synchronizing"), redials], 44_000, signals(2));
    state = stepSteadyShells(state, [liveA2, b2(12, "live"), redials], 44_100, signals(2));
    state = stepSteadyShells(state, [liveA2, b2(12, "live"), redials], 44_100 + GROUP, signals(2));
    const redialed = shell(C, cachedC, "synchronizing", 0, 0, 2, 3);
    state = stepSteadyShells(
      state,
      [liveA2, b2(12, "synchronizing"), redialed],
      45_000,
      signals(2),
    );
    state = stepSteadyShells(state, [liveA2, b2(13, "live"), redialed], 45_100, signals(2));
    expect(state.releaseAt).toBe(45_100 + GROUP);

    // Nothing is current once A and B drop, so the header reports again.
    const dropped = [shell(A, liveA, "connecting"), shell(B, laterB, "connecting"), c1(2)];
    expect(stepSteadyShells(state, dropped, 50_000, signals(2)).settled).toBe(false);

    // C's rows land, so its next sync is worth the longer wait again.
    const [liveAB, syncsAgain] = [next(11, 2).slice(0, 2), c1(2)];
    state = stepSteadyShells(
      state,
      [...liveAB, shell(C, liveC, "live", 0, 0, 2, 2)],
      50_000,
      signals(2),
    );
    expect(shown(state, C)).toBe(liveC);
    state = stepSteadyShells(state, [...liveAB, syncsAgain], 60_000, signals(2));
    expect(state.releaseAt).toBe(60_000 + SYNC);
  });

  it("shows requests and removals while the rest waits, once a host's rows are complete", () => {
    const [x, y, z, seen] = [thread("x"), thread("y"), thread("z"), thread("seen")];
    // Opens rank search only; a list row does not show them.
    const opened: Thread = { ...seen, opens: { openedAt: 1, score: 1, picks: [] } };
    const [cachedB, cachedC] = [rows(2, [thread("b")]), rows(3, [thread("c")])];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [
        shell(A, rows(1, [x, y, seen]), "live"),
        shell(B, cachedB, "live"),
        shell(C, cachedC, "live"),
      ],
      0,
    );
    // The app returns. A answers with a request on x, y removed and a new chat, while B's
    // socket reads live and has not answered. C replays a request that later events can answer.
    // A subagent under x also asks through an idle subagent the server sends only now, which
    // shows so the request reaches x.
    const middle = subagent("middle", "x");
    const liveA = rows(4, [asking(x), z, opened, middle, asking(subagent("grandchild", "middle"))]);
    const a = shell(A, liveA, "live", 0, 0, 1);
    const c = shell(C, rows(5, [asking(thread("c"))]), "synchronizing", 0, 0, 0, 2);
    state = stepSteadyShells(state, [a, shell(B, cachedB, "live"), c], 1_000, signals(1));
    expect(shown(state, A)?.threads).toEqual([
      asking(x),
      opened,
      middle,
      asking(subagent("grandchild", "middle")),
    ]);
    expect(shown(state, C)).toBe(cachedC);
    // A answered in the same step as the return, but B and C have not brought theirs.
    expect(state.settled).toBe(false);
    state = stepSteadyShells(state, [a, shell(B, cachedB, "live"), c], 1_000 + SYNC, signals(1));
    expect(shown(state, A)).toBe(liveA);

    // B brings a request, a new chat, and a new chat whose subagent asks after the update, still
    // without an answer.
    const asks = [thread("parent"), asking(subagent("child", "parent"))];
    const liveB = rows(6, [asking(thread("b")), thread("new"), ...asks]);
    const b = shell(B, liveB, "live");
    state = stepSteadyShells(state, [a, b, c], 5_000, signals(1));
    expect(shown(state, B)?.threads).toEqual([asking(thread("b")), ...asks]);
    state = stepSteadyShells(state, [a, b, c], 5_000 + GROUP, signals(1));
    expect(shown(state, B)).toBe(liveB);
    expect(shown(state, C)).toBe(cachedC);
  });

  it("follows a synchronized environment, and holds its rows again while it reconnects", () => {
    const [first, second, missed, caughtUp] = [snapshot(1), snapshot(2), snapshot(5), snapshot(6)];
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, first, "live")], 0);
    state = stepSteadyShells(state, [shell(A, second, "live")], 10);
    expect(shown(state, A)).toBe(second);

    state = stepSteadyShells(state, [shell(A, second, "synchronizing")], 20);
    state = stepSteadyShells(state, [shell(A, missed, "synchronizing")], 30);
    expect(shown(state, A)).toBe(second);

    state = stepSteadyShells(state, [shell(A, caughtUp, "live")], 40);
    expect(shown(state, A)).toBe(caughtUp);
  });

  it("follows an environment's live rows once the user moves or removes a row there", () => {
    const [cachedA, cachedB, liveA, confirmedA] = [
      snapshot(1),
      snapshot(2),
      snapshot(3),
      snapshot(4),
    ];
    const [replayedB, archivedB, laterB] = [snapshot(5), snapshot(6), snapshot(7)];
    const settledA = { ...liveA };
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, cachedB, "connecting")], 10);
    expect(shown(state, A)).toBe(cachedA);

    // The user settles a thread of A: its rows show at once, and B's rows still wait.
    const heldB = shell(B, replayedB, "synchronizing");
    state = stepSteadyShells(state, [shell(A, settledA, "live", 0, 1), heldB], 20);
    expect(shown(state, A)).toBe(settledA);
    expect(shown(state, B)).toBe(cachedB);
    expect(state.rowsWait).toBe(false);
    state = stepSteadyShells(state, [shell(A, confirmedA, "live", 0, 1), heldB], 30);
    expect(shown(state, A)).toBe(confirmedA);
    // No rows wait any more, yet the header stops reporting B's sync after the same time.
    const later = stepSteadyShells(state, [shell(A, confirmedA, "live", 0, 1), heldB], 10 + SYNC);
    expect([state.settled, later.settled]).toEqual([false, true]);

    // B still synchronizes when the user archives a thread there. Its rows follow the
    // replayed events until it is live, then wait again on the next reconnect.
    const a = shell(A, confirmedA, "live", 0, 1);
    state = stepSteadyShells(state, [a, shell(B, replayedB, "synchronizing", 0, 1)], 40);
    expect(shown(state, B)).toBe(replayedB);
    state = stepSteadyShells(state, [a, shell(B, archivedB, "synchronizing", 0, 1)], 50);
    expect(shown(state, B)).toBe(archivedB);
    state = stepSteadyShells(state, [a, shell(B, archivedB, "live", 0, 1)], 60);
    state = stepSteadyShells(state, [a, shell(B, laterB, "synchronizing", 0, 1)], 70);
    expect(shown(state, B)).toBe(archivedB);
  });

  it("holds the update for a socket that reads live after a resume until it answers", () => {
    const [oldA, oldB, freshA, freshB] = [snapshot(1), snapshot(2), snapshot(3), snapshot(4)];
    const resumed = signals(1);
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, oldA, "live"), shell(B, oldB, "live")],
      0,
    );
    // A's socket can have died in the background but still reads live; B's closed and
    // reconnects.
    state = stepSteadyShells(
      state,
      [shell(A, oldA, "live"), shell(B, oldB, "connecting")],
      1_000,
      resumed,
    );
    const arrivedB = shell(B, freshB, "live", 1);
    state = stepSteadyShells(state, [shell(A, oldA, "live"), arrivedB], 1_800, resumed);
    expect(shown(state, B)).toBe(oldB);
    expect(state.releaseAt).toBe(1_800 + GROUP);
    const confirming = state;

    // A quiet socket that answers the supervisor's probe is current.
    const answeredA = shell(A, oldA, "live", 0, 0, 1);
    state = stepSteadyShells(state, [answeredA, arrivedB], 1_900, resumed);
    expect(shown(state, B)).toBe(freshB);

    // A fast replacement socket that lands directly in "live" clears unconfirmed without an intermediate sync step.
    const replacedA = shell(A, freshA, "live", 2, 0, 0, 2);
    state = stepSteadyShells(confirming, [replacedA, arrivedB], 1_900, resumed);
    expect(state.shells.get(A)?.unconfirmed).toBe(false);
    expect(shown(state, A)).toBe(freshA);
    expect(shown(state, B)).toBe(freshB);

    // The supervisor gives up on a dead one, whose replacement answers in time.
    state = stepSteadyShells(confirming, [shell(A, oldA, "connecting"), arrivedB], 2_000, resumed);
    expect(state.releaseAt).toBe(1_800 + GROUP);
    state = stepSteadyShells(state, [shell(A, oldA, "synchronizing"), arrivedB], 2_200, resumed);
    expect(state.releaseAt).toBe(1_800 + SYNC);
    state = stepSteadyShells(
      state,
      [shell(A, freshA, "synchronizing", 2), arrivedB],
      3_200,
      resumed,
    );
    expect(shown(state, A)).toBe(freshA);
    expect(shown(state, B)).toBe(freshB);

    // The app leaves while B's rows wait for A's sync, and returns much later. The wait starts
    // over, and A's old socket says nothing about its sync until it answers.
    const syncingA = shell(A, oldA, "synchronizing", 0, 0, 0, 2);
    state = stepSteadyShells(confirming, [syncingA, arrivedB], 2_000, resumed);
    expect(state.releaseAt).toBe(1_800 + SYNC);
    const again = signals(2);
    state = stepSteadyShells(state, [syncingA, arrivedB], 60_000, again);
    expect(shown(state, B)).toBe(oldB);
    expect(state.releaseAt).toBe(60_000 + GROUP);
    const provenA = shell(A, oldA, "synchronizing", 0, 0, 1, 2);
    state = stepSteadyShells(state, [provenA, arrivedB], 60_100, again);
    expect(state.releaseAt).toBe(60_000 + SYNC);
  });

  it("shows rows as they come while no list is on screen, then holds catch-ups again", () => {
    const [oldA, oldB, freshA] = [snapshot(1), snapshot(2), snapshot(3)];
    const [laterA, replayedB, freshB] = [snapshot(4), snapshot(5), snapshot(6)];
    const offScreen = signals(0, 0, false);
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, oldA, "connecting"), shell(B, oldB, "connecting")],
      0,
      offScreen,
    );
    state = stepSteadyShells(
      state,
      [shell(A, freshA, "live", 1), shell(B, oldB, "connecting")],
      100,
      offScreen,
    );
    expect(shown(state, A)).toBe(freshA);

    // Back on screen: A's live changes show at once, and B's replay waits until it is live.
    state = stepSteadyShells(
      state,
      [shell(A, laterA, "live", 1), shell(B, replayedB, "synchronizing")],
      200,
    );
    expect(shown(state, A)).toBe(laterA);
    expect(shown(state, B)).toBe(oldB);
    state = stepSteadyShells(state, [shell(A, laterA, "live", 1), shell(B, freshB, "live")], 300);
    expect(shown(state, B)).toBe(freshB);
  });

  it("groups sockets kept open in the background that answer late", () => {
    // iOS lab, 13 hosts: sockets stayed open in the background, and host data came this long
    // after the app returned. Hosts 1-3 answered on the old socket. The supervisor then gave up
    // on the rest: some shells synchronize at once, others read live until the replacement
    // answers. Each replacement catches up a second later. All hosts but the last have a new chat.
    const gates = [
      3_230, 3_740, 4_130, 4_350, 4_940, 5_130, 5_780, 7_010, 7_220, 7_570, 7_880, 8_830, 14_500,
    ];
    const hosts = gates.map((_, index) => EnvironmentId.make(`host-${index}`));
    const old = hosts.map((_, index) => thread(`old-${index}`));
    const before = hosts.map((_, index) => rows(index * 100, [old[index]!]));
    const after = hosts.map((_, index) =>
      rows(index * 100 + 1, index === 12 ? [old[index]!] : [old[index]!, thread(`new-${index}`)]),
    );
    const inputs = hosts.map((host, index) => shell(host, before[index]!, "live"));
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, inputs, 0);
    let moves = 0;
    let listed = hosts.flatMap((host) => shown(state, host)?.threads ?? []);
    const step = (time: number) => {
      state = stepSteadyShells(state, inputs, time, signals(1));
      const next = hosts.flatMap((host) => shown(state, host)?.threads ?? []);
      if (next.length !== listed.length || next.some((row, i) => row !== listed[i])) moves += 1;
      listed = next;
    };

    const events: Array<readonly [number, () => void]> = [[1_000, () => {}]];
    gates.forEach((gate, index) => {
      const host = hosts[index]!;
      if (index < 3) {
        const answered = shell(host, after[index]!, "live", 0, 0, 1);
        events.push([1_000 + gate, () => (inputs[index] = answered)]);
        return;
      }
      const synchronizing = shell(host, before[index]!, "synchronizing", 0, 0, 0, 2);
      const connecting = shell(host, before[index]!, "connecting");
      if (index % 2 === 0) events.push([5_240, () => (inputs[index] = connecting)]);
      events.push(
        [1_000 + gate, () => (inputs[index] = synchronizing)],
        [2_000 + gate, () => (inputs[index] = shell(host, after[index]!, "live", 1))],
      );
    });
    for (const [time, change] of events.toSorted(([a], [b]) => a - b)) {
      for (;;) {
        const wakeAt = state.releaseAt ?? Infinity;
        if (wakeAt > time) break;
        const before = state;
        step(wakeAt);
        expect(state).not.toBe(before);
      }
      change();
      step(time);
    }

    // Hosts 1, 2-3, 4-7 and 8-12. A host that answered keeps the next ones in its update.
    expect(moves).toBe(4);
    expect(hosts.map((host) => shown(state, host)?.threads.length)).toEqual(
      hosts.map((_, index) => (index < 12 ? 2 : 1)),
    );
  });
});

describe("createSteadyShellAtoms", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const entry = (environmentId: EnvironmentId) => ({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  });
  const connected = AsyncResult.success<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const retry = (phase: "connecting" | "backoff", retryAt = 60_000): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
    attempt: 3,
    lastFailure: new ConnectionTransientError({ reason: "transport", detail: "closed" }),
    retryAt: phase === "backoff" ? retryAt : null,
  });
  /** A catches up while B retries. */
  const setup = (connectionB: SupervisorConnectionState, alwaysOnB = true) => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [A, entry(A)],
        [B, entry(B)],
      ]),
    });
    const cached = new Map([
      [A, snapshot(1)],
      [B, snapshot(2)],
    ]);
    const snapshots = Atom.family((environmentId: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>(cached.get(environmentId) ?? null),
    );
    const shellStates = Atom.family((_: EnvironmentId) =>
      Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "synchronizing" }),
    );
    const connections = Atom.family((environmentId: EnvironmentId) =>
      Atom.make(
        AsyncResult.success<SupervisorConnectionState>(
          environmentId === A
            ? { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connecting", attempt: 1 }
            : connectionB,
        ),
      ),
    );
    const steady = createSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: snapshots,
      shellStateAtom: shellStates,
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
      serverConfigValueAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make(
          environmentId === A
            ? null
            : ({ environment: { alwaysOn: alwaysOnB } } as ServerConfig | null),
        ),
      ),
    });
    const registry = AtomRegistry.make();
    const release = registry.mount(steady.snapshotAtom(A));
    const liveA = snapshot(3);
    registry.set(snapshots(A), liveA);
    registry.set(shellStates(A), { ...EMPTY_SHELL_STATE, status: "live", generation: 1 });
    registry.set(connections(A), connected);
    return { registry, steady, cached, liveA, snapshots, shellStates, connections, release };
  };

  it("groups rows with a retry that connects within the wait, unless the machine often sleeps", () => {
    for (const connectionB of [retry("connecting"), retry("backoff", 10_000 + GROUP)]) {
      const { registry, steady, cached, liveA, release } = setup(connectionB);
      expect(registry.get(steady.snapshotAtom(A))).toBe(cached.get(A));
      expect(registry.get(steady.holdingAtom)).toBe(true);
      vi.advanceTimersByTime(GROUP);
      expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);
      release();
      vi.setSystemTime(10_000);
    }
    for (const { registry, steady, liveA, release } of [
      setup(retry("backoff", 10_000 + GROUP + 1)),
      setup(retry("connecting"), false),
      setup(retry("backoff", 10_000 + GROUP), false),
    ]) {
      expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);
      release();
    }
  });

  it("shows rows of a socket that has not answered its probe after the group's wait", () => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [A, entry(A)],
        [B, entry(B)],
      ]),
    });
    const [oldA, oldB, freshA, freshB] = [snapshot(1), snapshot(2), snapshot(3), snapshot(4)];
    const snapshots = Atom.family((environmentId: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>(environmentId === A ? oldA : oldB),
    );
    const connections = Atom.family((_: EnvironmentId) => Atom.make(connected));
    const confirmed = AsyncResult.success<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
      confirmedResumes: 1,
    });
    const foreground = Atom.make(0);
    const steady = createSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: snapshots,
      shellStateAtom: Atom.family((_: EnvironmentId) =>
        Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "live" }),
      ),
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
      serverConfigValueAtom: Atom.family((_: EnvironmentId) => Atom.make(null)),
      foregroundAtom: foreground,
    });
    const registry = AtomRegistry.make();
    const release = registry.mount(steady.snapshotAtom(A));

    // The app returns. A's socket answers with new rows; B's has not answered when the update
    // comes, and its rows arrive after it.
    registry.set(foreground, 1);
    registry.set(snapshots(A), freshA);
    registry.set(connections(A), confirmed);
    vi.advanceTimersByTime(GROUP);
    expect(registry.get(steady.snapshotAtom(A))).toBe(freshA);
    registry.set(snapshots(B), freshB);
    expect(registry.get(steady.snapshotAtom(B))).toBe(oldB);

    vi.advanceTimersByTime(GROUP);
    expect(registry.get(steady.snapshotAtom(B))).toBe(freshB);
    release();
  });

  it("keeps unconfirmed rows stale through a missed probe's retries, after a delay", () => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [A, entry(A)],
        [B, entry(B)],
      ]),
    });
    const cached = new Map([
      [A, snapshot(1)],
      [B, snapshot(2)],
    ]);
    const connections = Atom.family((_: EnvironmentId) => Atom.make(connected));
    const shellStates = Atom.family((_: EnvironmentId) =>
      Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "cached" }),
    );
    const foreground = Atom.make(0);
    const configs = Atom.family((_: EnvironmentId) => Atom.make<ServerConfig | null>(null));
    const steady = createSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make<OrchestrationV2ShellSnapshot | null>(cached.get(environmentId) ?? null),
      ),
      shellStateAtom: shellStates,
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
      serverConfigValueAtom: configs,
      foregroundAtom: foreground,
    });
    const registry = AtomRegistry.make();
    const releaseRows = registry.mount(steady.staleRowEnvironmentIdsAtom);
    const releaseHeader = registry.mount(steady.syncingEnvironmentIdsAtom);
    // Stale rows, then the environments the header syncs for.
    const shown = () => [
      [...registry.get(steady.staleRowEnvironmentIdsAtom)],
      [...registry.get(steady.syncingEnvironmentIdsAtom)],
    ];
    const setA = (
      connection: Partial<SupervisorConnectionState>,
      status: EnvironmentShellState["status"] = "cached",
    ) => {
      registry.set(
        connections(A),
        AsyncResult.success<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          ...connection,
        }),
      );
      registry.set(shellStates(A), { ...EMPTY_SHELL_STATE, status });
    };

    // A cold start shows the device cache while the first connection checks in.
    expect(shown()).toEqual([[], []]);
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([
      [A, B],
      [A, B],
    ]);
    // A shell error shows as an error, not as a sync that never ends.
    registry.set(shellStates(B), {
      ...EMPTY_SHELL_STATE,
      status: "cached",
      error: Option.some(new ShellSyncError({ cause: new Error("stream failed") })),
    });
    expect(shown()).toEqual([[A], [A]]);
    registry.set(shellStates(A), { ...EMPTY_SHELL_STATE, status: "live" });
    registry.set(shellStates(B), { ...EMPTY_SHELL_STATE, status: "live" });
    expect(shown()).toEqual([[], []]);

    // The app returns. B's socket answers at once; A's does not.
    registry.set(foreground, 1);
    registry.set(
      connections(B),
      AsyncResult.success<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected",
        confirmedResumes: 1,
      }),
    );
    expect(registry.get(steady.unconfirmedAtom(A))).toBe(true);
    expect(registry.get(steady.unconfirmedAtom(B))).toBe(false);
    expect(shown()).toEqual([[], []]);
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], [A]]);

    // A's probe times out, as traced on a device: a first attempt, a backoff, then a second
    // attempt. Its rows stay stale throughout; the header stops once the list no longer waits.
    const lastFailure = new ConnectionTransientError({ reason: "timeout", detail: "no answer" });
    setA(
      { phase: "connecting", stage: "synchronizing", attempt: 1, generation: 1 },
      "synchronizing",
    );
    expect(shown()).toEqual([[A], [A]]);
    vi.advanceTimersByTime(GROUP);
    expect(shown()).toEqual([[A], []]);
    setA({ phase: "backoff", attempt: 1, lastFailure, retryAt: 60_000 });
    expect(shown()).toEqual([[A], []]);
    setA({ phase: "connecting", stage: "preparing", attempt: 2, lastFailure }, "synchronizing");
    expect(shown()).toEqual([[A], []]);

    // The app returns again while A still retries. B gets its own delay, and answers within it.
    registry.set(foreground, 2);
    expect(shown()).toEqual([[A], []]);
    registry.set(
      connections(B),
      AsyncResult.success<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected",
        confirmedResumes: 2,
      }),
    );
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], []]);

    // Fresh rows from the new socket end the doubt.
    setA({ phase: "connected" }, "live");
    expect(shown()).toEqual([[], []]);

    // A sleeping laptop keeps its stale row, but B has caught up. The header stays quiet while
    // the laptop wakes and syncs.
    registry.set(configs(A), { environment: { alwaysOn: false } } as ServerConfig);
    setA({ phase: "connecting", stage: "preparing", attempt: 1 });
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], []]);
    expect(registry.get(steady.quietSyncAtom)).toBe(false);
    setA({ phase: "connected" }, "synchronizing");
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], []]);
    expect(registry.get(steady.quietSyncAtom)).toBe(true);

    // B drops too, so nothing is current and the header reports again, not for a sleeping laptop.
    registry.set(
      connections(B),
      AsyncResult.success<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connecting",
        attempt: 1,
      }),
    );
    registry.set(shellStates(B), { ...EMPTY_SHELL_STATE, status: "synchronizing" });
    expect(registry.get(steady.quietSyncAtom)).toBe(false);
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([
      [A, B],
      [A, B],
    ]);
    setA({ phase: "connecting", stage: "preparing", attempt: 1 });
    expect(shown()).toEqual([[A, B], [B]]);
    releaseRows();
    releaseHeader();
  });

  it("keeps shell unconfirmed across seamless transport promotion until the replacement shell syncs", () => {
    const oldRpcSession = { id: "session-1" };
    const newRpcSession = { id: "session-2" };
    const first = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [{ ...shell(A, rows(1, [thread("a")]), "live", 1, 0, 0, 1), shellSession: oldRpcSession }],
      0,
      signals(0),
    );
    const resumed = stepSteadyShells(
      first,
      [{ ...shell(A, rows(1, [thread("a")]), "live", 1, 0, 0, 1), shellSession: oldRpcSession }],
      100,
      signals(1),
    );
    expect(resumed.shells.get(A)?.unconfirmed).toBe(true);

    // Transport generation advances on seamless replacement, but shell still holds session 1's live rows.
    const promoted = stepSteadyShells(
      resumed,
      [{ ...shell(A, rows(1, [thread("a")]), "live", 1, 0, 0, 2), shellSession: oldRpcSession }],
      120,
      signals(1),
    );
    expect(promoted.shells.get(A)?.unconfirmed).toBe(true);

    // Once the replacement session finishes synchronizing the shell, unconfirmed clears.
    const synced = stepSteadyShells(
      promoted,
      [{ ...shell(A, rows(2, [thread("a")]), "live", 2, 0, 0, 2), shellSession: newRpcSession }],
      150,
      signals(1),
    );
    expect(synced.shells.get(A)?.unconfirmed).toBe(false);
    expect(shown(synced, A)?.snapshotSequence).toBe(2);
  });
});
