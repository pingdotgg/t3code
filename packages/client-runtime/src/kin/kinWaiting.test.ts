import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_WAITING_EMPTY,
  KIN_WAITING_LANDING_GRACE_MS,
  KIN_WAITING_NEXT_RUN_MS,
  kinWaitingAdd,
  kinWaitingCount,
  kinWaitingLeft,
  kinWaitingRows,
  kinWaitingSendFailed,
  kinWaitingStep,
  kinWaitingStopped,
  type KinHeldReason,
  type KinWaitingState,
  type KinWaitingView,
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
const notice = (id: string, second: number) =>
  ({
    messageId: id,
    status: "posted",
    author: { _tag: "system" },
    createdAt: T(second),
  }) as unknown as KinMessage;

const view = (over: Partial<KinWaitingView> = {}): KinWaitingView => ({
  session: "s-1",
  live: true,
  agentId: "agent-finn",
  presence: [line("w-1", 10)],
  messages: [],
  now: 20_000,
  ...over,
});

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
  it.each<[string, Partial<KinWaitingView>, ReadonlyArray<Partial<KinWaitingView>>, KinHeldReason]>(
    [
      ["the host stopped it", { messages: [notice("kin-stopped:w-1", 15)] }, [], "stopped"],
      ["it failed", { ...ended, messages: [notice("kin-failed:w-1", 15)] }, [], "unfinished"],
      ["it timed out", { ...ended, messages: [notice("kin-no-reply:w-1", 15)] }, [], "unfinished"],
      [
        "it stopped partway",
        { ...ended, messages: [notice("kin-partway:w-1", 15)] },
        [],
        "unfinished",
      ],
      ["it ended with no reply", ended, [{ ...ended, now: afterGrace }], "noReply"],
      [
        "only a progress update came",
        { ...ended, messages: [{ ...reply(15), progress: true } as KinMessage] },
        [{ ...ended, now: afterGrace }],
        "noReply",
      ],
      ["the connection dropped", { live: false, presence: [] }, [], "offline"],
      ["the app was closed", { session: "s-2" }, [], "closed"],
    ],
  )("%s: every one is held", (_name, first, later, reason) => {
    let state = twoWaiting();
    let step = kinWaitingStep(state, view(first));
    for (const next of later) {
      expect(step.send).toBeNull();
      state = step.state;
      step = kinWaitingStep(state, view({ ...first, ...next }));
    }
    expect(step.send).toBeNull();
    const rows = kinWaitingRows(step.state.items, first.session ?? "s-1");
    expect(rows.map((row) => row.waiting)).toEqual([false, false]);
    if (reason === "closed") expect(heldAs(step.state)).toEqual([null, null]);
    else expect(heldAs(step.state)).toEqual([reason, reason]);
    expect(rows[0]!.status).not.toBe("Waiting");
  });

  it("leaving the chat holds what waits", () => {
    expect(heldAs(kinWaitingLeft(twoWaiting(), "s-1"))).toEqual(["left", "left"]);
  });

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

  it("Stop, then added: it waits while the run shows, and is held however that run ends", () => {
    const stopped = kinWaitingStopped(KIN_WAITING_EMPTY, "s-1", "w-1");
    const added = kinWaitingAdd(stopped, view(), {
      id: "c",
      body: "after stop",
      createdAt: T(16),
    })!;
    expect(kinWaitingRows(added.items, "s-1")[0]!.waiting).toBe(true);
    // Even if the reply landed before the stop took.
    const end = kinWaitingStep(added, landed);
    expect(end.send).toBeNull();
    expect(heldAs(end.state)).toEqual(["stopped"]);
  });
});

describe("kinWaitingCount", () => {
  it("counts waiting first, then held", () => {
    expect(kinWaitingCount([])).toBeNull();
    expect(kinWaitingCount(kinWaitingRows(twoWaiting().items, "s-1"))).toBe("2 waiting");
    expect(kinWaitingCount(kinWaitingRows(twoWaiting().items, "s-2"))).toBe("2 held");
  });
});
