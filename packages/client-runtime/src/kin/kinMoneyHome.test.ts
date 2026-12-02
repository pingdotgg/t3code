// @effect-diagnostics globalDate:off - Fixtures build days relative to a fixed clock.
import {
  type KinCash,
  type KinMoneySummary,
  type KinNamedFigure,
  type KinOutlook,
  KinPersonId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  kinBankDetail,
  kinBankHero,
  kinFigureEntries,
  kinNextDaysLine,
  kinNoOwnRatesLine,
  kinOwedRows,
  kinPartnerRows,
  kinRatesLine,
  kinRecentView,
  kinToLookLine,
} from "./kinMoneyHome.ts";

// 1 Dec 2026, 15:00 in Kolkata.
const now = new Date("2026-12-01T09:30:00.000Z");
const inr = (minor: number) => ({ minor, currency: "INR" });
const eur = (minor: number) => ({ minor, currency: "EUR" });

const base: KinCash = {
  asOf: "2026-12-01T09:30:00.000Z",
  today: "2026-12-01",
  timeZone: "Asia/Kolkata",
  known: true,
  accounts: [
    {
      label: "HDFC Account ••4821",
      kind: "account",
      balance: inr(39_612_000),
      on: "2026-10-31",
      ageDays: 31,
      stale: true,
      check: "adds_up",
      cannotTellApart: false,
      newerRead: null,
      alert: { balance: inr(48_231_050), at: "2026-12-01T08:50:00.000Z" },
    },
  ],
  notOfRecord: [],
  byCurrency: [
    {
      currency: "INR",
      accounts: 1,
      total: inr(39_612_000),
      since: "2026-10-31",
      sameDay: true,
      stale: true,
      receivedSince: inr(1_200_000),
      spentSince: inr(0),
      estimate: inr(40_812_000),
    },
  ],
};

const balance = (over: Partial<KinNamedFigure> = {}): KinNamedFigure => ({
  name: "cash.balance",
  label: "HDFC Account ••4821",
  values: [inr(48_231_050)],
  asOf: "2026-12-01T08:50:00.000Z",
  basis: "bank",
  source: "bank alert",
  parts: [{ label: "HDFC Account ••4821", values: [inr(48_231_050)] }],
  ...over,
});
const moved: KinNamedFigure = {
  name: "cash.moved_since",
  label: "Recorded in Avalon Flow since 1 Dec",
  values: [inr(1_200_000)],
  asOf: base.asOf,
  basis: "recorded",
  source: "recorded in Avalon Flow",
  parts: [
    { label: "Money in", values: [inr(1_200_000)] },
    { label: "Money out", values: [inr(0)] },
  ],
  behind: { _tag: "entries", keys: ["INV-0405"], more: 0 },
};
const withFigures = (figures: ReadonlyArray<KinNamedFigure>): KinCash => ({ ...base, figures });

describe("kinBankHero", () => {
  it("shows the bank's own figure with its account, source and time, and what moved beside it", () => {
    expect(kinBankHero(withFigures([balance(), moved]), now)).toEqual({
      state: "read",
      figures: [
        {
          id: "INR",
          amount: "₹4,82,310.50",
          basis: "bank",
          large: true,
          source: "HDFC Account ••4821 · bank alert, today 2:20 PM",
          since: "Since then: ₹12,000 in, recorded in Avalon Flow",
        },
      ],
    });
  });

  it("words a positive expense movement as refunded, not out", () => {
    const cashWithExpense = (minor: number) =>
      withFigures([
        balance(),
        {
          ...moved,
          values: [inr(minor)],
          parts: [
            { label: "Money in", values: [inr(0)] },
            { label: "Money out", values: [inr(minor)] },
          ],
        },
      ]);
    const refund = cashWithExpense(10_000);
    expect(kinBankHero(refund, now)).toMatchObject({
      figures: [{ since: "Since then: ₹100 refunded, recorded in Avalon Flow" }],
    });
    expect(kinBankDetail(refund, now).recorded[0]?.rows[0]).toMatchObject({
      label: "Refunded",
      amount: "+₹100.00",
    });
    expect(kinBankHero(cashWithExpense(-10_000), now)).toMatchObject({
      figures: [{ since: "Since then: ₹100 out, recorded in Avalon Flow" }],
    });
  });

  it("gives an estimate only where the host names one, and says what it is made of", () => {
    const stale = balance({
      values: [inr(39_612_000)],
      source: "statement",
      asOf: "2026-10-31T18:29:59.999Z",
    });
    const estimate: KinNamedFigure = {
      name: "cash.estimate",
      label: "Estimated now",
      values: [inr(40_812_000)],
      asOf: base.asOf,
      basis: "estimate",
      tone: "look",
    };
    const figure = kinBankHero(withFigures([stale, moved, estimate]), now);
    expect(figure.state === "read" && figure.figures[0]).toMatchObject({
      amount: "about ₹4,08,120",
      basis: "estimate",
      source: "The bank said ₹3,96,120.00 on Oct 31. Since then Avalon Flow recorded ₹12,000 in.",
      since: null,
    });
    // The same statement with no estimate from the host stays the bank's figure, labelled so.
    const plain = kinBankHero(withFigures([stale]), now);
    expect(plain.state === "read" && plain.figures[0]).toMatchObject({
      amount: "₹3,96,120.00",
      basis: "bank",
      source: "HDFC Account ••4821 · statement, Oct 31",
      since: null,
    });
  });

  it("totals two accounts as the host did, and gives no total when they can't be told apart", () => {
    const two = balance({
      label: "2 INR accounts",
      source: "bank",
      asOf: "2026-11-30T18:29:59.999Z",
      parts: [
        { label: "HDFC Account ••4821", values: [inr(48_231_050)] },
        { label: "ICICI Account ••1100", values: [inr(100_000)] },
      ],
      values: [inr(48_331_050)],
    });
    const shown = kinBankHero(withFigures([two]), now);
    expect(shown.state === "read" && shown.figures[0]?.source).toBe("2 accounts · as of yesterday");
    const withheld = balance({
      label: "INR accounts",
      values: [],
      asOf: null,
      line: "No total: Avalon Flow can't tell whether ICICI ••1100 is an account a statement already has",
      tone: "look",
    });
    expect(kinBankHero(withFigures([withheld]), now)).toMatchObject({
      state: "read",
      figures: [{ amount: null, basis: "withheld", source: withheld.line }],
    });
  });

  it("puts the home currency first and never adds currencies together", () => {
    const euro = balance({
      label: "Wise ••7000",
      values: [eur(480_000)],
      parts: [{ label: "Wise ••7000", values: [eur(480_000)] }],
    });
    const hero = kinBankHero(withFigures([euro, balance()]), now, "INR");
    expect(hero.state === "read" && hero.figures.map((one) => [one.id, one.amount])).toEqual([
      ["INR", "₹4,82,310.50"],
      ["EUR", "€4,800.00"],
    ]);
  });

  it("drops a size for a figure too long for the hero at 360, never cutting it", () => {
    const big = kinBankHero(withFigures([balance({ values: [inr(1_234_567_890_050)] })]), now);
    expect(big.state === "read" && big.figures[0]).toMatchObject({
      amount: "₹12,34,56,78,900.50",
      large: false,
    });
  });

  it("says Not read yet with nothing from the bank, and no estimate", () => {
    const none: KinCash = { ...base, known: false, accounts: [], byCurrency: [], figures: [] };
    expect(kinBankHero(none, now)).toEqual({ state: "notRead" });
    // Partner figures alone are not a bank reading.
    expect(
      kinBankHero(
        { ...none, figures: [{ ...moved, name: "partners.owed", label: "Meera Iyer" }] },
        now,
      ),
    ).toEqual({ state: "notRead" });
  });

  it("works from an older host that names no figure", () => {
    // One account with an alert: that alert, with what was recorded since the statement's day.
    expect(kinBankHero(base, now)).toEqual({
      state: "read",
      figures: [
        {
          id: "INR",
          amount: "₹4,82,310.50",
          basis: "bank",
          large: true,
          source: "HDFC Account ••4821 · bank alert, today 2:20 PM",
          since: "Since Oct 31: ₹12,000 in, recorded in Avalon Flow",
        },
      ],
    });
    // No alert, a stale statement: the host's estimate, labelled.
    const stale = { ...base, accounts: [{ ...base.accounts[0]!, alert: undefined }] };
    expect(kinBankHero(stale, now)).toMatchObject({
      figures: [{ amount: "about ₹4,08,120", basis: "estimate" }],
    });
    // A fresh statement shows the bank's figure and no estimate, even where one is computed.
    const fresh = { ...stale, byCurrency: [{ ...base.byCurrency[0]!, stale: false }] };
    expect(kinBankHero(fresh, now)).toMatchObject({
      figures: [
        {
          amount: "₹3,96,120.00",
          basis: "bank",
          source: "HDFC Account ••4821 · statement, Oct 31",
        },
      ],
    });
    // Accounts known only from alerts each stand alone.
    const alerts: KinCash = {
      ...base,
      known: false,
      accounts: [],
      byCurrency: [],
      alertAccounts: [{ label: "SBI ••2200", alert: { balance: inr(5_000), at: base.asOf } }],
    };
    expect(kinBankHero(alerts, now)).toMatchObject({
      figures: [{ amount: "₹50.00", source: "SBI ••2200 · bank alert, today 3:00 PM" }],
    });
  });
});

describe("kinBankDetail", () => {
  it("turns each Why sentence into a row with its own figure", () => {
    const cash: KinCash = {
      ...withFigures([balance(), moved]),
      accounts: [
        {
          ...base.accounts[0]!,
          newerRead: { balance: inr(47_000_000), on: "2026-11-30", standing: "not yet confirmed" },
        },
      ],
    };
    const detail = kinBankDetail(cash, now);
    expect(detail.accounts[0]?.rows.map((row) => [row.label, row.line, row.amount])).toEqual([
      ["Bank alert", "Today 2:20 PM", "₹4,82,310.50"],
      ["Last statement you confirmed", "Closed Oct 31", "₹3,96,120.00"],
    ]);
    // An older host gives the keys alone: the row is the key, as before.
    expect(detail.recorded[0]?.rows.map((row) => [row.label, row.amount, row.key])).toEqual([
      ["Money in", "+₹12,000.00", null],
      ["INV-0405", null, "INV-0405"],
    ]);
    expect(detail.notCounted).toMatchObject([
      {
        label: "HDFC Account ••4821 · Statement to Nov 30",
        line: "Read, waiting for you to confirm",
        look: true,
      },
    ]);
  });

  it("names each entry recorded since by what it was, its day and amount, the key quiet", () => {
    const words: KinNamedFigure = {
      ...moved,
      behind: {
        _tag: "entries",
        keys: ["INV-0405", "EXP-7"],
        more: 3,
        rows: [
          {
            key: "INV-0405",
            title: "Brightwater Foods: menu photography",
            day: "2026-12-01",
            money: inr(1_200_000),
          },
          { key: "EXP-7", title: "Cloud hosting", day: "2026-11-28", money: inr(-320_000) },
        ],
      },
    };
    const rows = kinBankDetail(withFigures([balance(), words]), now).recorded[0]?.rows ?? [];
    expect(rows.map((row) => [row.label, row.line, row.amount, row.key])).toEqual([
      ["Money in", null, "+₹12,000.00", null],
      ["Brightwater Foods: menu photography", "Today · INV-0405", "+₹12,000.00", "INV-0405"],
      ["Cloud hosting", "Nov 28 · EXP-7", "−₹3,200.00", "EXP-7"],
      ["3 more", null, null, null],
    ]);
  });

  it("says a stale statement's age and an account it can't tell apart", () => {
    const cash: KinCash = {
      ...base,
      accounts: [{ ...base.accounts[0]!, alert: undefined, cannotTellApart: true }],
    };
    const rows = kinBankDetail(cash, now).accounts[0]?.rows ?? [];
    expect(rows.map((row) => [row.label, row.line, row.look])).toEqual([
      ["Last statement you confirmed", "Closed Oct 31 · 31 days old", true],
      ["Looks like another account", "Send the missing month's statement so the two link up", true],
    ]);
  });
});

describe("kinRecentView", () => {
  it("shows the bank's newest lines with their state, and All opens the bank's list", () => {
    const cash = withFigures([balance({ behind: { _tag: "list", list: "bank" } })]);
    const view = kinRecentView(
      {
        ...cash,
        recent: [
          {
            key: "BT-9",
            title: "Brightwater Foods",
            line: "Invoices · INV-0405",
            money: inr(1_200_000),
            day: "2026-12-01",
            state: "explained",
          },
          {
            key: "BT-8",
            title: "NEFT to M IYER",
            line: "HDFC ••4821",
            money: inr(-1_850_000),
            day: "2026-11-30",
            state: "unexplained",
          },
        ],
      },
      now,
    );
    expect(view).toMatchObject({
      title: "Recent",
      rows: [
        {
          title: "Brightwater Foods",
          line: "Invoices · INV-0405 · Today",
          look: false,
          amount: "+₹12,000.00",
        },
        {
          title: "NEFT to M IYER",
          line: "Unexplained · Yesterday",
          look: true,
          amount: "−₹18,500.00",
        },
      ],
      all: { list: "bank" },
    });
  });

  it("falls back to what Kin recorded when the bank has no lines, and is absent with none", () => {
    const view = kinRecentView(
      {
        ...base,
        recent: [
          {
            key: "INV-0405",
            title: "Brightwater Foods",
            line: "Invoices",
            money: inr(1_200_000),
            day: "2026-12-01",
            state: "recorded",
          },
        ],
      },
      now,
    );
    expect(view).toMatchObject({ title: "Recorded in Avalon Flow", all: null });
    expect(kinRecentView(base, now)).toBeNull();
  });
});

describe("kinPartnerRows", () => {
  it("names who is owed and who holds company money, each with its entries", () => {
    const rows = kinPartnerRows(
      withFigures([
        balance(),
        {
          name: "partners.owed",
          label: "Meera Iyer",
          values: [inr(1_850_000)],
          asOf: base.asOf,
          basis: "recorded",
          line: "6 expenses paid personally, since 2 Oct",
          behind: { _tag: "entries", keys: ["EXP-1", "EXP-2"], more: 4 },
        },
        {
          name: "partners.holds",
          label: "Dev Malhotra",
          values: [inr(-600_000)],
          asOf: base.asOf,
          basis: "recorded",
          line: "holds ₹6,000: a refund received personally",
          behind: { _tag: "entries", keys: ["EXP-3"], more: 0 },
        },
      ]),
    );
    expect(rows.map(({ title, line, amounts }) => ({ title, line, amounts }))).toEqual([
      {
        title: "Meera Iyer is owed",
        line: "6 expenses paid personally, since 2 Oct",
        amounts: ["₹18,500"],
      },
      { title: "Dev Malhotra holds", line: "A refund received personally", amounts: ["₹6,000"] },
    ]);
    expect(kinPartnerRows(base)).toEqual([]);
  });
});

describe("kinFigureEntries", () => {
  const owed = (behind: KinNamedFigure["behind"]): KinCash =>
    withFigures([
      {
        name: "partners.owed",
        label: "Meera Iyer",
        values: [inr(1_250_000)],
        asOf: base.asOf,
        basis: "recorded",
        line: "2 expenses paid personally, since Nov 20",
        behind,
      },
    ]);

  it("opens the right entries for same-named partners on both current and older hosts", () => {
    const person = (minor: number, key: string): KinNamedFigure => ({
      name: "partners.owed",
      label: "Alex",
      values: [inr(minor)],
      asOf: base.asOf,
      basis: "recorded",
      behind: { _tag: "entries", keys: [key], more: 0 },
    });
    for (const hasPersonId of [true, false]) {
      const withId = (figure: KinNamedFigure, id: string) =>
        hasPersonId ? { ...figure, partnerPersonId: KinPersonId.make(id) } : figure;
      const a = withId(person(700, "EXP-1"), "alex-a");
      const b = withId(person(1200, "EXP-2"), "alex-b");
      const [one, two] = kinPartnerRows(withFigures([a, b]));
      const key = hasPersonId ? "EXP-3" : "EXP-2";
      const updated = withFigures([withId(person(1200, key), "alex-b"), a]);
      expect(kinFigureEntries(updated, one!.figure, now)).toMatchObject({
        amounts: ["₹7"],
        rows: [{ key: "EXP-1" }],
      });
      expect(kinFigureEntries(updated, two!.figure, now)).toMatchObject({
        amounts: ["₹12"],
        rows: [{ key }],
      });
      expect(kinFigureEntries(withFigures([a]), two!.figure, now)).toBeNull();
    }
  });

  it("puts the partner's total at the top and words each entry, never a bare key", () => {
    const cash = owed({
      _tag: "entries",
      keys: ["EXP-2", "EXP-4"],
      more: 0,
      rows: [
        { key: "EXP-2", title: "Studio lights", day: "2026-11-20", money: inr(1_850_000) },
        { key: "EXP-4", title: "Returned tripod", day: "2026-11-30", money: inr(-600_000) },
      ],
    });
    const page = kinFigureEntries(cash, kinPartnerRows(cash)[0]!.figure, now);
    expect(page).toMatchObject({
      title: "Meera Iyer is owed",
      amounts: ["₹12,500"],
      line: "2 expenses paid personally, since Nov 20",
    });
    expect(page?.rows.map((row) => [row.label, row.line, row.amount, row.key])).toEqual([
      ["Studio lights", "Paid personally · Nov 20 · EXP-2", "₹18,500.00", "EXP-2"],
      ["Returned tripod", "Refund received personally · Yesterday · EXP-4", "₹6,000.00", "EXP-4"],
    ]);
  });

  it("falls back to the keys from an older host, and is null once the figure is gone", () => {
    const old = owed({ _tag: "entries", keys: ["EXP-2"], more: 1 });
    const route = kinPartnerRows(old)[0]!.figure;
    expect(kinFigureEntries(old, route, now)?.rows.map((row) => [row.label, row.key])).toEqual([
      ["EXP-2", "EXP-2"],
      ["1 more", null],
    ]);
    const holds = withFigures(
      (old.figures ?? []).map((figure) => ({ ...figure, name: "partners.holds" })),
    );
    expect(kinFigureEntries(holds, route, now)).toBeNull();
  });
});

const summary = (over: Partial<KinMoneySummary> = {}): KinMoneySummary => ({
  asOf: base.asOf,
  timeZone: "Asia/Kolkata",
  thisMonth: "2026-12",
  lastMonth: "2026-11",
  financialYear: "FY2026-27",
  owed: {
    total: [inr(21_000_000), eur(480_000)],
    overdue: [inr(6_000_000)],
    invoices: 5,
    overdueInvoices: 1,
    byClient: [],
  },
  toPay: {
    total: [inr(4_230_000)],
    dueSoon: [inr(500_000)],
    bills: 3,
    dueSoonBills: 1,
    lateBills: 0,
  },
  received: { thisMonth: [], lastMonth: [] },
  receivedThisFinancialYear: [],
  spent: { thisMonth: { total: [], byCategory: [] }, lastMonth: { total: [], byCategory: [] } },
  spentThisFinancialYear: [],
  upcoming: [],
  upcomingTotal: 0,
  series: [],
  ...over,
});

const lists = ["invoices", "expenses"].map(
  (list) => ({ list, name: list, builtIn: true, states: [] }) as never,
);

describe("kinOwedRows", () => {
  it("puts overdue inside Clients owe you and counts bills due this week", () => {
    expect(kinOwedRows(summary(), lists, true)).toMatchObject([
      {
        id: "clients",
        amounts: ["₹2,10,000", "€4,800"],
        line: "5 invoices",
        late: "₹60,000 overdue",
        about: null,
        open: { list: "invoices", filter: { show: "waiting" } },
      },
      { id: "you", amounts: ["₹42,300"], line: "3 bills · 1 due this week", late: null },
    ]);
  });

  it("is empty with nothing owed either way, and leaves clients out while invoices are off", () => {
    const { toPay: _, ...noBills } = summary({
      owed: { total: [], overdue: [], invoices: 0, overdueInvoices: 0, byClient: [] },
    });
    expect(kinOwedRows(noBills, lists, true)).toEqual([]);
    expect(kinOwedRows(summary(), lists, false).map((row) => row.id)).toEqual(["you"]);
  });
});

describe("folds", () => {
  const outlook = (expectedIn: KinOutlook["expectedIn"], expectedOut: KinOutlook["expectedOut"]) =>
    ({ expectedIn, expectedOut }) as KinOutlook;

  it("says the next 30 days in one line", () => {
    expect(kinNextDaysLine(outlook([inr(18_000_000)], [inr(11_450_000)]))).toBe(
      "₹1,80,000 in · ₹1,14,500 out",
    );
    expect(kinNextDaysLine(outlook([], [inr(3_890_000)]))).toBe("Nothing due in · ₹38,900 out");
    expect(kinNextDaysLine(outlook([], []))).toBe("Nothing due in, nothing due out");
  });

  it("counts what there is to look at, and is absent with nothing", () => {
    const suggested = summary({
      suggestedLists: [{ list: "expenses", listName: "Expenses", count: 2 }],
    });
    expect(kinToLookLine(suggested, 1)).toBe("2 suggested entries to keep · 1 thing to look at");
    expect(kinToLookLine(summary(), 0)).toBeNull();
  });
});

describe("kinRatesLine", () => {
  const zone = "Asia/Kolkata";
  const fetched = (lastSuccessAt: string | null, failingSince: string | null = null) => ({
    rates: [],
    autoRates: true,
    rateFetch: { lastDay: lastSuccessAt?.slice(0, 10) ?? null, lastSuccessAt, failingSince },
  });

  it("says the reference rates Kin uses and when it fetched them, never asking for a rate", () => {
    expect(kinRatesLine(fetched("2026-12-01T09:00:00.000Z"), now, zone)).toBe(
      "ECB reference rates, updated today",
    );
    expect(kinRatesLine(fetched("2026-11-27T15:10:00.000Z"), now, zone)).toBe(
      "ECB reference rates, updated Nov 27",
    );
    expect(
      kinRatesLine(
        {
          ...fetched("2026-11-30T15:10:00.000Z", "2026-12-01T15:10:00.000Z"),
          rates: [{ currency: "USD", rate: "84.25", asOf: "2026-11-01" }],
        },
        now,
        zone,
      ),
    ).toBe(
      "ECB reference rates, updated yesterday · the last fetch failed, Avalon Flow tries again each day · your own for USD",
    );
  });

  it("says plainly when the host never fetched, and what happens next", () => {
    expect(kinRatesLine({ rates: [], autoRates: true }, now, zone)).toBe(
      "Not fetched yet. Avalon Flow fetches the ECB's rates each day and uses them once it has them",
    );
    expect(kinRatesLine(fetched(null, "2026-12-01T15:10:00.000Z"), now, zone)).toBe(
      "Avalon Flow couldn't fetch the ECB's rates yet and tries again each day",
    );
    expect(kinRatesLine({ rates: [], autoRates: false }, now, zone)).toBe(
      "Reference rates are off, so only rates you set are used",
    );
  });

  it("with none set by hand, says Kin uses the reference rates, and 'no rates' only when there are none", () => {
    const reference = [{ currency: "EUR", rate: "0.0108", asOf: "2026-11-30" }];
    expect(kinNoOwnRatesLine({ referenceRates: reference } as never)).toBe(
      "None. Avalon Flow uses the reference rates.",
    );
    expect(kinNoOwnRatesLine({})).toBe("No rates yet, so no foreign amount shows an estimate.");
    expect(kinNoOwnRatesLine({ referenceRates: [] })).toBe(
      "No rates yet, so no foreign amount shows an estimate.",
    );
  });
});

it("a bank row of unknown direction reads unsigned in Recent, as in its list", () => {
  const view = kinRecentView(
    {
      ...base,
      recent: [
        {
          key: "BT-9",
          title: "Unknown direction",
          line: "Bank transactions",
          money: { minor: 10_000, currency: "INR" },
          day: "2026-12-01",
          state: "unexplained",
          direction: "unknown",
        },
      ],
    },
    now,
  );
  expect(view?.rows[0]?.amount).toBe("₹100.00");
});
