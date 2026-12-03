import {
  EnvironmentId,
  KinAgentId,
  KinChatError,
  kinApplyWorkRow,
  kinCompactRecord,
  kinWorkRowsStart,
  KinOrgId,
  KinPersonId,
  KinRecordId,
  KinRecordKey,
  type KinPartiesInput,
  type KinPartiesResult,
  type KinProjectsInput,
  type KinRecord,
  type KinWorkListInput,
  type KinWorkListResult,
  type KinWorkRows,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AtomCommandResult } from "../state/runtime.ts";
import { KIN_LIST_DEFAULT_FILTER, kinListQuery, kinListSameFilter } from "./kinLists.ts";
import { kinListBeside, kinListBesideFor, type KinListBeside } from "./kinMoneyLists.ts";
import { KIN_WORK_DEFAULT_FILTER, type KinWorkAssignee } from "./kinWork.ts";
import {
  KIN_PICKER_COPY,
  KIN_PICKER_SEARCH_CAP,
  KIN_WORK_PAGE,
  createKinPickerSearch,
  createKinPickerSearchSlot,
  kinPickerSearchView,
  createKinListEntries,
  createKinPagedList,
  createKinListKeeper,
  kinListShown,
  createKinWorkList,
  type KinPage,
  type KinWorkList,
  type KinWorkListState,
  KIN_PEOPLE_PICKER,
  kinHeldAnswer,
  kinPeoplePicker,
  kinPeoplePickerLikely,
  kinProjectSuggest,
} from "./kinWorkList.ts";

const isChatError = Schema.is(KinChatError);
const orgId = KinOrgId.make("invented-org");
const owner = { _tag: "person", personId: KinPersonId.make("invented-owner") } as const;
const record = (n: number): KinRecord => ({
  recordId: KinRecordId.make(`rec-${n}`),
  orgId,
  key: `W-${n}`,
  title: `Invented task ${n}`,
  state: "open",
  waitingOn: null,
  owner,
  category: null,
  side: "ours",
  dueAt: null,
  dueAllDay: false,
  late: false,
  confirmed: true,
  sensitive: false,
  working: false,
  pullRequest: null,
  rev: 1,
  createdAt: "2026-11-10T08:00:00.000Z",
  updatedAt: "2026-11-10T08:00:00.000Z",
  closedAt: null,
});
const page = (from: number, count: number, total: number, seq: number): KinWorkListResult => ({
  records: Array.from({ length: count }, (_, index) => record(from + index)),
  total,
  nextCursor: from + count - 1 < total ? `o:${from + count - 1}` : null,
  seq,
  asOf: "2026-11-11T08:00:00.000Z",
});

/** A host whose answers the test releases one at a time, and a clock it winds by hand. */
function harness(rows?: () => KinWorkRows | null) {
  const states: Array<KinWorkListState> = [];
  const asked: Array<KinWorkListInput> = [];
  const waiting: Array<(result: KinWorkListResult | KinChatError | null) => void> = [];
  const timers: Array<() => void> = [];
  const list = createKinWorkList({
    orgId,
    read: (input) => {
      asked.push(input);
      return new Promise((resolve) =>
        waiting.push((result) =>
          resolve(
            result === null || isChatError(result)
              ? AsyncResult.failure(
                  Cause.fail(
                    result ?? new KinChatError({ reason: "unavailable", message: "Down." }),
                  ),
                )
              : AsyncResult.success(result),
          ),
        ),
      );
    },
    onChange: (state) => states.push(state),
    now: () => Date.parse("2026-11-11T08:00:00.000Z"),
    hostFilters: () => true,
    schedule: (run) => {
      timers.push(run);
      return () => timers.splice(timers.indexOf(run), 1);
    },
    ...(rows === undefined ? {} : { rows }),
  });
  const answer = async (result: KinWorkListResult | KinChatError | null) => {
    waiting.shift()?.(result);
    // The controller continues on the promise's microtasks.
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    list,
    asked,
    answer,
    timers,
    state: () => list.getState(),
    pending: () => waiting.length,
  };
}

describe("createKinWorkList", () => {
  it("reads one page, then the next from the host's cursor", async () => {
    const h = harness();
    h.list.start();
    expect(h.state().loading).toBe(true);
    await h.answer(page(1, KIN_WORK_PAGE, 120, 7));
    expect(h.state()).toMatchObject({ loading: false, total: 120, more: true, seq: 7 });
    expect(h.state().records).toHaveLength(KIN_WORK_PAGE);

    void h.list.loadMore();
    expect(h.state().loadingMore).toBe(true);
    expect(h.asked.at(-1)).toMatchObject({ cursor: "o:50", limit: KIN_WORK_PAGE, open: true });
    await h.answer(page(51, KIN_WORK_PAGE, 120, 7));
    expect(h.state().records).toHaveLength(100);
    expect(h.state().more).toBe(true);
  });

  it("reads again only when the host's change number passes the rows'", async () => {
    const h = harness();
    h.list.start();
    await h.answer(page(1, 3, 3, 7));
    h.list.changed(7);
    h.list.changed(6);
    expect(h.pending()).toBe(0);

    h.list.changed(8);
    expect(h.state().refreshing).toBe(true);
    await h.answer(page(1, 4, 4, 8));
    expect(h.state()).toMatchObject({ refreshing: false, seq: 8, total: 4 });
  });

  it("answers a burst of changes during a read with one more read", async () => {
    const h = harness();
    h.list.start();
    h.list.changed(8);
    h.list.changed(9);
    h.list.changed(10);
    expect(h.asked).toHaveLength(1);
    await h.answer(page(1, 3, 3, 8));
    expect(h.asked).toHaveLength(2);
    await h.answer(page(1, 3, 3, 10));
    expect(h.pending()).toBe(0);
    expect(h.state().seq).toBe(10);
  });

  it("covers every row already shown when it reads again", async () => {
    const h = harness();
    h.list.start();
    await h.answer(page(1, KIN_WORK_PAGE, 120, 7));
    void h.list.loadMore();
    await h.answer(page(51, KIN_WORK_PAGE, 120, 7));

    h.list.changed(8);
    await h.answer(page(1, KIN_WORK_PAGE, 121, 8));
    // Half the shown rows have been read again; the old ones stay up until the rest arrive.
    expect(h.state().seq).toBe(7);
    await h.answer(page(51, KIN_WORK_PAGE, 121, 8));
    expect(h.state().records).toHaveLength(100);
    expect(h.state()).toMatchObject({ seq: 8, total: 121, more: true, refreshing: false });
  });

  it("drops an answer for a filter the owner has left", async () => {
    const h = harness();
    h.list.start();
    h.list.setFilter({ ...KIN_WORK_DEFAULT_FILTER, view: "late" });
    expect(h.asked.at(-1)).toMatchObject({ late: true });
    await h.answer(page(1, 5, 5, 7));
    expect(h.state().loading).toBe(true);
    await h.answer(page(9, 1, 1, 7));
    expect(h.state().records.map((held) => held.key)).toEqual(["W-9"]);
  });

  it("waits for a pause in typing, keeping the rows up meanwhile", async () => {
    const h = harness();
    h.list.start();
    await h.answer(page(1, 3, 3, 7));
    h.list.setFilter({ ...KIN_WORK_DEFAULT_FILTER, text: "q" });
    h.list.setFilter({ ...KIN_WORK_DEFAULT_FILTER, text: "quote" });
    expect(h.asked).toHaveLength(1);
    expect(h.timers).toHaveLength(1);
    expect(h.state().records).toHaveLength(3);

    h.timers.shift()?.();
    expect(h.asked.at(-1)).toMatchObject({ text: "quote" });
    await h.answer(page(2, 1, 1, 7));
    expect(h.state().records.map((held) => held.key)).toEqual(["W-2"]);
  });

  it("keeps the rows up when reading again fails, and tries on the next change", async () => {
    const h = harness();
    h.list.start();
    await h.answer(page(1, 3, 3, 7));
    h.list.changed(8);
    await h.answer(null);
    // Offline, the list says when its rows were read, as a chat does.
    expect(h.state()).toMatchObject({
      stale: true,
      failed: null,
      refreshing: false,
      readAt: Date.parse("2026-11-11T08:00:00.000Z"),
    });
    expect(h.state().records).toHaveLength(3);

    // Reconnecting announces the same number again; stale rows are read anyway.
    h.list.changed(8);
    await h.answer(page(1, 4, 4, 8));
    expect(h.state()).toMatchObject({ stale: false, seq: 8 });

    // Connected but nothing new announced: pull to refresh is the way back.
    h.list.changed(9);
    await h.answer(null);
    expect(h.state().stale).toBe(true);
    h.list.refresh();
    expect(h.state()).toMatchObject({ stale: true, refreshing: true });
    await h.answer(page(1, 5, 5, 9));
    expect(h.state()).toMatchObject({ stale: false, refreshing: false, seq: 9 });
    expect(h.state().records).toHaveLength(5);

    // A refusal is no passing failure: the rows were someone else's to show, so they go.
    for (const [seq, reason] of [
      [10, "not_allowed"],
      [11, "not_found"],
    ] as const) {
      h.list.changed(seq);
      const refused = new KinChatError({ reason, message: "Not yours." });
      await h.answer(refused);
      expect(h.state()).toMatchObject({ records: [], stale: false, failed: refused });
      h.list.refresh();
      await h.answer(page(1, 5, 5, seq));
    }
  });

  it("says so when the first read fails, and retries on demand or when the host is heard again", async () => {
    const h = harness();
    h.list.start();
    await h.answer(null);
    expect(h.state().loading).toBe(false);
    expect(h.state().failed).toBeInstanceOf(KinChatError);

    // Reconnecting announces a number the list never got to read at.
    h.list.changed(7);
    expect(h.pending()).toBe(1);
    await h.answer(null);
    expect(h.state().failed).toBeInstanceOf(KinChatError);

    h.list.refresh();
    expect(h.state()).toMatchObject({ loading: true, failed: null });
    await h.answer(page(1, 2, 2, 7));
    expect(h.state().records).toHaveLength(2);
  });

  it("applies the tasks the stream sent in place, and reads again when the stream starts over", async () => {
    let rows = kinWorkRowsStart(7);
    const h = harness(() => rows);
    h.list.start();
    await h.answer(page(1, 3, 3, 7));
    await Promise.resolve();

    const added = { ...record(9), createdAt: "2026-11-11T09:00:00.000Z" };
    rows = kinApplyWorkRow(
      rows,
      { _tag: "upsert", seq: 8, list: "work", record: kinCompactRecord(added), fresh: true },
      orgId,
    );
    h.list.changed(8);
    rows = kinApplyWorkRow(rows, { _tag: "removed", seq: 9, key: "W-2", list: "work" }, orgId);
    h.list.changed(9);
    expect(h.asked).toHaveLength(1);
    expect(h.state().records.map((held) => held.key)).toEqual(["W-1", "W-3", "W-9"]);
    expect(h.state()).toMatchObject({ total: 3, seq: 9, more: false });

    // The host couldn't say what changed: the same number still reads everything again.
    rows = kinWorkRowsStart(9, 1);
    h.list.changed(9);
    expect(h.asked).toHaveLength(2);
  });

  it("comes back to a kept list without reading, catching up from what the stream sent", async () => {
    let rows = kinWorkRowsStart(7);
    let clock = 0;
    const keeper = createKinListKeeper<KinWorkList, KinWorkListState>(() => clock);
    const h = harness(() => rows);
    const first = keeper.take("tasks", () => h.list, "rhea");
    expect(keeper.wasKept(first)).toBe(false);
    keeper.show(first, () => {});
    h.list.start();
    await h.answer(page(1, 3, 3, 7));
    keeper.hide(first);

    // Away, a task arrives on the stream; back, it shows with no read of the page.
    rows = kinApplyWorkRow(
      rows,
      { _tag: "upsert", seq: 8, list: "work", record: kinCompactRecord(record(4)), fresh: true },
      orgId,
    );
    const again = keeper.take("tasks", () => harness().list, "rhea");
    expect(again).toBe(first);
    expect(keeper.wasKept(again)).toBe(true);
    keeper.show(again, () => {});
    keeper.resume(again);
    again.list.changed(8);
    expect(h.asked).toHaveLength(1);
    expect(h.state().records.map((held) => held.key)).toEqual(["W-1", "W-2", "W-3", "W-4"]);

    // Shown elsewhere, it isn't handed out again.
    expect(keeper.take("tasks", () => harness().list, "rhea")).not.toBe(first);
    keeper.hide(again);

    // Someone else signed in on this phone, or not yet known: never another person's list.
    expect(keeper.take("tasks", () => harness().list, "arjun")).not.toBe(first);
    expect(keeper.take("tasks", () => harness().list, null)).not.toBe(first);

    // Left too long, it is read again; what it held stays up, and through a read that fails.
    clock += 10 * 60_000;
    const later = keeper.take("tasks", () => harness().list, "rhea");
    expect(later).toBe(first);
    keeper.show(later, () => {});
    keeper.resume(later);
    expect(h.asked).toHaveLength(2);
    expect(h.state()).toMatchObject({ refreshing: true, failed: null });
    await h.answer(null);
    expect(h.state()).toMatchObject({ stale: true, failed: null });
    expect(h.state().records.map((held) => held.key)).toEqual(["W-1", "W-2", "W-3", "W-4"]);
  });
});

describe("createKinPagedList recovering from a list that moved", () => {
  type Row = { key: string; rev: number };
  type Fact = KinPage<Row> & { fact: string };
  const top = (seq: number, total = 101): Fact => ({
    rows: Array.from({ length: 50 }, (_, i) => ({ key: `INV-${i + 1}`, rev: seq })),
    nextCursor: total > 50 ? "o:50" : null,
    seq,
    total,
    fact: seq === 10 ? "paidOn:2026-11-02" : "credited",
  });
  const next = (from: number, length: number, seq: number, total: number): Fact => ({
    rows: Array.from({ length }, (_, i) => ({ key: `INV-${from + i}`, rev: seq })),
    nextCursor: from + length - 1 < total ? `o:${from + length - 1}` : null,
    seq,
    total,
    fact: "continuation",
  });

  /** 100 rows held; Show more meets a repeat, and every read from the top after it moves again or fails. */
  async function moving(mode: "keeps-moving" | "unavailable") {
    const cursors: Array<string | undefined> = [];
    const took: Array<string> = [];
    const ready = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    let rounds = 0;
    let rejected = false;
    const list = createKinPagedList<{ text: string }, Row, Fact>({
      initial: { text: "" },
      sameFilter: (a, b) => a.text === b.text,
      idOf: (row) => row.key,
      schedule: () => () => {},
      took: (_filter, _cursor, value) => {
        if (value !== null) took.push(value.fact);
      },
      onChange: (state) => {
        if (state.seq === 10 && !state.loading) ready.resolve();
        if (rejected && (!state.refreshing || state.stale)) settled.resolve();
      },
      read: async (_filter, { cursor }) => {
        cursors.push(cursor);
        if (cursors.length === 1) return AsyncResult.success(top(10));
        if (!rejected && cursor === "o:100") {
          rejected = true;
          return AsyncResult.success({ ...next(100, 1, 11, 101), fact: "rejected-credit" });
        }
        if (!rejected) return AsyncResult.success(next(51, 50, 10, 101));
        if (mode === "unavailable")
          return AsyncResult.failure(
            Cause.fail(new KinChatError({ reason: "unavailable", message: "Invented outage" })),
          );
        if (cursor === undefined) return AsyncResult.success(top(11 + 2 * ++rounds));
        return AsyncResult.success(next(50, 50, 12 + 2 * rounds, 101));
      },
    });
    list.start();
    await ready.promise;
    await list.loadMore();
    await list.loadMore();
    await settled.promise;
    return { list, took, cursors: cursors.map((one) => one ?? "top") };
  }

  it("restarts from the top at most twice for one Show more, then keeps what was shown, stale", async () => {
    const { list, took, cursors } = await moving("keeps-moving");
    expect(cursors).toEqual(["top", "o:50", "o:100", "top", "o:50", "top", "o:50"]);
    const state = list.getState();
    expect([state.records.length, state.records.at(-1), state.total, state.seq, took]).toEqual([
      100,
      { key: "INV-100", rev: 10 },
      101,
      10,
      ["paidOn:2026-11-02", "continuation"],
    ]);
    expect(state).toMatchObject({ stale: true, refreshing: false, loadingMore: false, more: true });
    list.dispose();
  });

  it("leaves Show more usable when the read again after a repeat fails", async () => {
    const { list, took } = await moving("unavailable");
    expect(list.getState()).toMatchObject({
      seq: 10,
      stale: true,
      refreshing: false,
      loadingMore: false,
      more: true,
    });
    expect([list.getState().records.length, took]).toEqual([
      100,
      ["paidOn:2026-11-02", "continuation"],
    ]);
    list.dispose();
  });
});

describe("createKinListEntries", () => {
  it("reads again from the top when a next page repeats a row it holds, taking nothing from that page", async () => {
    const waiting: Array<(result: AtomCommandResult<KinWorkListResult, unknown>) => void> = [];
    let held: KinListBeside | null = null;
    const entries = createKinListEntries({
      initial: KIN_LIST_DEFAULT_FILTER,
      sameFilter: kinListSameFilter,
      query: (request) => kinListQuery(orgId, "invoices", request),
      read: () => new Promise((resolve) => waiting.push(resolve)),
      onChange: () => {},
      schedule: () => () => {},
      rows: () => null,
      took: (input, accepted, value) => {
        held = value === null ? null : kinListBeside(held, accepted, input, value);
      },
    });
    const shown = () => {
      const state = entries.getState();
      return [
        state.records.length,
        state.total,
        state.records.find((one) => one.key === "INV-50")?.rev,
        kinListBesideFor(held, state.filter).days.get("INV-50"),
      ];
    };
    const row = { ...record(50), key: "INV-50", state: "done" as const };
    const first = page(1, 50, 51, 10);
    entries.start();
    waiting[0]!(
      AsyncResult.success({
        ...first,
        records: [...first.records.slice(0, 49), row],
        days: [{ key: row.key, paidOn: "2026-11-02" }],
      }),
    );
    await vi.waitFor(() => expect(entries.getState().seq).toBe(10));
    const more = entries.loadMore();
    // The list moved while the next page was read: the same invoice comes back at its next rev.
    waiting[1]!(
      AsyncResult.success({
        ...page(51, 1, 51, 11),
        records: [{ ...row, rev: 2 }],
        days: [{ key: row.key, credited: true }],
      }),
    );
    await more;
    expect(shown()).toEqual([50, 51, 1, { key: row.key, paidOn: "2026-11-02" }]);

    const moved = page(1, 50, 50, 11);
    waiting[2]!(
      AsyncResult.success({
        ...moved,
        records: [...moved.records.slice(0, 49), { ...row, rev: 2 }],
        days: [{ key: row.key, credited: true }],
      }),
    );
    await vi.waitFor(() => expect(entries.getState().seq).toBe(11));
    expect(shown()).toEqual([50, 50, 2, { key: row.key, credited: true }]);
    expect(entries.getState().more).toBe(false);
  });

  it("hands on what came beside a page only once the list takes it, and nothing after a refusal", async () => {
    const waiting: Array<(result: AtomCommandResult<KinWorkListResult, unknown>) => void> = [];
    const took: Array<number | null> = [];
    const entries = createKinListEntries({
      initial: { text: "" },
      sameFilter: (a, b) => a.text === b.text,
      query: () => ({ orgId, list: "invoices", partyTotals: true }),
      read: () => new Promise((resolve) => waiting.push(resolve)),
      onChange: () => {},
      schedule: () => () => {},
      rows: () => null,
      took: (_input, _filter, value) => took.push(value === null ? null : value.seq),
    });
    entries.start();
    entries.refresh();
    waiting[1]!(AsyncResult.success(page(1, 1, 1, 2)));
    await vi.waitFor(() => expect(took).toEqual([2]));
    // The older answer lands late: the list doesn't take it, so its figures go nowhere.
    waiting[0]!(AsyncResult.success(page(1, 1, 1, 1)));
    entries.refresh();
    const refused = new KinChatError({ reason: "not_allowed", message: "Not yours." });
    waiting[2]!(AsyncResult.failure(Cause.fail(refused)));
    await vi.waitFor(() => expect(took).toEqual([2, null]));
  });

  it("holds a quotes page through a task or invoice changing, and reads again for a quote", async () => {
    let rows = kinWorkRowsStart(7);
    const asked: Array<KinWorkListInput> = [];
    const quote = (n: number): KinRecord => ({ ...record(n), key: `QT-${n}` });
    const entries = createKinListEntries({
      initial: { text: "" },
      sameFilter: (a, b) => a.text === b.text,
      query: () => ({ orgId, list: "quotes", open: true }),
      read: (input) => {
        asked.push(input);
        return Promise.resolve(
          AsyncResult.success({ ...page(1, 2, 2, 7), records: [quote(1), quote(2)] }),
        );
      },
      onChange: () => {},
      schedule: () => () => {},
      rows: () => rows,
    });
    entries.start();
    await vi.waitFor(() => expect(entries.getState().seq).toBe(7));
    expect(asked).toHaveLength(1);

    rows = kinApplyWorkRow(
      rows,
      { _tag: "upsert", seq: 8, list: "work", record: kinCompactRecord(record(9)), fresh: true },
      orgId,
    );
    entries.changed(8);
    rows = kinApplyWorkRow(
      rows,
      {
        _tag: "upsert",
        seq: 9,
        list: "invoices",
        record: kinCompactRecord({ ...record(3), key: "INV-3" }),
      },
      orgId,
    );
    entries.changed(9);
    expect(asked).toHaveLength(1);
    expect(entries.getState()).toMatchObject({ seq: 9, total: 2 });

    rows = kinApplyWorkRow(
      rows,
      { _tag: "upsert", seq: 10, list: "quotes", record: kinCompactRecord(quote(1)) },
      orgId,
    );
    entries.changed(10);
    expect(asked).toHaveLength(2);
  });
});

describe("createKinPickerSearch", () => {
  // Only names and keys reach a picker; the rest of a row is the host's.
  const named = (names: ReadonlyArray<string>, more = false) =>
    AsyncResult.success({
      parties: names.map((name, index) => ({ key: KinRecordKey.make(`C-${index + 101}`), name })),
      total: names.length,
      nextCursor: more ? `o:${names.length}` : null,
      seq: 1,
      asOf: "2026-11-11T08:00:00.000Z",
    } as unknown as KinPartiesResult);
  function harness(
    answer: (input: KinPartiesInput) => AtomCommandResult<KinPartiesResult, unknown>,
  ) {
    const asked: Array<KinPartiesInput> = [];
    const timers: Array<() => void> = [];
    const settled: Array<() => void> = [];
    const search = createKinPickerSearch({
      orgId,
      kind: "clients",
      done: false,
      readClients: async (input) => {
        asked.push(input);
        return answer(input);
      },
      readProjects: (_input: KinProjectsInput) => {
        throw new Error("A client picker never reads projects.");
      },
      onChange: (state) => {
        if (!state.loading) settled.splice(0).forEach((resolve) => resolve());
      },
      schedule: (run) => {
        timers.push(run);
        return () => timers.splice(timers.indexOf(run), 1);
      },
    });
    // The host's answer has landed once the search stops loading.
    const pause = () => {
      const answered = new Promise<void>((resolve) => settled.push(resolve));
      timers.shift()?.();
      return answered;
    };
    return { search, asked, timers, pause };
  }
  const loaded = {
    open: [{ key: KinRecordKey.make("C-1"), title: "Invented Orbit Dental" }],
    done: [],
  };
  const view = (
    state: ReturnType<typeof harness>["search"],
    held: { key: KinRecordKey; title: string } | null,
  ) => kinPickerSearchView({ noun: "client", search: state.getState(), loaded, held });

  it("asks the host once typing pauses, with the words, and never with nothing typed", async () => {
    const h = harness(() => named(["Invented Kestrel Freight"]));
    expect(view(h.search, null).open).toEqual(loaded.open);
    h.search.type("k");
    h.search.type("ke");
    h.search.type("kestrel ");
    expect(h.asked).toEqual([]);
    expect(h.timers).toHaveLength(1);
    expect(h.search.getState().loading).toBe(true);
    await h.pause();
    expect(h.asked).toEqual([{ orgId, limit: KIN_PICKER_SEARCH_CAP, text: "kestrel" }]);
    expect(view(h.search, null)).toMatchObject({
      open: [{ key: "C-101", title: "Invented Kestrel Freight" }],
      loading: false,
      note: null,
    });
    h.search.type("");
    expect(h.timers).toHaveLength(0);
    expect(view(h.search, null).open).toEqual(loaded.open);
  });

  it("keeps the current value listed while its name matches, and says when nothing does", async () => {
    const held = { key: KinRecordKey.make("C-140"), title: "Invented Zephyr Kitchens" };
    const h = harness((input) =>
      named(input.text === "zephyr" ? [] : ["Invented Kestrel Freight"]),
    );
    expect(view(h.search, held).open.map((ref) => ref.key)).toEqual(["C-140", "C-1"]);
    h.search.type("zephyr");
    await h.pause();
    expect(view(h.search, held)).toMatchObject({ open: [held], note: null });
    h.search.type("nobody");
    await h.pause();
    expect(view(h.search, held)).toMatchObject({ open: [{ key: "C-101" }] });
    const empty = harness(() => named([]));
    empty.search.type("Nobody ");
    await empty.pause();
    expect(view(empty.search, held)).toMatchObject({
      open: [],
      note: KIN_PICKER_COPY.nothing("client", "Nobody"),
    });
    expect(KIN_PICKER_COPY.nothing("client", "Nobody")).toBe("No client named “Nobody”");
  });

  it("lists only what this viewer may pick, from the page held and the host's answer alike", async () => {
    const h = harness(() => named(["Invented Kestrel Freight", "Invented Kestrel Dental"]));
    const only = new Set(["C-102"]);
    const pick = () =>
      kinPickerSearchView({
        noun: "client",
        search: h.search.getState(),
        loaded,
        held: null,
        only,
      });
    expect(pick().open).toEqual([]);
    h.search.type("kestrel");
    await h.pause();
    expect(pick().open.map((ref) => ref.key)).toEqual(["C-102"]);
  });

  it("asks for more letters at the cap, and tries again after a failure", async () => {
    let fail = true;
    const h = harness(() =>
      fail
        ? AsyncResult.failure(
            Cause.fail(new KinChatError({ reason: "unavailable", message: "Down." })),
          )
        : named(
            Array.from({ length: KIN_PICKER_SEARCH_CAP }, (_, index) => `Invented ${index}`),
            true,
          ),
    );
    h.search.type("invented");
    await h.pause();
    expect(view(h.search, null)).toMatchObject({
      failure: { kind: "busy", retry: true },
      loading: false,
      note: null,
    });
    fail = false;
    await h.search.retry();
    expect(h.asked).toHaveLength(2);
    expect(view(h.search, null).note).toBe(KIN_PICKER_COPY.narrow);
  });

  it("follows its target: a picker reused for another host or company asks that one", async () => {
    const asked: Array<readonly [string, KinPartiesInput]> = [];
    const timers: Array<() => void> = [];
    const slot = createKinPickerSearchSlot((target) =>
      createKinPickerSearch({
        ...target,
        readClients: async (input) => {
          asked.push([target.environmentId, input]);
          return named(["Invented Kestrel Freight"]);
        },
        readProjects: () => {
          throw new Error("A client picker never reads projects.");
        },
        onChange: () => {},
        schedule: (run) => {
          timers.push(run);
          return () => timers.splice(timers.indexOf(run), 1);
        },
      }),
    );
    const other = KinOrgId.make("invented-other-org");
    const at = (environment: string, org: KinOrgId) =>
      slot({
        environmentId: EnvironmentId.make(environment),
        orgId: org,
        kind: "clients",
        done: false,
      });
    const first = at("env-a", orgId);
    expect(at("env-a", orgId)).toBe(first);
    const moved = at("env-a", other);
    expect(moved).not.toBe(first);
    expect(moved.getState().text).toBe("");
    moved.type("kestrel");
    timers.shift()?.();
    at("env-b", other).type("kestrel");
    timers.shift()?.();
    expect(asked.map(([environmentId, input]) => [environmentId, input.orgId])).toEqual([
      ["env-a", other],
      ["env-b", other],
    ]);
  });
});

describe("kinListShown", () => {
  it.each([
    ["rows held, offline", { seq: 4, loading: false, failed: null }, "offline", "rows"],
    [
      "nothing held, offline, the read pending",
      { seq: null, loading: true, failed: null },
      "offline",
      "offline",
    ],
    [
      "nothing held, offline, the read failed",
      { seq: null, loading: false, failed: "down" },
      "offline",
      "offline",
    ],
    [
      "nothing held, still connecting",
      { seq: null, loading: true, failed: null },
      "connecting",
      "loading",
    ],
    [
      "nothing held, connected, failed",
      { seq: null, loading: false, failed: "down" },
      "connected",
      "failed",
    ],
  ] as const)("%s", (_, state, link, shown) => {
    expect(kinListShown(state, link)).toBe(shown);
  });
});

describe("kinHeldAnswer and a held project's people", () => {
  it("reads only what a read already holds, and never starts one", () => {
    const registry = AtomRegistry.make();
    let reads = 0;
    const project = Atom.make(() => {
      reads += 1;
      return AsyncResult.success({
        name: "Bakery launch",
        owner: { _tag: "person" as const, personId: KinPersonId.make("meera") },
        members: [{ _tag: "agent" as const, agentId: KinAgentId.make("chief") }],
      });
    });
    expect(kinHeldAnswer(registry, project)).toBeNull();
    expect(reads).toBe(0);
    const unmount = registry.mount(project);
    const held = kinHeldAnswer(registry, project);
    expect(reads).toBe(1);
    expect(kinProjectSuggest(held).map((one) => [one.who._tag, one.line])).toEqual([
      ["person", "On Bakery launch"],
      ["agent", "On Bakery launch"],
    ]);
    unmount();
    expect(kinProjectSuggest(null)).toEqual([]);
  });
});

describe("kinPeoplePicker", () => {
  const person = (id: string, name: string, extra: Partial<KinWorkAssignee> = {}) => ({
    key: `person:${id}`,
    principal: { _tag: "person" as const, personId: KinPersonId.make(id) },
    name,
    avatar: { kind: "person" as const, seed: id },
    current: false,
    ...extra,
  });
  const agent = (id: string, name: string) => ({
    key: `agent:${id}`,
    principal: { _tag: "agent" as const, agentId: KinAgentId.make(id) },
    name,
    avatar: { kind: "agent" as const, agentId: KinAgentId.make(id), seed: id },
    current: false,
  });
  const choices = {
    leads: [agent("chief", "Chief of staff"), agent("finance", "Finance")],
    people: [
      person("rhea", "You"),
      person("zoya", "Zoya Sheikh"),
      person("arjun", "Arjun Rao"),
      person("meera", "Meera Iyer", { current: true }),
      person("dev", "Dev Malhotra"),
      person("aanya", "Aanya Desai", { invited: true }),
    ],
  };
  const picker = (query = "") =>
    kinPeoplePicker({
      choices,
      me: KinPersonId.make("rhea"),
      suggest: [
        { who: { _tag: "person", personId: KinPersonId.make("dev") }, line: "On Lumen Grove" },
        { who: { _tag: "person", personId: KinPersonId.make("meera") }, line: "On Lumen Grove" },
      ],
      agentLine: KIN_PEOPLE_PICKER.agentStarts,
      query,
    });
  const names = (rows: ReadonlyArray<{ readonly name: string }>) => rows.map((row) => row.name);

  it("suggests who has it, you, then the project's people; agents say what happens; the rest A to Z", () => {
    const view = picker();
    expect(view.suggested.map((row) => [row.name, row.line])).toEqual([
      ["Meera Iyer", "Has it"],
      ["You", null],
      ["Dev Malhotra", "On Lumen Grove"],
    ]);
    expect(view.agents.map((row) => row.line)).toEqual([
      KIN_PEOPLE_PICKER.agentStarts,
      KIN_PEOPLE_PICKER.agentStarts,
    ]);
    expect(names(view.everyone)).toEqual(["Aanya Desai", "Arjun Rao", "Zoya Sheikh"]);
    expect(view.everyone[0]?.line).toBe("Invited, hasn't joined yet");
    expect(view.everyoneTitle).toBe("Everyone else · 3");
    expect(view.groups.map((group) => group.title)).toEqual([
      "Suggested",
      "Agents",
      "Everyone else · 3",
    ]);
    expect(view.empty).toBeNull();
  });

  it("narrows every group by what is typed, and says when nobody matches", () => {
    const view = picker("ra");
    expect(names(view.suggested)).toEqual(["Meera Iyer", "Dev Malhotra"]);
    expect(names(view.everyone)).toEqual(["Arjun Rao"]);
    expect(names(picker("de").suggested)).toEqual(["Dev Malhotra"]);
    expect(names(picker("de").everyone)).toEqual(["Aanya Desai"]);
    expect(picker("zz").empty).toBe("No one named “zz”");
    // With nobody suggested the rest is just People.
    expect(picker("zoya").everyoneTitle).toBe("People");
    // Empty groups are left out.
    expect(picker("zoya").groups.map((group) => group.title)).toEqual(["People"]);
  });

  it("offers only what it is given, and New task's likely five skip the invited", () => {
    const withOnly = kinPeoplePicker({
      choices: { leads: [], people: [person("zoya", "Zoya Sheikh")] },
      me: KinPersonId.make("rhea"),
      agentLine: null,
      query: "",
    });
    expect(names(withOnly.suggested)).toEqual([]);
    expect(names(withOnly.everyone)).toEqual(["Zoya Sheikh"]);
    expect(names(kinPeoplePickerLikely(picker(), 5))).toEqual([
      "Meera Iyer",
      "You",
      "Dev Malhotra",
      "Chief of staff",
      "Finance",
    ]);
  });
});

// The re-check's pager probes (recheck-money-lists.md, finding 2).
describe("a list's pages and their figures", () => {
  function reviewPager() {
    const waiting: Array<(result: AtomCommandResult<KinWorkListResult, unknown>) => void> = [];
    const took: Array<[string, number | null]> = [];
    const entries = createKinListEntries({
      initial: { text: "" },
      sameFilter: (a, b) => a.text === b.text,
      query: (filter) => ({ orgId, list: "invoices", text: filter.text, partyTotals: true }),
      read: () => new Promise((resolve) => waiting.push(resolve)),
      onChange: () => {},
      schedule: () => () => {},
      rows: () => null,
      took: (_input, filter, value) => took.push([filter.text, value?.seq ?? null]),
    });
    const answer = (index: number, value: KinWorkListResult | null) =>
      waiting[index]!(
        value === null
          ? AsyncResult.failure(
              Cause.fail(new KinChatError({ reason: "not_allowed", message: "Not yours." })),
            )
          : AsyncResult.success(value),
      );
    const flush = async () => {
      for (let i = 0; i < 8; ++i) await Promise.resolve();
    };
    return { entries, answer, took, flush, waiting };
  }

  it("drops a success after a newer success, after refusal, and after a filter change", async () => {
    const { entries, answer, took, flush } = reviewPager();
    entries.start();
    entries.refresh();
    answer(1, page(2, 1, 1, 2));
    await flush();
    answer(0, page(1, 1, 1, 1));
    await flush();
    expect(took).toEqual([["", 2]]);
    entries.refresh();
    entries.refresh();
    answer(3, null);
    await flush();
    answer(2, page(1, 1, 1, 3));
    await flush();
    expect(took).toEqual([
      ["", 2],
      ["", null],
    ]);
    expect(entries.getState().records).toEqual([]);
    entries.refresh();
    entries.setFilter({ text: "only this client" });
    answer(5, page(2, 1, 1, 6));
    await flush();
    answer(4, page(1, 1, 1, 5));
    await flush();
    expect(took).toEqual([
      ["", 2],
      ["", null],
      ["only this client", 6],
    ]);
    expect(entries.getState().records.map((row) => row.key)).toEqual(["W-2"]);
  });

  it("a refused next page clears the held rows and their figures together", async () => {
    const { entries, answer, took, flush } = reviewPager();
    entries.start();
    answer(0, page(1, 50, 51, 1));
    await flush();
    const more = entries.loadMore();
    answer(1, null);
    await more;
    expect([took, entries.getState().records.length]).toEqual([
      [
        ["", 1],
        ["", null],
      ],
      0,
    ]);
  });

  it("a refresh over several pages publishes its figures only when its rows commit", async () => {
    const { entries, answer, took, flush, waiting } = reviewPager();
    entries.start();
    answer(0, page(1, 50, 51, 1));
    await flush();
    const more = entries.loadMore();
    answer(1, page(51, 1, 51, 1));
    await more;
    expect(entries.getState().seq).toBe(1);
    entries.refresh();
    answer(2, page(1, 50, 52, 2));
    await flush();
    expect(waiting).toHaveLength(4);
    expect([entries.getState().seq, took.at(-1)?.[1]]).toEqual([1, 1]);
  });
});
