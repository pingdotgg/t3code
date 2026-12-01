import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_WAITING_EMPTY,
  KIN_WAITING_LANDING_GRACE_MS,
  KIN_WAITING_NEXT_RUN_MS,
  kinWaitingAdd,
  kinWaitingAway,
  kinWaitingChatView,
  kinWaitingCount,
  kinWaitingListView,
  kinWaitingRows,
  kinWaitingSendFailed,
  kinWaitingStep,
  kinWaitingStopped,
  type KinHeldReason,
  type KinWaitingState,
} from "./kinWaiting.ts";

const T = (second: number) => `2026-12-01T09:00:${String(second).padStart(2, "0")}.000Z`;
const line = (wakeupId: string | null, startedAt: number, agentId = "agent-finn") =>
  ({
    agentId,
    wakeupId,
    state: "working",
    label: null,
    startedAt: T(startedAt),
    since: T(startedAt),
  }) as KinPresence;
const reply = (second: number, agentId = "agent-finn") =>
  ({
    messageId: `m-${second}`,
    status: "posted",
    author: { _tag: "agent", agentId },
    createdAt: T(second),
  }) as unknown as KinMessage;
const mine = (second: number) =>
  ({
    messageId: `p-${second}`,
    status: "posted",
    author: { _tag: "person", personId: "person-1" },
    createdAt: T(second),
  }) as unknown as KinMessage;
const notice = (id: string, second: number) =>
  ({
    messageId: id,
    status: "posted",
    author: { _tag: "system" },
    createdAt: T(second),
  }) as unknown as KinMessage;

interface Seen {
  readonly session?: string;
  readonly live?: boolean;
  readonly now?: number;
  /** On screen: the open chat's working lines and feed. */
  readonly presence?: ReadonlyArray<KinPresence>;
  readonly messages?: ReadonlyArray<KinMessage>;
}

/** The open chat. */
const view = (over: Seen = {}) =>
  kinWaitingChatView({
    session: over.session ?? "s-1",
    live: over.live ?? true,
    agentId: "agent-finn",
    presence: over.presence ?? [line("w-1", 10)],
    messages: over.messages ?? [],
    now: over.now ?? 20_000,
  });

/**
 * The same chat off screen: its Chats list row names the wake-ups going (`presence` gives them),
 * and `messages` are the newest messages the row showed, the last of which it shows now.
 */
const listed = (over: Seen & { readonly working?: boolean } = {}) => {
  const presence = over.presence ?? [line("w-1", 10)];
  const messages = over.messages ?? [];
  const active = presence.flatMap((one) =>
    one.wakeupId === null ? [] : [{ agentId: one.agentId, wakeupId: one.wakeupId }],
  );
  return kinWaitingListView({
    session: over.session ?? "s-1",
    live: over.live ?? true,
    agentId: "agent-finn",
    summary: {
      working: over.working ?? presence.length > 0,
      ...(active.length === 0 ? {} : { activeWakeups: active }),
      lastMessage: messages.at(-1) ?? null,
    } as never,
    seen: messages,
    now: over.now ?? 20_000,
  });
};

/** Two messages set to wait behind w-1 in this session. */
const twoWaiting = (): KinWaitingState => {
  const first = kinWaitingAdd(KIN_WAITING_EMPTY, view(), {
    id: "a",
    body: "first",
    createdAt: T(12),
  })!;
  return kinWaitingAdd(first, view(), { id: "b", body: "second\nmore", createdAt: T(13) })!;
};

const heldAs = (state: KinWaitingState) => state.items.map((item) => item.held);

describe("kinWaitingAdd", () => {
  it("waits only behind a run that is going; with none, Send sends", () => {
    expect(
      kinWaitingAdd(KIN_WAITING_EMPTY, view({ presence: [] }), {
        id: "a",
        body: "x",
        createdAt: T(1),
      }),
    ).toBeNull();
    // Offline, the line may be stale: nothing to wait behind.
    expect(
      kinWaitingAdd(KIN_WAITING_EMPTY, view({ live: false }), {
        id: "a",
        body: "x",
        createdAt: T(1),
      }),
    ).toBeNull();
    // Another agent's run is not this chat's agent's.
    expect(
      kinWaitingAdd(KIN_WAITING_EMPTY, view({ presence: [line("w-9", 10, "agent-ada")] }), {
        id: "a",
        body: "x",
        createdAt: T(1),
      }),
    ).toBeNull();
    expect(twoWaiting().watch).toEqual({
      kind: "run",
      turn: { agentId: "agent-finn", wakeupId: "w-1", startedAt: T(10) },
      endedAt: null,
    });
  });
});

describe("kinWaitingStep: how the run ends", () => {
  const ended = { presence: [] as ReadonlyArray<KinPresence> };
  const afterGrace = 20_000 + KIN_WAITING_LANDING_GRACE_MS;
  // Each ending, then what it holds on screen and what it holds off screen (list row only).
  const endings: ReadonlyArray<
    readonly [
      string,
      Seen & { working?: boolean },
      ReadonlyArray<Seen>,
      KinHeldReason,
      KinHeldReason,
    ]
  > = [
    [
      "the host stopped it",
      { messages: [notice("kin-stopped:w-1", 15)] },
      [],
      "stopped",
      "stopped",
    ],
    [
      "it failed",
      { ...ended, messages: [notice("kin-failed:w-1", 15)] },
      [],
      "unfinished",
      "unfinished",
    ],
    [
      "it timed out",
      { ...ended, messages: [notice("kin-no-reply:w-1", 15)] },
      [],
      "unfinished",
      "unfinished",
    ],
    [
      "it stopped partway",
      { ...ended, messages: [notice("kin-partway:w-1", 15)] },
      [],
      "unfinished",
      "unfinished",
    ],
    // Off screen the row shows one message at a time: a reply hidden behind a later one can't be ruled out.
    ["it ended with no reply", ended, [{ ...ended, now: afterGrace }], "noReply", "offscreen"],
    [
      "only a progress update came",
      { ...ended, messages: [{ ...reply(15), progress: true } as KinMessage] },
      [{ ...ended, messages: [{ ...reply(15), progress: true } as KinMessage], now: afterGrace }],
      "noReply",
      "offscreen",
    ],
    ["the connection dropped", { live: false, presence: [] }, [], "offline", "offline"],
    ["the app was closed or reloaded", { session: "s-2" }, [], "closed", "closed"],
  ];
  const run = (
    make: (seen: Seen & { working?: boolean }) => ReturnType<typeof view>,
    first: Seen & { working?: boolean },
    later: ReadonlyArray<Seen>,
  ) => {
    let state = twoWaiting();
    let step = kinWaitingStep(state, make(first));
    for (const next of later) {
      expect(step.send).toBeNull();
      state = step.state;
      step = kinWaitingStep(state, make({ ...first, ...next }));
    }
    return step;
  };
  it.each(endings)(
    "%s: every one is held, on screen and off",
    (_name, first, later, onScreen, offScreen) => {
      for (const [make, reason] of [
        [view, onScreen],
        [listed, offScreen],
      ] as const) {
        const step = run(make, first, later);
        expect(step.send).toBeNull();
        const rows = kinWaitingRows(step.state.items, first.session ?? "s-1");
        expect(rows.map((row) => row.waiting)).toEqual([false, false]);
        if (reason === "closed") expect(heldAs(step.state)).toEqual([null, null]);
        else expect(heldAs(step.state)).toEqual([reason, reason]);
        expect(rows[0]!.status).not.toBe("Waiting");
      }
    },
  );

  it("off screen, a row that says the agent works without naming the run can't be told", () => {
    const step = kinWaitingStep(twoWaiting(), listed({ presence: [], working: true }));
    expect(heldAs(step.state)).toEqual(["offscreen", "offscreen"]);
    expect(kinWaitingRows(step.state.items, "s-1")[0]!.status).toBe("Open the chat to send");
  });

  it("leaving the chat holds nothing: the list row watches the same run on", () => {
    const off = kinWaitingStep(twoWaiting(), listed());
    expect(heldAs(off.state)).toEqual([null, null]);
    expect(off.state.watch).toMatchObject({
      kind: "run",
      turn: { wakeupId: "w-1", startedAt: T(10) },
    });
    // It ends off screen with the agent's reply as the row's newest message: the first goes.
    const landed = kinWaitingStep(off.state, listed({ presence: [], messages: [reply(15)] }));
    expect(landed.send?.id).toBe("a");
    // The run the sent one starts shows on the row, the sent message newest: it began no earlier.
    const bound = kinWaitingStep(
      landed.state,
      listed({ presence: [line("w-2", 21)], messages: [reply(15), mine(16)] }),
    );
    expect(bound.state.watch).toMatchObject({
      kind: "run",
      turn: { wakeupId: "w-2", startedAt: T(16) },
    });
    // The first run's reply is older than that start: it isn't this run's.
    const old = kinWaitingStep(
      bound.state,
      listed({ presence: [], messages: [reply(15), mine(16)] }),
    );
    expect(old.send).toBeNull();
    const second = kinWaitingStep(
      bound.state,
      listed({ presence: [], messages: [reply(15), mine(16), reply(25)] }),
    );
    expect(second.send?.id).toBe("b");
  });
});

describe("kinWaitingAway: the phone was away 30 s or more", () => {
  it("holds every waiting message at once, whatever the chat shows then or later", () => {
    const away = kinWaitingAway(twoWaiting(), "s-1");
    expect(heldAs(away)).toEqual(["away", "away"]);
    for (const make of [view, listed])
      for (const shown of [make(), make({ presence: [], messages: [reply(15)] })])
        expect(kinWaitingStep(away, shown).send).toBeNull();
  });

  it("leaves another session's messages and ones already held as they were", () => {
    const mixed: KinWaitingState = {
      ...twoWaiting(),
      items: [
        { ...twoWaiting().items[0]!, held: "stopped" },
        { ...twoWaiting().items[1]!, session: "s-2" },
      ],
    };
    expect(heldAs(kinWaitingAway(mixed, "s-1"))).toEqual(["stopped", null]);
  });
});

describe("kinWaitingStep: on screen", () => {
  it("keeps waiting while the run goes on, and through a queued line becoming its run", () => {
    const queued = kinWaitingAdd(KIN_WAITING_EMPTY, view({ presence: [line(null, 5)] }), {
      id: "a",
      body: "x",
      createdAt: T(6),
    })!;
    const started = kinWaitingStep(queued, view({ presence: [line("w-1", 10)] }));
    expect(started.state.watch).toMatchObject({ kind: "run", turn: { wakeupId: "w-1" } });
    expect(kinWaitingStep(started.state, view()).state).toBe(started.state);
  });

  it("a normal end sends the first, in order, and the next waits behind the run it starts", () => {
    const landed = view({ presence: [], messages: [reply(15)] });
    const first = kinWaitingStep(twoWaiting(), landed);
    expect(first.send?.body).toBe("first");
    expect(first.state.items.map((item) => item.id)).toEqual(["b"]);
    expect(first.state.watch).toMatchObject({ kind: "next" });
    // Its run starts: the second waits behind it, and goes when that one lands.
    const bound = kinWaitingStep(
      first.state,
      view({ presence: [line("w-2", 21)], messages: [reply(15)] }),
    );
    expect(bound.state.watch).toMatchObject({ kind: "run", turn: { wakeupId: "w-2" } });
    const second = kinWaitingStep(
      bound.state,
      view({ presence: [], messages: [reply(15), reply(25)] }),
    );
    expect(second.send?.body).toBe("second\nmore");
    expect(second.state).toEqual({ ...KIN_WAITING_EMPTY, stopped: second.state.stopped });
  });

  it("waits a moment for the reply to land after the line goes", () => {
    const gone = kinWaitingStep(twoWaiting(), view({ presence: [] }));
    expect(gone.send).toBeNull();
    expect(gone.wakeAt).toBe(20_000 + KIN_WAITING_LANDING_GRACE_MS);
    const landed = kinWaitingStep(
      gone.state,
      view({ presence: [], messages: [reply(15)], now: 21_000 }),
    );
    expect(landed.send?.id).toBe("a");
  });

  it("holds the rest when the run the sent one should start never comes", () => {
    const first = kinWaitingStep(twoWaiting(), view({ presence: [], messages: [reply(15)] }));
    const late = kinWaitingStep(
      first.state,
      view({ presence: [], messages: [reply(15)], now: 20_000 + KIN_WAITING_NEXT_RUN_MS }),
    );
    expect(heldAs(late.state)).toEqual(["noReply"]);
  });

  it("a refused send holds it with the refusal, and the ones behind it", () => {
    const first = kinWaitingStep(twoWaiting(), view({ presence: [], messages: [reply(15)] }));
    const failed = kinWaitingSendFailed(
      first.state,
      "s-1",
      first.send!,
      "Too many unsent messages.",
    );
    expect(failed.items.map((item) => [item.id, item.held, item.error])).toEqual([
      ["a", "sendFailed", "Too many unsent messages."],
      ["b", "earlierFailed", null],
    ]);
  });
});

describe("kinWaitingStep: Stop", () => {
  const landed = view({ presence: [], messages: [reply(15)] });

  it("added, then Stop: every one is held at once, and the run's landing sends nothing", () => {
    const stopped = kinWaitingStopped(twoWaiting(), "s-1", "w-1");
    expect(heldAs(stopped)).toEqual(["stopped", "stopped"]);
    expect(kinWaitingStep(stopped, landed).send).toBeNull();
  });

  it("Stop, then added while the stopped run still shows: it waits for the run after it", () => {
    const stoppedNotice = notice("kin-stopped:w-1", 14);
    for (const [label, state, messages] of [
      ["stopped here", kinWaitingStopped(KIN_WAITING_EMPTY, "s-1", "w-1"), []],
      ["stopped elsewhere", KIN_WAITING_EMPTY, [stoppedNotice]],
    ] as const) {
      const added = kinWaitingAdd(state, view({ messages }), {
        id: "c",
        body: "after stop",
        createdAt: T(16),
      })!;
      const now = kinWaitingStep(added, view({ messages }));
      expect(heldAs(now.state), label).toEqual([null]);
      // The stopped run ends, its reply or not: nothing goes, nothing is held for it.
      const end = kinWaitingStep(
        now.state,
        view({ presence: [], messages: [...messages, reply(15)] }),
      );
      expect(end.send, label).toBeNull();
      expect(heldAs(end.state), label).toEqual([null]);
      // The next run is the one it waits behind, and its reply sends it.
      const next = kinWaitingStep(
        end.state,
        view({ presence: [line("w-2", 20)], messages: [...messages, reply(15)] }),
      );
      expect(next.state.watch, label).toMatchObject({ kind: "run", turn: { wakeupId: "w-2" } });
      const sent = kinWaitingStep(
        next.state,
        view({ presence: [], messages: [...messages, reply(15), reply(25)], now: 26_000 }),
      );
      expect(sent.send?.id, label).toBe("c");
    }
  });

  it("Stop, then added while the list names the stopped run and a new one: it waits behind the new one", () => {
    const stopped = kinWaitingStopped(KIN_WAITING_EMPTY, "s-1", "w-1");
    const both = [line("w-1", 10), line("w-2", 16)];
    const added = kinWaitingAdd(stopped, listed({ presence: both }), {
      id: "c",
      body: "behind the new one",
      createdAt: T(17),
    })!;
    expect(added.watch).toMatchObject({ kind: "run", turn: { wakeupId: "w-2" } });
    // Long after the stopped one would have timed out, the new one still goes: it waits.
    const later = kinWaitingStep(
      added,
      listed({ presence: both, now: 20_000 + 2 * KIN_WAITING_NEXT_RUN_MS }),
    );
    expect(heldAs(later.state)).toEqual([null]);
    expect(later.send).toBeNull();
    const sent = kinWaitingStep(
      later.state,
      view({ presence: [], messages: [reply(25)], now: 90_000 }),
    );
    expect(sent.send?.id).toBe("c");
  });

  it("Stop, then added: while the stopped run's line still shows, the wait for the next run hasn't begun", () => {
    const stopped = kinWaitingStopped(KIN_WAITING_EMPTY, "s-1", "w-1");
    const added = kinWaitingAdd(stopped, view(), { id: "c", body: "x", createdAt: T(16) })!;
    // The stopped wake-up's line stays a minute: nothing is held for that.
    const lingering = kinWaitingStep(added, view({ now: 20_000 + 2 * KIN_WAITING_NEXT_RUN_MS }));
    expect(heldAs(lingering.state)).toEqual([null]);
    const next = kinWaitingStep(
      lingering.state,
      view({ presence: [line("w-2", 80)], now: 81_000 }),
    );
    expect(next.state.watch).toMatchObject({ kind: "run", turn: { wakeupId: "w-2" } });
  });

  it("Stop, then added: with no run after the stopped one, it is held, never sent", () => {
    const stopped = kinWaitingStopped(KIN_WAITING_EMPTY, "s-1", "w-1");
    const added = kinWaitingAdd(stopped, view(), { id: "c", body: "x", createdAt: T(16) })!;
    const late = kinWaitingStep(
      added,
      view({ presence: [], messages: [reply(15)], now: 20_000 + KIN_WAITING_NEXT_RUN_MS }),
    );
    expect(late.send).toBeNull();
    expect(heldAs(late.state)).toEqual(["noReply"]);
  });
});

describe("kinWaitingCount", () => {
  it("counts waiting first, then held", () => {
    expect(kinWaitingCount([])).toBeNull();
    expect(kinWaitingCount(kinWaitingRows(twoWaiting().items, "s-1"))).toBe("2 waiting");
    expect(kinWaitingCount(kinWaitingRows(twoWaiting().items, "s-2"))).toBe("2 held");
  });
});
