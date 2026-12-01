import {
  KinListId,
  KinOrgId,
  KinRecordId,
  type KinListDefinition,
  type KinRecord,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { KIN_LIST_DEFAULT_FILTER, type KinListContext } from "./kinLists.ts";
import {
  kinListBeside,
  kinListBesideFor,
  kinListMonth,
  kinListTabs,
  kinMoneyListItems,
  kinMoneyListRow,
  kinMoneyListWorded,
} from "./kinMoneyLists.ts";

// Invented lists, people and amounts only.
const orgId = KinOrgId.make("org");
// @effect-diagnostics-next-line globalDate:off
const now = new Date("2026-11-12T10:00:00+05:30");
const context: KinListContext = {
  names: {
    people: new Map([["meera", "Meera Iyer"]]),
    agents: new Map(),
    me: null,
    zone: "Asia/Kolkata",
  },
  refs: new Map(),
  now,
};
const inr = (minor: number) => ({ minor, currency: "INR" });

const def = (list: string, patch: Partial<KinListDefinition> = {}): KinListDefinition => ({
  list: KinListId.make(list),
  name: list as KinListDefinition["name"],
  prefix: "X",
  builtIn: false,
  states: ["open", "done", "dropped"],
  stateLabels: {},
  defaultState: "open",
  categories: [],
  fields: [],
  sensitive: true,
  amount: true,
  currency: "INR",
  archivedAt: null,
  rev: 1,
  open: 0,
  ...patch,
});
const bank = def("bank_transactions", {
  stateLabels: { open: "Unexplained" as never, done: "Explained" as never },
});
const invoices = def("invoices", {
  states: ["open", "waiting", "done", "dropped"],
  stateLabels: { open: "Draft" as never, waiting: "Issued" as never, done: "Paid" as never },
});
const quotes = def("quotes", {
  states: ["open", "waiting", "done", "dropped"],
  stateLabels: { dropped: "Void" as never },
});
const expenses = def("expenses", {
  stateLabels: { open: "To pay" as never, done: "Paid" as never, dropped: "Void" as never },
});

const record = (patch: Partial<KinRecord>): KinRecord => ({
  recordId: KinRecordId.make(`rec-${patch.key ?? "1"}`),
  orgId,
  key: "X-1",
  title: "Invented entry" as KinRecord["title"],
  state: "open",
  waitingOn: null,
  owner: { _tag: "person", personId: "meera" as never },
  category: null,
  side: "ours",
  dueAt: null,
  dueAllDay: true,
  late: false,
  confirmed: true,
  sensitive: false,
  working: false,
  pullRequest: null,
  rev: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  closedAt: null,
  ...patch,
});
const line = (row: ReturnType<typeof kinMoneyListRow>) => [
  row.title,
  row.line,
  row.late,
  row.amount,
  row.look,
  row.opens,
];

describe("kinMoneyListRow", () => {
  it("says what a bank line was matched to, and opens that; an unexplained one opens itself", () => {
    const matched = record({
      key: "BNK-4",
      title: "Brightwater Foods" as never,
      state: "done",
      amount: inr(1_200_000),
      fields: { direction: "credit" },
    });
    expect(
      line(
        kinMoneyListRow(matched, bank, context, {
          match: {
            key: "BNK-4",
            to: [{ key: "INV-2", title: "Brightwater Foods: menu photography" as never }],
          },
        }),
      ),
    ).toEqual([
      "Brightwater Foods",
      "Matched to Brightwater Foods: menu photography",
      null,
      "+₹12,000.00",
      false,
      "INV-2",
    ]);
    const open = record({
      key: "BNK-5",
      title: "NEFT to M IYER" as never,
      amount: inr(1_850_000),
      fields: { direction: "debit" },
    });
    expect(line(kinMoneyListRow(open, bank, context))).toEqual([
      "NEFT to M IYER",
      "Unexplained",
      null,
      "−₹18,500.00",
      true,
      "BNK-5",
    ]);
    // Explained by a category alone: the category, opening the line itself.
    const fee = record({ key: "BNK-6", state: "done", listCategory: "charges" as never });
    expect(kinMoneyListRow(fee, bank, context)).toMatchObject({
      line: "Charges",
      opens: "BNK-6",
      closed: false,
    });
    expect(kinMoneyListRow({ ...fee, state: "dropped" }, bank, context)).toMatchObject({
      line: "Ignored",
      closed: true,
    });
  });

  it("signs a bank line by the host's own direction, and one of unknown direction not at all", () => {
    const out = record({ key: "BNK-7", amount: inr(10_000), fields: { direction: "Money out" } });
    const unknown = record({ key: "BNK-8", amount: inr(10_000) });
    expect([out, unknown].map((one) => kinMoneyListRow(one, bank, context).amount)).toEqual([
      "−₹100.00",
      "₹100.00",
    ]);
  });

  it("words the owner's own list the host marks as the bank register as the bank, whatever its name", () => {
    const adopted = def("owner_bank", { name: "Ledger" as never, bankRegister: true });
    const one = record({ key: "OB-1", amount: inr(10_000), fields: { direction: "debit" } });
    expect(kinMoneyListRow(one, adopted, context)).toMatchObject({
      line: "Unexplained",
      amount: "−₹100.00",
    });
    expect(kinMoneyListWorded(adopted)).toBe(true);
  });

  it("words an invoice by how late it is or when it falls due, the number last", () => {
    const late = record({
      key: "INV-3",
      title: "Kestrel Labs: brand refresh" as never,
      state: "waiting",
      late: true,
      dueAt: "2026-10-25T18:29:59.999Z",
      amount: inr(6_000_000),
      balance: inr(4_000_000),
      party: { recordId: KinRecordId.make("c1"), key: "C-1", title: "Kestrel Labs" as never },
    });
    expect(kinMoneyListRow(late, invoices, context)).toMatchObject({
      title: "Brand refresh",
      line: "Kestrel Labs · INV-3",
      late: "18 days late",
      amount: "₹60,000",
      owed: "₹40,000 still owed",
    });
    // Narrowed to the client, the row doesn't say it again.
    expect(kinMoneyListRow(late, invoices, context, { party: "C-1" }).line).toBe("INV-3");
    const soon = record({ key: "INV-4", state: "waiting", dueAt: "2026-11-17T18:29:59.999Z" });
    expect(kinMoneyListRow(soon, invoices, context).line).toBe("Due in 5 days · INV-4");
    // Paid on the day the host says it was paid, never the day that was typed in.
    const paid = record({ key: "INV-5", state: "done", closedAt: "2026-11-12T06:00:00.000Z" });
    const paidOn = { key: "INV-5", paidOn: "2026-11-03" };
    expect(kinMoneyListRow(paid, invoices, context, { days: paidOn }).line).toBe(
      "Paid Nov 3 · INV-5",
    );
    expect(kinMoneyListRow(paid, invoices, context).line).toBe("Paid · INV-5");
    // A credit note settled it with no payment: credited, never "Paid" on the credit's day.
    const credited = { key: "INV-5", credited: true as const };
    expect(kinMoneyListRow(paid, invoices, context, { days: credited }).line).toBe(
      "Credited · INV-5",
    );
    // Past its day but not owed as the host counts it: no red, only when it was due.
    const settled = record({ key: "INV-9", state: "waiting", dueAt: "2026-11-03T18:29:59.999Z" });
    expect(kinMoneyListRow(settled, invoices, context)).toMatchObject({
      line: "Was due Nov 3 · INV-9",
      late: null,
    });
    // Due by its client's terms, with no date of its own: late from the day the host gives.
    const terms = record({ key: "INV-7", state: "waiting", late: true });
    const due = { key: "INV-7", dueAt: "2026-11-07T06:00:00.000Z" };
    expect(kinMoneyListRow(terms, invoices, context, { days: due })).toMatchObject({
      line: "INV-7",
      late: "5 days late",
    });
    expect(kinMoneyListRow(record({ key: "INV-6" }), invoices, context).line).toBe("Draft · INV-6");
  });

  it("gives a waiting quote its days left, and says when it expired", () => {
    const waiting = (dueAt: string) => record({ key: "QT-1", state: "waiting", dueAt });
    expect(kinMoneyListRow(waiting("2026-11-15T18:29:59.999Z"), quotes, context).line).toBe(
      "3 days left · QT-1",
    );
    expect(kinMoneyListRow(waiting("2026-11-12T18:29:59.999Z"), quotes, context).line).toBe(
      "Last day today · QT-1",
    );
    // Sent with no day it is valid until: it says only that it was sent.
    expect(kinMoneyListRow(record({ key: "QT-1", state: "waiting" }), quotes, context).line).toBe(
      "Sent · QT-1",
    );
    expect(kinMoneyListRow(waiting("2026-11-10T18:29:59.999Z"), quotes, context)).toMatchObject({
      line: "QT-1",
      late: "Expired",
    });
  });

  it("says a partner's expense is to be repaid until it is, and when one to pay is late", () => {
    const owed = record({
      key: "EXP-2",
      state: "done",
      listCategory: "meals" as never,
      amount: inr(650_000),
      fields: { fundedBy: "person:meera" },
    });
    expect(line(kinMoneyListRow(owed, expenses, context))).toEqual([
      "Invented entry",
      "Meals · Meera Iyer to be repaid · EXP-2",
      null,
      "₹6,500",
      true,
      "EXP-2",
    ]);
    const repaid = { ...owed, fields: { fundedBy: "person:meera", reimbursement: "repaid" } };
    expect(kinMoneyListRow(repaid, expenses, context)).toMatchObject({
      line: "Meals · EXP-2",
      look: false,
    });
    // A refund a partner received is the company's money they hold: worded as Money's home words it.
    const refund = record({
      key: "EXP-5",
      state: "done",
      amount: inr(-500_000),
      fields: { fundedBy: "person:meera", reimbursement: "owed" },
    });
    expect(kinMoneyListRow(refund, expenses, context)).toMatchObject({
      line: "Refund received personally by Meera Iyer · EXP-5",
      look: true,
    });
    // A foreign amount keeps its own figure, with the owner's estimate beside it.
    const usd = record({ key: "EXP-4", state: "done", amount: { minor: 9_800, currency: "USD" } });
    const rates = { home: "INR", rates: [{ currency: "USD", rate: "84.25", asOf: "2026-11-10" }] };
    expect(kinMoneyListRow(usd, expenses, context, { rates })).toMatchObject({
      amount: "$98",
      about: "about ₹8,257",
    });
    expect(kinMoneyListRow(usd, expenses, context).about).toBeNull();
    // Nobody set a rate: the host's reference rate still gives the row its "about".
    const reference = { home: "INR", rates: [], reference: rates.rates };
    expect(kinMoneyListRow(usd, expenses, context, { rates: reference }).about).toBe(
      "about ₹8,257",
    );
    const toPay = record({ key: "EXP-3", late: true, dueAt: "2026-11-10T18:29:59.999Z" });
    expect(kinMoneyListRow(toPay, expenses, context)).toMatchObject({
      line: "To pay · EXP-3",
      late: "2 days late",
    });
  });
});

describe("kinListMonth", () => {
  it("is the company's month, or the one the host counted, never the phone's", () => {
    // 22:00 UTC on November 30 is December in India, whatever zone the phone is in.
    // @effect-diagnostics-next-line globalDate:off
    const late = { ...context, now: new Date("2026-11-30T22:00:00Z") };
    const november = { all: 1, states: [], late: 0, thisMonth: 1, month: "2026-11" };
    expect(kinListMonth(null, late)).toBe("2026-12");
    // A count held from before the company's midnight doesn't make November this month.
    expect(kinListMonth(november, late)).toBe("2026-12");
    // With no zone to tell, the month the host counted, not the phone's.
    const unzoned = { ...late, names: { ...late.names, zone: null } };
    expect(kinListMonth(november, unzoned)).toBe("2026-11");
  });
});

describe("kinListTabs", () => {
  it("puts the host's count on each tab, this month's on Expenses' month tab", () => {
    const counts = {
      all: 60,
      states: [
        { state: "open" as const, count: 4 },
        { state: "done" as const, count: 50 },
        { state: "dropped" as const, count: 6 },
      ],
      late: 2,
      thisMonth: 12,
    };
    expect(
      kinListTabs(expenses, KIN_LIST_DEFAULT_FILTER, "2026-11", counts).map((tab) => [
        tab.label,
        tab.count,
      ]),
    ).toEqual([
      ["To pay", "4"],
      ["November", "12"],
      ["All", "60"],
    ]);
    // An older host sends none: the tabs stand without counts.
    expect(
      kinListTabs(bank, KIN_LIST_DEFAULT_FILTER, "2026-11", null).map((tab) => tab.count),
    ).toEqual([null, null, null, null]);
  });
});

describe("kinMoneyListItems", () => {
  const items = (
    input: Partial<Parameters<typeof kinMoneyListItems>[0]> & { def: KinListDefinition },
  ) =>
    kinMoneyListItems({
      records: [],
      context,
      filter: KIN_LIST_DEFAULT_FILTER,
      matched: new Map(),
      parties: null,
      flat: false,
      total: null,
      dayOrdered: true,
      ...input,
    }).map((item) =>
      item.kind === "day" || item.kind === "every"
        ? `${item.kind}: ${item.label}`
        : item.kind === "row"
          ? `row: ${item.row.key}`
          : `owing: ${item.owing.title} ${item.owing.line} ${item.owing.late}`,
    );

  it("puts bank lines under their day, as the host pages them", () => {
    const at = (key: string, day: string) =>
      record({ key, state: "done", dateAt: `${day}T06:00:00.000Z` });
    expect(
      items({
        def: bank,
        records: [
          at("BNK-3", "2026-11-12"),
          at("BNK-2", "2026-11-11"),
          at("BNK-1", "2026-11-11"),
          at("BNK-0", "2026-11-03"),
        ],
      }),
    ).toEqual([
      "day: Today",
      "row: BNK-3",
      "day: Yesterday",
      "row: BNK-2",
      "row: BNK-1",
      expect.stringMatching(/^day: .*Nov 3/),
      "row: BNK-0",
    ]);
    // An older host pages open lines first: no day headings over rows out of day order.
    expect(items({ def: bank, dayOrdered: false, records: [at("BNK-3", "2026-11-12")] })).toEqual([
      "row: BNK-3",
    ]);
  });

  it("opens invoices on their clients, and on the rows once one is picked or words are typed", () => {
    const parties = [
      { party: null, count: 5, owed: [], overdue: [] },
      {
        party: { key: "C-1", title: "Kestrel Labs" as never },
        count: 5,
        owed: [inr(10_720_000)],
        overdue: [inr(6_000_000)],
      },
    ];
    const records = [record({ key: "INV-1", state: "waiting" })];
    expect(items({ def: invoices, parties, records, total: 6 })).toEqual([
      "owing: Kestrel Labs 5 invoices ₹60,000 overdue",
      "owing: No client 5 invoices null",
      "every: Every invoice · 6",
    ]);
    // Past the clients the host lists, it says how many more there are.
    expect(items({ def: invoices, parties, records, total: 60, omitted: 3 }).slice(-2)).toEqual([
      "every: 3 more clients",
      "every: Every invoice · 60",
    ]);
    expect(items({ def: invoices, parties, records, flat: true })).toEqual(["row: INV-1"]);
    expect(
      items({
        def: invoices,
        parties,
        records,
        filter: { ...KIN_LIST_DEFAULT_FILTER, text: "lab" },
      }),
    ).toEqual(["row: INV-1"]);
    // An older host sends no clients: the rows, as before.
    expect(items({ def: invoices, records })).toEqual(["row: INV-1"]);
  });
});

describe("kinListBeside", () => {
  it("keeps bank matches across pages, starts again on a new filter, and counts across tabs", () => {
    const match = (key: string) => ({
      key,
      to: [{ key: `INV-${key}`, title: "Invented" as never }],
    });
    const counts = { all: 3, states: [], late: 0 };
    const first = kinListBeside(
      null,
      KIN_LIST_DEFAULT_FILTER,
      {},
      {
        stateCounts: counts,
        matched: [match("1")],
      },
    );
    const second = kinListBeside(
      first,
      KIN_LIST_DEFAULT_FILTER,
      { cursor: "o:50:1" },
      {
        matched: [match("2")],
      },
    );
    expect([...second.matched.keys()]).toEqual(["1", "2"]);
    expect(second.counts).toBe(counts);
    // Another tab: its rows start again, while the counts still speak for every tab.
    const unexplained = { ...KIN_LIST_DEFAULT_FILTER, show: "open" as const };
    expect(kinListBesideFor(second, unexplained)).toMatchObject({ counts, parties: null });
    expect(kinListBesideFor(second, unexplained).matched.size).toBe(0);
    // Other words are another list: no count carries over.
    const searched = { ...KIN_LIST_DEFAULT_FILTER, text: "swiggy" };
    expect(kinListBesideFor(second, searched).counts).toBeNull();
  });
});

// The re-check's probes (recheck-money-lists.md), one per finding.
describe("Money's list rows, second review", () => {
  it("bank debit, credit, unknown, posted reversal and partner refund", () => {
    const amounts = ["Money out", "Money in", "Unlisted", "credit"].map(
      (direction) =>
        kinMoneyListRow(record({ amount: inr(10_000), fields: { direction } }), bank, context)
          .amount,
    );
    expect(amounts).toEqual(["−₹100.00", "+₹100.00", "₹100.00", "+₹100.00"]);
    const refund = record({
      key: "EXP-5",
      state: "done",
      amount: inr(-10_000),
      fields: { fundedBy: "person:meera", reimbursement: "owed" },
    });
    expect(kinMoneyListRow(refund, expenses, context).line).toBe(
      "Refund received personally by Meera Iyer · EXP-5",
    );
  });

  it("an invoice already overdue earlier today does not read Due today", () => {
    const invoice = record({
      key: "INV-8",
      state: "waiting",
      late: true,
      amount: inr(10_000),
      dueAt: "2026-11-12T01:00:00.000Z",
    });
    const row = kinMoneyListRow(invoice, invoices, context);
    expect([row.late !== null, row.line.startsWith("Due today")]).toEqual([true, false]);
  });

  it("the month shortcut is the company's current month, not a held answer's", () => {
    // @effect-diagnostics-next-line globalDate:off
    const local = { ...context, now: new Date("2026-11-30T22:00:00Z") };
    const all = KIN_LIST_DEFAULT_FILTER;
    const nov = kinListBeside(
      null,
      all,
      {},
      { stateCounts: { all: 1, states: [], late: 0, month: "2026-11", thisMonth: 1 } },
    );
    const decMonth = kinListMonth(kinListBesideFor(nov, all).counts, local);
    const monthChip = kinListTabs(expenses, all, decMonth, kinListBesideFor(nov, all).counts).find(
      (chip) => chip.id === "month",
    )!;
    // November's count is no count of December's tab.
    expect([monthChip.label, monthChip.filter.spent?.from, monthChip.count]).toEqual([
      "December",
      "2026-12-01",
      null,
    ]);
  });

  it("an accepted empty first page clears tab counts its host did not return", () => {
    const filter = KIN_LIST_DEFAULT_FILTER;
    const before = kinListBeside(
      null,
      filter,
      {},
      { stateCounts: { all: 8, states: [], late: 5 } },
    );
    const emptyPage = kinListBeside(before, filter, {}, {});
    expect(kinListBesideFor(emptyPage, filter).counts).toBeNull();
  });
});
