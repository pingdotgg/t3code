import {
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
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
const WINDOW = 3_000;
const TRAILING = 5_000;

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
 * `connecting`: the socket is opening, so the shell shows its cache. `synchronizing`: the
 * socket is open and the shell catches up. `offline`: a retry waits, so nothing comes soon.
 */
const shell = (
  environmentId: EnvironmentId,
  value: OrchestrationV2ShellSnapshot | null,
  phase: Phase,
  generation = 0,
  rowActions = 0,
  confirmedResumes = 0,
): SteadyShellInput => ({
  environmentId,
  snapshot: value,
  serverSequence: value?.snapshotSequence ?? null,
  status: phase === "live" ? "live" : phase === "synchronizing" ? "synchronizing" : "cached",
  generation,
  active: phase !== "disconnected" && phase !== "offline",
  retryAt: null,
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
    state = stepSteadyShells(state, [shell(A, withEvents, "live", 1)], 30);
    expect(shown(state, A)).toBe(withEvents);
  });

  it("does not wait for an environment that already shows its server snapshot", () => {
    const [cachedA, cachedB, serverA, serverB] = [
      snapshot(1),
      snapshot(2),
      snapshot(3),
      snapshot(4),
    ];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    state = stepSteadyShells(
      state,
      [shell(A, cachedA, "connecting"), shell(B, serverB, "synchronizing", 1)],
      10,
    );
    expect(shown(state, B)).toBe(cachedB);
    state = stepSteadyShells(
      state,
      [shell(A, serverA, "synchronizing", 2), shell(B, serverB, "synchronizing", 1)],
      20,
    );
    expect(shown(state, A)).toBe(serverA);
    expect(shown(state, B)).toBe(serverB);
    // B is not live yet, and A's next rows do not wait for it.
    const liveA = snapshot(5);
    state = stepSteadyShells(
      state,
      [shell(A, liveA, "live", 2), shell(B, serverB, "synchronizing", 1)],
      30,
    );
    expect(shown(state, A)).toBe(liveA);
  });

  it("shows rows that wait when their environment disconnects", () => {
    const [cachedA, cachedB, serverA] = [snapshot(7), snapshot(2), snapshot(9)];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    state = stepSteadyShells(
      state,
      [shell(A, serverA, "synchronizing", 1), shell(B, cachedB, "connecting")],
      10,
    );
    expect(shown(state, A)).toBe(cachedA);
    const disconnected = [shell(A, serverA, "disconnected", 1), shell(B, cachedB, "connecting")];
    state = stepSteadyShells(state, disconnected, 20);
    expect(shown(state, A)).toBe(cachedA);
    expect(state.releaseAt).toBe(10 + WINDOW);
    state = stepSteadyShells(state, disconnected, 10 + WINDOW);
    expect(shown(state, A)).toBe(serverA);
  });

  it("holds replayed events after a reconnect until the environment is live again", () => {
    const [first, replayed] = [snapshot(1), snapshot(4)];
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, first, "live", 1)], 0);
    state = stepSteadyShells(state, [shell(A, replayed, "synchronizing", 1)], 10);
    expect(shown(state, A)).toBe(first);
    state = stepSteadyShells(state, [shell(A, replayed, "live", 1)], 20);
    expect(shown(state, A)).toBe(replayed);
  });

  it("shows the cache of an environment that was first seen before its cache was read", () => {
    const cached = snapshot(7);
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, null, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, cached, "connecting")], 10);
    expect(shown(state, A)).toBe(cached);
    state = stepSteadyShells(state, [shell(A, snapshot(9), "synchronizing")], 20);
    expect(shown(state, A)).toBe(cached);
  });

  it("shows the rows of environments that synchronize within the window together", () => {
    const [cachedA, cachedB, liveA, liveB] = [snapshot(1), snapshot(2), snapshot(3), snapshot(4)];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    state = stepSteadyShells(
      state,
      [shell(A, liveA, "live"), shell(B, cachedB, "connecting")],
      500,
    );
    expect(shown(state, A)).toBe(cachedA);
    expect(state.releaseAt).toBe(500 + WINDOW);

    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, liveB, "live")], 900);
    expect(shown(state, A)).toBe(liveA);
    expect(shown(state, B)).toBe(liveB);
    expect(state.releaseAt).toBeNull();
  });

  it("stops waiting for a slow environment when the window ends, then shows it on its own", () => {
    const [cachedA, cachedB, liveA, liveB] = [snapshot(1), snapshot(2), snapshot(3), snapshot(4)];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    const waiting = [shell(A, liveA, "live"), shell(B, cachedB, "connecting")];
    state = stepSteadyShells(state, waiting, 500);
    expect(stepSteadyShells(state, waiting, 500 + WINDOW - 1)).toBe(state);

    state = stepSteadyShells(state, waiting, 500 + WINDOW);
    expect(shown(state, A)).toBe(liveA);
    expect(shown(state, B)).toBe(cachedB);

    // Nothing else catches up, so B does not wait out the trailing window.
    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, liveB, "live")], 5_000);
    expect(shown(state, B)).toBe(liveB);
    expect(state.trailingAt).toBeNull();
  });

  it("holds only the rows a late environment changed, until the trailing update", () => {
    const [cachedA, liveA] = [snapshot(1), snapshot(3)];
    const [kept, seen, changed, removed] = [
      thread("kept"),
      thread("seen"),
      thread("changed"),
      thread("removed"),
    ];
    const [renamed, added] = [thread("changed", "Renamed"), thread("added")];
    // Opens rank search only; a list row does not show them.
    const opened: Thread = { ...seen, opens: { openedAt: 1, score: 1, picks: [] } };
    const asks = asking(thread("asking"));
    const cachedB = rows(2, [kept, seen, changed, removed]);
    const liveB = rows(4, [kept, opened, renamed, added, asks]);
    const [cachedC, liveC] = [snapshot(6), snapshot(7)];
    // C still connects after the update, so B's rows wait for the trailing one.
    const c = shell(C, cachedC, "connecting");
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting"), c],
      0,
    );
    const waiting = [shell(A, liveA, "live"), shell(B, cachedB, "connecting"), c];
    state = stepSteadyShells(state, waiting, 500);
    expect(stepSteadyShells(state, waiting, 500 + WINDOW - 1)).toBe(state);

    state = stepSteadyShells(state, waiting, 500 + WINDOW);
    expect(shown(state, A)).toBe(liveA);
    expect(shown(state, B)).toBe(cachedB);
    expect(state.trailingAt).toBe(500 + WINDOW + TRAILING);

    // B missed the update. A removal, a row that asks the user and an open show; a changed
    // row keeps its place and a new one stays out, so the list does not move again yet.
    const a = shell(A, liveA, "live");
    state = stepSteadyShells(state, [a, shell(B, liveB, "live"), c], 5_000);
    expect(shown(state, B)?.threads).toEqual([kept, opened, changed, asks]);
    expect(state.releaseAt).toBeNull();

    // A full snapshot from a reloaded socket brings new objects with the same data.
    const reloadedB = rows(
      4,
      liveB.threads.map((row) => ({ ...row })),
    );
    state = stepSteadyShells(state, [a, shell(B, reloadedB, "live", 1), c], 5_200);
    expect(shown(state, B)?.threads.map((row) => row.title)).toEqual([
      "kept",
      "seen",
      "changed",
      "asking",
    ]);

    // A later change to a held row shows at once, like any live change.
    const renamedAgain = thread("changed", "Renamed again");
    const laterB = rows(5, [kept, opened, renamedAgain, added, asks]);
    state = stepSteadyShells(state, [a, shell(B, laterB, "live", 1), c], 5_500);
    expect(shown(state, B)?.threads).toEqual([kept, opened, renamedAgain, asks]);

    // The trailing update shows the rest though C still connects. C then shows on its own.
    const trailing = [a, shell(B, laterB, "live", 1), c];
    expect(stepSteadyShells(state, trailing, 500 + WINDOW + TRAILING - 1)).toBe(state);
    state = stepSteadyShells(state, trailing, 500 + WINDOW + TRAILING);
    expect(shown(state, B)).toBe(laterB);
    expect(state.trailingAt).toBeNull();
    state = stepSteadyShells(
      state,
      [a, shell(B, laterB, "live", 1), shell(C, liveC, "live", 1)],
      10_000,
    );
    expect(shown(state, C)).toBe(liveC);
  });

  it("shows requests and removals while the rest waits, once a host's rows are complete", () => {
    const [x, y, z] = [thread("x"), thread("y"), thread("z")];
    const [cachedB, cachedC] = [rows(2, [thread("b")]), rows(3, [thread("c")])];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, rows(1, [x, y]), "live"), shell(B, cachedB, "live"), shell(C, cachedC, "live")],
      0,
    );
    // The app returns. A answers with a request on x, y removed and a new chat, while B's
    // socket reads live and has not answered. C replays a request that later events can answer.
    // A subagent under x also asks through an idle subagent the server sends only now, which
    // shows so the request reaches x.
    const middle = subagent("middle", "x");
    const liveA = rows(4, [asking(x), z, middle, asking(subagent("grandchild", "middle"))]);
    const a = shell(A, liveA, "live", 0, 0, 1);
    const c = shell(C, rows(5, [asking(thread("c"))]), "synchronizing");
    state = stepSteadyShells(state, [a, shell(B, cachedB, "live"), c], 1_000, signals(1));
    expect(shown(state, A)?.threads).toEqual([
      asking(x),
      middle,
      asking(subagent("grandchild", "middle")),
    ]);
    expect(shown(state, C)).toBe(cachedC);
    state = stepSteadyShells(state, [a, shell(B, cachedB, "live"), c], 1_000 + WINDOW, signals(1));
    expect(shown(state, A)).toBe(liveA);

    // B brings a request, a new chat, and a new chat whose subagent asks after the update, still
    // without an answer.
    const asks = [thread("parent"), asking(subagent("child", "parent"))];
    const liveB = rows(6, [asking(thread("b")), thread("new"), ...asks]);
    const b = shell(B, liveB, "live");
    state = stepSteadyShells(state, [a, b, c], 5_000, signals(1));
    expect(shown(state, B)?.threads).toEqual([asking(thread("b")), ...asks]);
    state = stepSteadyShells(state, [a, b, c], 1_000 + WINDOW + TRAILING, signals(1));
    expect(shown(state, B)).toBe(liveB);
    expect(shown(state, C)).toBe(cachedC);
  });

  it("does not wait for an environment that already failed", () => {
    const [cachedA, cachedB, liveA] = [snapshot(1), snapshot(2), snapshot(3)];
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "disconnected")],
      0,
    );
    state = stepSteadyShells(
      state,
      [shell(A, liveA, "live"), shell(B, cachedB, "disconnected")],
      500,
    );
    expect(shown(state, A)).toBe(liveA);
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
    expect(state.releaseAt).toBeNull();
    state = stepSteadyShells(state, [shell(A, confirmedA, "live", 0, 1), heldB], 30);
    expect(shown(state, A)).toBe(confirmedA);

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

  it("drops an environment that left the list of enabled environments", () => {
    const state = stepSteadyShells(
      stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, snapshot(1), "live")], 0),
      [],
      10,
    );
    expect(state.shells.size).toBe(0);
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
    expect(state.releaseAt).toBe(1_800 + WINDOW);
    const confirming = state;

    // A quiet socket that answers the supervisor's probe is current.
    const answeredA = shell(A, oldA, "live", 0, 0, 1);
    state = stepSteadyShells(state, [answeredA, arrivedB], 1_900, resumed);
    expect(shown(state, B)).toBe(freshB);

    // The supervisor gives up on a dead one, which then catches up within the window.
    state = stepSteadyShells(confirming, [shell(A, oldA, "connecting"), arrivedB], 2_500, resumed);
    expect(state.releaseAt).toBe(1_800 + WINDOW);
    state = stepSteadyShells(
      state,
      [shell(A, freshA, "synchronizing", 2), arrivedB],
      3_200,
      resumed,
    );
    expect(shown(state, A)).toBe(freshA);
    expect(shown(state, B)).toBe(freshB);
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

  it("shows sockets kept open in the background that answer late in two updates", () => {
    // iOS lab, 13 hosts: sockets stayed open in the background, and host data came this long
    // after the app returned. Hosts 1-3 answered on the old socket. The supervisor then gave up
    // on the rest: some shells synchronize at once, others read live until the replacement
    // opens. Each replacement catches up a second later. All hosts but the last have a new chat.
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
      const synchronizing = shell(host, before[index]!, "synchronizing");
      if (index % 2 === 0) events.push([5_240, () => (inputs[index] = synchronizing)]);
      events.push(
        [1_000 + gate, () => (inputs[index] = synchronizing)],
        [2_000 + gate, () => (inputs[index] = shell(host, after[index]!, "live", 1))],
      );
    });
    const firstUpdate = 1_000 + gates[0]! + WINDOW;
    for (const [time, change] of events.toSorted(([a], [b]) => a - b)) {
      for (;;) {
        const wakeAt = Math.min(state.releaseAt ?? Infinity, state.trailingAt ?? Infinity);
        if (wakeAt > time) break;
        const before = state;
        step(wakeAt);
        expect(state).not.toBe(before);
      }
      change();
      step(time);
      // Hosts 1-6 were complete when the update came 3 s after Host 1's answer.
      if (time < firstUpdate + TRAILING && time >= firstUpdate) {
        expect(hosts.map((host) => shown(state, host)?.threads.length)).toEqual(
          hosts.map((_, index) => (index < 6 ? 2 : 1)),
        );
      }
    }

    // Hosts 7-12 show together in the trailing update, while the 13th still catches up.
    expect(moves).toBe(2);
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
  const setup = (connectionB: SupervisorConnectionState) => {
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
    });
    const registry = AtomRegistry.make();
    const release = registry.mount(steady.snapshotAtom(A));
    const liveA = snapshot(3);
    registry.set(snapshots(A), liveA);
    registry.set(shellStates(A), { ...EMPTY_SHELL_STATE, status: "live", generation: 1 });
    registry.set(connections(A), connected);
    return { registry, steady, cached, liveA, snapshots, shellStates, connections, release };
  };

  it("holds rows for a retry that is connecting, and shows them when the window ends", () => {
    const { registry, steady, cached, liveA, release } = setup(retry("connecting"));
    expect(registry.get(steady.snapshotAtom(A))).toBe(cached.get(A));
    expect(registry.get(steady.holdingAtom)).toBe(true);

    vi.advanceTimersByTime(WINDOW);
    expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);
    release();
  });

  it("waits for a retry that starts within the window, and not for one that starts later", () => {
    const soon = setup(retry("backoff", 10_000 + WINDOW));
    expect(soon.registry.get(soon.steady.holdingAtom)).toBe(true);
    soon.release();

    const later = setup(retry("backoff", 10_000 + WINDOW + 1));
    expect(later.registry.get(later.steady.snapshotAtom(A))).toBe(later.liveA);
    expect(later.registry.get(later.steady.holdingAtom)).toBe(false);
    later.release();
  });

  it("shows rows that missed the update when the trailing window ends", () => {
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
      foregroundAtom: foreground,
    });
    const registry = AtomRegistry.make();
    const release = registry.mount(steady.snapshotAtom(A));

    // The app returns. A's socket answers with new rows; B's has not answered when the update
    // comes, and its rows arrive after it.
    registry.set(foreground, 1);
    registry.set(snapshots(A), freshA);
    registry.set(connections(A), confirmed);
    vi.advanceTimersByTime(WINDOW);
    expect(registry.get(steady.snapshotAtom(A))).toBe(freshA);
    registry.set(snapshots(B), freshB);
    expect(registry.get(steady.snapshotAtom(B))).toBe(oldB);

    vi.advanceTimersByTime(TRAILING);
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
    const configs = Atom.family((_: EnvironmentId) =>
      Atom.make<{ readonly environment?: { readonly alwaysOn?: boolean } } | null>(null),
    );
    const steady = createSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make<OrchestrationV2ShellSnapshot | null>(cached.get(environmentId) ?? null),
      ),
      shellStateAtom: shellStates,
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
      serverConfigAtom: configs,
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
      error: Option.some("failed"),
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
    // attempt. Its rows stay stale throughout; the header falls back to the reconnect statuses.
    const lastFailure = new ConnectionTransientError({ reason: "timeout", detail: "no answer" });
    setA({ phase: "connecting", stage: "preparing", attempt: 1 });
    expect(shown()).toEqual([[A], [A]]);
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

    // A sleeping laptop keeps its stale row, but B has caught up.
    registry.set(configs(A), { environment: { alwaysOn: false } });
    setA({ phase: "connecting", stage: "preparing", attempt: 1 });
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], []]);
    setA({ phase: "connected" }, "synchronizing");
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(shown()).toEqual([[A], [A]]);
    releaseRows();
    releaseHeader();
  });
});
