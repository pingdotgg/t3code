import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  assignRepaidMarks,
  type ExpenseCandidate,
  type InvoiceCandidate,
  matchRows,
  overOffer,
  rateOffer,
  type PartnerCandidate,
  type PayeeCandidate,
  suggest,
  vendorOf,
} from "./statementMatch.ts";
import type { StatementRow } from "./statementTable.ts";

// Invented clients, vendors and amounts.
const row = (over: Partial<StatementRow>): StatementRow => ({
  index: 0,
  date: "2026-10-05",
  description: "",
  reference: null,
  amountMinor: 0,
  direction: "credit",
  balanceMinor: null,
  foreign: null,
  ...over,
});
const mark = (key: string, amountMinor: number, bankRecordId: string | null = null) => ({
  recordId: `r-${key}`,
  key,
  rev: 3,
  amountMinor,
  day: "2026-01-02",
  bankRecordId,
});
const invoice = (over: Partial<InvoiceCandidate>): InvoiceCandidate => ({
  recordId: "rec_inv",
  key: "INV-1",
  title: "Retainer",
  currency: "INR",
  amountMinor: 0,
  paidMinor: 0,
  taxMinor: null,
  issued: "2026-09-30",
  client: null,
  number: null,
  seen: "0:",
  ...over,
});
const expense = (over: Partial<ExpenseCandidate>): ExpenseCandidate => ({
  recordId: "rec_exp",
  key: "EXP-1",
  title: "Hosting",
  currency: "INR",
  amountMinor: 0,
  day: "2026-10-03",
  due: null,
  open: true,
  vendor: null,
  repeats: false,
  ...over,
});
const match = (
  rows: ReadonlyArray<StatementRow>,
  invoices: ReadonlyArray<InvoiceCandidate> = [],
  expenses: ReadonlyArray<ExpenseCandidate> = [],
  withholdsAtSource = true,
) =>
  matchRows(rows, {
    currency: "INR",
    withholdsAtSource,
    invoices,
    expenses,
    ownAccounts: ["7710"],
    known: [{ vendor: "Priya Nair", category: "contractors" }],
    bank: "HDFC Bank",
  });

describe("statement matching", () => {
  it.each([
    ["INV-12", 45],
    ["Tidewater Freight", 40],
    ["Other transfer", undefined],
  ] as const)("ranks an overpayment citing %s", (description, score) => {
    const credit = row({ description, amountMinor: 220_000 });
    const owed = invoice({ amountMinor: 100_000, number: "INV-12", client: "Tidewater Freight" });
    const offer = overOffer(credit, owed, "INR");
    assert.strictEqual(offer?.candidate.score, score);
    assert.strictEqual(offer?.candidate.fit, score === undefined ? undefined : "over");
    assert.isEmpty(match([credit], [owed])[0]!.candidates);
  });

  // A credit only naming the client is offered only at about a rate the company was paid at.
  it.each([
    ["INV-12", "2026-10-05", "INR", undefined, 35],
    ["Tidewater Freight", "2026-10-05", "INR", undefined, undefined],
    ["Tidewater Freight", "2026-10-05", "INR", "84.000000", 30],
    ["Tidewater Freight", "2026-10-05", "INR", "42.000000", undefined],
    ["Tidewater Freight INV-12", "2026-10-05", "INR", "84.000000", 65],
    ["Tidewater Freight INV-12", "2026-10-05", "INR", "75.000000", undefined],
    ["Tidewater Freight INV-12", "2026-10-05", "INR", "94.000000", undefined],
    ["Other transfer", "2026-10-05", "INR", "83.500000", undefined],
    ["Tidewater Freight INV-12", "2026-09-29", "INR", undefined, undefined],
    ["Tidewater Freight INV-12", "2026-10-05", "USD", undefined, undefined],
  ] as const)(
    "ranks a rate-only credit %s on %s in %s, %s recorded",
    (description, date, currency, recorded, score) => {
      const credit = row({ description, date, amountMinor: 8_350_000 });
      const owed = invoice({
        currency: "USD",
        amountMinor: 100_000,
        number: "INV-12",
        client: "Tidewater Freight",
      });
      const offer = rateOffer(credit, owed, currency, recorded);
      assert.strictEqual(offer?.candidate.score, score);
      assert.strictEqual(offer?.candidate.fit, score === undefined ? undefined : "rate");
      assert.strictEqual(offer?.rate, score === undefined ? undefined : "83.500000");
      assert.isEmpty(match([credit], [owed])[0]!.candidates);
    },
  );

  it.each([
    [8_250_000, "82.500000", 65],
    [8_250_001, "82.500010", undefined],
    [6_750_000, "67.500000", 65],
    [6_749_999, "67.499990", undefined],
  ] as const)(
    "bands a cited credit of %i paise, a rate of %s, at 75.000000",
    (amountMinor, rate, score) => {
      const credit = row({ description: "Tidewater Freight INV-12", amountMinor });
      const owed = invoice({
        currency: "USD",
        amountMinor: 100_000,
        number: "INV-12",
        client: "Tidewater Freight",
      });
      const offer = rateOffer(credit, owed, "INR", "75.000000");
      assert.strictEqual(offer?.candidate.score, score);
      assert.strictEqual(offer?.rate, score === undefined ? undefined : rate);
    },
  );

  it.each([
    {
      name: "a credit matching a signed refund, not the same positive expense",
      rows: [row({ description: "Ambermill Hosting refund", amountMinor: 500 })],
      invoices: [],
      expenses: [
        expense({ amountMinor: -500, vendor: "Ambermill Hosting" }),
        expense({
          recordId: "rec_charge",
          key: "EXP-2",
          amountMinor: 500,
          vendor: "Ambermill Hosting",
        }),
      ],
      group: "matched",
      fit: "exact",
    },
    ...(
      [
        ["IMPS-SELF-XXXXXXXX7710-OWN ACCOUNT", "choose"],
        ["NEFT-XXXXXXXX7710-AMBERMILL HOSTING", "choose"],
        ["NEFT-INVENTED PAYMENT", "choose"],
        ["NEFT-EXP-1", "matched"],
      ] as const
    ).map(([description, group]) => ({
      name: `a same-day refund candidate on ${description}`,
      rows: [row({ description, amountMinor: 500 })],
      invoices: [],
      expenses: [
        expense({
          amountMinor: -500,
          vendor: "Ambermill Hosting",
          ...(description === "NEFT-EXP-1" ? { day: null } : {}),
        }),
      ],
      group,
      fit: "exact",
    })),
    {
      name: "a credit of the exact balance from the named client",
      rows: [
        row({ description: "NEFT CR-ICIC0000001-BRIGHTLINE MEDIA LLP", amountMinor: 11_800_000 }),
      ],
      invoices: [invoice({ amountMinor: 11_800_000, client: "Brightline Media LLP" })],
      expenses: [],
      group: "matched",
      fit: "exact",
    },
    {
      name: "a credit of the invoice less 10% TDS",
      rows: [
        row({
          description: "NEFT CR-UTIB0000002-NORTHWIND RETAIL PVT LTD",
          amountMinor: 9_000_000,
        }),
      ],
      invoices: [invoice({ amountMinor: 10_000_000, client: "Northwind Retail Pvt Ltd" })],
      expenses: [],
      group: "matched",
      fit: "tds",
    },
    {
      name: "the same short credit for a company whose country withholds no tax at source",
      rows: [
        row({
          description: "NEFT CR-UTIB0000002-NORTHWIND RETAIL PVT LTD",
          amountMinor: 9_000_000,
        }),
      ],
      invoices: [invoice({ amountMinor: 10_000_000, client: "Northwind Retail Pvt Ltd" })],
      expenses: [],
      withholds: false,
      group: "choose",
      fit: "part",
    },
    {
      name: "TDS on the amount before GST",
      rows: [row({ description: "NEFT CR-ACME", amountMinor: 10_800_000 })],
      invoices: [invoice({ amountMinor: 11_800_000, taxMinor: 1_800_000, client: "Acme" })],
      expenses: [],
      group: "matched",
      fit: "tds",
    },
    {
      name: "two open invoices of the same amount and no name",
      rows: [row({ description: "NEFT CR-SOMEONE", amountMinor: 5_000_000 })],
      invoices: [
        invoice({ recordId: "a", key: "INV-2", amountMinor: 5_000_000 }),
        invoice({ recordId: "b", key: "INV-3", amountMinor: 5_000_000 }),
      ],
      expenses: [],
      group: "choose",
      fit: "exact",
    },
    {
      name: "a credit before the invoice was issued",
      rows: [row({ date: "2026-09-01", description: "NEFT CR-BRIGHTLINE", amountMinor: 100 })],
      invoices: [invoice({ amountMinor: 100, client: "Brightline" })],
      expenses: [],
      group: "unmatched",
      fit: undefined,
    },
    {
      name: "a subscription debit on its billing day",
      rows: [
        row({
          direction: "debit",
          description: "UPI-GITHUB-github@invbank",
          amountMinor: 336_000,
          date: "2026-10-24",
        }),
      ],
      invoices: [],
      expenses: [
        expense({
          amountMinor: 336_000,
          day: null,
          due: "2026-10-22",
          vendor: "GitHub",
          repeats: true,
        }),
      ],
      group: "matched",
      fit: "exact",
    },
    {
      name: "a card's foreign spend against the expense in dollars",
      rows: [
        row({
          direction: "debit",
          description: "FIGMA.COM SAN FRANCISCO USD 15.00",
          amountMinor: 131_250,
          date: "2026-09-22",
          foreign: { currency: "USD", amountMinor: 1_500 },
        }),
      ],
      invoices: [],
      expenses: [
        expense({ currency: "USD", amountMinor: 1_500, day: "2026-09-22", vendor: "Figma" }),
      ],
      group: "matched",
      fit: "foreign",
    },
    {
      name: "an INR credit for a dollar invoice, its USD amount in the narration",
      rows: [
        row({
          description: "INWARD REMIT NORTHSTAR LABS USD 2500.00",
          amountMinor: 20_750_000,
          foreign: { currency: "USD", amountMinor: 250_000 },
        }),
      ],
      invoices: [invoice({ currency: "USD", amountMinor: 250_000, client: "Northstar Labs" })],
      expenses: [],
      group: "matched",
      fit: "foreign",
    },
    {
      name: "an INR credit for a dollar invoice with no dollar amount to prove it",
      rows: [row({ description: "INWARD REMIT NORTHSTAR LABS", amountMinor: 20_750_000 })],
      invoices: [invoice({ currency: "USD", amountMinor: 250_000, client: "Northstar Labs" })],
      expenses: [],
      group: "unmatched",
      fit: undefined,
    },
    {
      name: "a debit with no expense of its amount",
      rows: [
        row({ direction: "debit", description: "UPI-SWIGGY-swiggy@invbank", amountMinor: 54_704 }),
      ],
      invoices: [],
      expenses: [expense({ amountMinor: 99_900 })],
      group: "unmatched",
      fit: undefined,
    },
  ] as const)("$name", ({ rows, invoices, expenses, group, fit, ...rest }) => {
    const [result] = match(rows, invoices, expenses, "withholds" in rest ? rest.withholds : true);
    assert.strictEqual(result!.group, group);
    assert.strictEqual(result!.candidates[0]?.fit, fit);
  });

  it.each([
    ["INV-2", null, "NEFT TIDEWATER FREIGHT INV/2026/015", null, false],
    ["INV-1", "INV/2026/015", "NEFT TIDEWATER FREIGHT INV/2026/015", null, true],
    ["INV-1", null, "NEFT TIDEWATER FREIGHT INV-12", null, false],
    ["INV-2", null, "INV2 PAYMENT", null, true],
    ["INV-2", null, "NEFT INV26", null, false],
    ["INV-2", null, "NEFT INV-002", null, false],
    ["INV-2", null, "NEFT INV-2A", null, false],
    ["INV-2", null, "NEFT XINV-2", null, false],
    ["INV-2", null, "NEFT TIDEWATER", "INV-26", false],
    ["INV-2", null, "NEFT TIDEWATER", "REF INV 2", true],
    ["INV-3", "चालान-2026/15", "NEFT चालान 2026/15 भुगतान", null, true],
    ["INV-3", "चालान-2026/15", "NEFT चालान 2026/150", null, false],
  ] as const)(
    "an invoice %s printed %s is numbered in %s (reference %s): %s",
    (key, number, description, reference, numbered) => {
      const [result] = match(
        [row({ description, reference, amountMinor: 100 })],
        [invoice({ key, number, amountMinor: 100 })],
      );
      assert.strictEqual(
        result!.candidates[0]?.why.includes("invoice number in the narration"),
        numbered,
      );
    },
  );

  it.each([
    ["REFUND EXP 1", true],
    ["NEFT-EXP-12", false],
    ["NEFT-EXP-1B", false],
  ] as const)("an expense's key is numbered in %s: %s", (description, numbered) => {
    const [result] = match(
      [row({ description, amountMinor: 500 })],
      [],
      [expense({ amountMinor: -500 })],
    );
    assert.strictEqual(
      result!.candidates[0]?.why.includes("expense reference in the narration"),
      numbered,
    );
  });

  it("records the TDS deducted, and gives one entry to one row", () => {
    const [tds] = match(
      [row({ description: "NEFT CR-NORTHWIND", amountMinor: 9_000_000 })],
      [invoice({ amountMinor: 10_000_000, client: "Northwind" })],
    );
    assert.strictEqual(tds!.candidates[0]!.tdsMinor, 1_000_000);
    const both = match(
      [
        row({ index: 0, description: "NEFT CR-BRIGHTLINE MEDIA", amountMinor: 500_000 }),
        row({ index: 1, description: "NEFT CR-BRIGHTLINE MEDIA", amountMinor: 500_000 }),
      ],
      [invoice({ amountMinor: 500_000, client: "Brightline Media" })],
    );
    assert.deepStrictEqual(
      both.map((one) => one.group),
      ["matched", "unmatched"],
    );
  });

  it("finds a credit's payment already recorded by hand, by its reference", () => {
    const [found] = matchRows(
      [
        row({
          description: "NEFT CR-KAVERI FOODS",
          reference: "INVUTR26319004471",
          amountMinor: 10_000_000,
        }),
      ],
      {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        payments: [
          {
            paymentId: "pay_1",
            recordId: "rec_inv",
            key: "INV-1",
            title: "Retainer",
            currency: "INR",
            amountMinor: 10_000_000,
            paidOn: "2026-10-04",
            note: "UTR INVUTR26319004471",
            client: "Kaveri Foods",
          },
        ],
        expenses: [],
        ownAccounts: [],
        known: [],
        bank: null,
      },
    );
    assert.strictEqual(found!.group, "matched");
    assert.include(found!.candidates[0], { fit: "recorded", paymentId: "pay_1", key: "INV-1" });
  });

  it.each([
    ["IMPS-627812345-SELF-XXXXXXXX7710-OWN ACCOUNT", "transfer", undefined, undefined],
    // F30: a salary is the company's cost, never ignored.
    ["NEFT DR-HDFC0001234-MEERA IYER-SALARY NOV", "expense", "Meera Iyer", "salaries"],
    ["SMS CHGS JUL-SEP 26 INCL GST", "expense", "HDFC Bank", "fees"],
    ["CBDT TDS PAYMENT-CHALLAN 26101", "expense", "Tax payment", "taxes"],
    [
      "UPI-AMAZON WEB SERVICES-aws@invbank-SUBSCRIPTION",
      "expense",
      "Amazon Web Services",
      "software",
    ],
    ["NEFT DR-SBIN0000003-PRIYA NAIR-OCT DESIGN RETAINER", "expense", "Priya Nair", "contractors"],
    ["POS 4321XXXXXXXX7710 FIGMA INC", "expense", "Figma Inc", "software"],
    ["UPI-UBER INDIA-uberindia@invbank", "expense", "Uber India", "travel"],
  ] as const)("suggests what %s is", (description, action, vendor, category) => {
    const shown = suggest(row({ direction: "debit", description, amountMinor: 100 }), {
      ownAccounts: ["7710"],
      known: [{ vendor: "Priya Nair", category: "contractors" }],
      bank: "HDFC Bank",
    });
    assert.strictEqual(shown.action, action);
    assert.strictEqual(shown.vendor, vendor);
    assert.strictEqual(shown.category, category);
  });

  it("repays a partner's oldest owed expenses a debit adds up to, lump sum after lump sum", () => {
    const owed = (key: string, amountMinor: number) => ({
      recordId: `rec_${key}`,
      key,
      amountMinor,
    });
    const partners: ReadonlyArray<PartnerCandidate> = [
      {
        name: "Meera Rao",
        currency: "INR",
        owed: [owed("EXP-4", 120_000), owed("EXP-7", 80_000), owed("EXP-9", 50_000)],
      },
    ];
    const debit = (index: number, date: string, description: string, amountMinor: number) =>
      row({ index, date, description, amountMinor, direction: "debit" });
    const rows = [
      // Listed newest first, as many banks do: the earlier lump sum still settles the oldest.
      debit(0, "2026-10-20", "IMPS-MEERA RAO-REIMB", 50_000),
      debit(1, "2026-10-08", "NEFT DR-UTIB0000001-MEERA RAO", 200_000),
      debit(2, "2026-10-09", "UPI-SOMEONE ELSE", 120_000),
    ];
    const results = matchRows(rows, {
      currency: "INR",
      withholdsAtSource: true,
      invoices: [],
      expenses: [],
      partners,
      ownAccounts: [],
      known: [],
      bank: null,
    });
    assert.deepStrictEqual(
      results.map((one) => [one.group, one.candidates.map((c) => c.repays?.map((r) => r.key))]),
      [
        ["matched", [["EXP-9"]]],
        ["matched", [["EXP-4", "EXP-7"]]],
        // The oldest is already taken by the earlier lump sum, and nothing names her.
        ["unmatched", []],
      ],
    );
    const only = (rows: ReadonlyArray<ReturnType<typeof debit>>, owing = partners) =>
      matchRows(rows, {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        expenses: [],
        partners: owing,
        ownAccounts: [],
        known: [],
        bank: null,
      }).map((one) => [one.group, one.candidates.map((c) => c.repays?.map((r) => r.key))]);
    // An amount alone, to someone the narration names instead, is no repayment.
    assert.deepStrictEqual(only([debit(0, "2026-10-08", "NEFT DR-UTIB0000001-SOMEONE", 120_000)]), [
      ["unmatched", []],
    ]);
    // Two the same day, listed opposite to how they settle: each still finds its run.
    assert.deepStrictEqual(
      only([
        debit(0, "2026-10-08", "MEERA RAO", 50_000),
        debit(1, "2026-10-08", "MEERA RAO", 200_000),
      ]),
      [
        ["matched", [["EXP-9"]]],
        ["matched", [["EXP-4", "EXP-7"]]],
      ],
    );
    // A repayment that isn't its row's clear match moves nobody past it: no later row skips ahead.
    const twins = [
      partners[0]!,
      { name: "Meera Rao", currency: "INR", owed: [owed("EXP-30", 120_000)] },
    ];
    assert.deepStrictEqual(
      only(
        [debit(0, "2026-10-08", "MEERA RAO", 120_000), debit(1, "2026-10-09", "MEERA RAO", 80_000)],
        twins,
      ),
      [
        ["choose", [["EXP-30"], ["EXP-4"]]],
        ["unmatched", []],
      ],
    );
    const skips = matchRows([debit(0, "2026-10-08", "MEERA RAO", 80_000)], {
      currency: "INR",
      withholdsAtSource: true,
      invoices: [],
      expenses: [],
      partners,
      ownAccounts: [],
      known: [],
      bank: null,
    });
    assert.deepStrictEqual(skips[0]!.candidates, []);

    // Two partners, two currencies: each line settles only its own currency's run, by name.
    const both = [
      ...partners,
      { name: "Dev Malhotra", currency: "INR", owed: [owed("EXP-5", 50_000)] },
      { name: "Meera Rao", currency: "USD", owed: [owed("EXP-6", 3_000)] },
      // A refund to her card after the company paid her back: she owes the company the net.
      { name: "Zoya Sheikh", currency: "INR", owed: [owed("EXP-8", -20_000)] },
    ];
    const lines = matchRows(
      [
        debit(0, "2026-10-08", "NEFT DR-DEV MALHOTRA", 50_000),
        debit(1, "2026-10-08", "NEFT DR-MEERA RAO", 30_000),
        row({
          index: 2,
          date: "2026-10-09",
          description: "NEFT CR-ZOYA SHEIKH-REFUND",
          amountMinor: 20_000,
          direction: "credit",
        }),
        // Less than her oldest, and more than all she is owed: no run adds up, nothing is used.
        debit(3, "2026-10-10", "NEFT DR-MEERA RAO", 100_000),
        debit(4, "2026-10-11", "NEFT DR-MEERA RAO", 900_000),
      ],
      {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        expenses: [],
        partners: both,
        ownAccounts: [],
        known: [],
        bank: null,
      },
    );
    assert.deepStrictEqual(
      lines.map((one) => [
        one.group,
        one.candidates.map((c) => [c.title, c.repays?.map((r) => r.key)]),
      ]),
      [
        // It equals her newest too, but only his oldest run adds up to it.
        ["matched", [["Repays Dev Malhotra: 1 expense", ["EXP-5"]]]],
        // Her USD 30.00 is not an INR line's to settle.
        ["unmatched", []],
        ["matched", [["Settles with Zoya Sheikh: 1 expense", ["EXP-8"]]]],
        ["unmatched", []],
        ["unmatched", []],
      ],
    );
    // What she is owed stays in view on those lines, and neither is offered as a new expense.
    assert.deepStrictEqual(lines[3]!.suggestion, {
      action: "later",
      why: "This doesn't match what Meera Rao is owed (₹2,500.00). Avalon Flow settles a repayment only when it matches.",
    });
    assert.strictEqual(lines[4]!.suggestion.action, "later");

    // Exact sums: as numbers, MAX + 2 - MAX rounds to 1 and a one-cent line would settle all three.
    const huge = [
      {
        name: "Meera Rao",
        currency: "INR",
        owed: [
          owed("EXP-11", Number.MAX_SAFE_INTEGER),
          owed("EXP-12", 2),
          owed("EXP-13", -Number.MAX_SAFE_INTEGER),
        ],
      },
    ];
    assert.deepStrictEqual(only([debit(0, "2026-10-08", "MEERA RAO", 1)], huge), [
      ["unmatched", []],
    ]);
    // A move to the company's own account that names her repays nothing and stays a transfer.
    const own = matchRows(
      [debit(0, "2026-10-08", "SELF TRANSFER TO OWN ACCOUNT XX7710 MEERA RAO", 120_000)],
      {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        expenses: [],
        partners,
        ownAccounts: ["7710"],
        known: [],
        bank: null,
      },
    );
    assert.deepStrictEqual(
      own.map((one) => [one.group, one.candidates.length, one.suggestion.action]),
      [["unmatched", 0, "transfer"]],
    );
    // Ticked only for an unambiguous payee: a whole name one partner answers to, or a stored id.
    const meeras = [
      { name: "Meera Iyer", id: "person:meera", currency: "INR", owed: [owed("EXP-21", 10_000)] },
      { name: "Meera Shah", id: "person:shah", currency: "INR", owed: [owed("EXP-22", 20_000)] },
    ];
    assert.deepStrictEqual(
      [
        only([debit(0, "2026-10-08", "REIMBURSE MEERA", 10_000)], meeras),
        only([debit(0, "2026-10-08", "REIMBURSE MEERA", 10_000)], [meeras[0]!]),
        only([debit(0, "2026-10-08", "NEFT DR-MEERA IYER", 10_000)], meeras),
        only(
          [debit(0, "2026-10-08", "IMPS MEERA meera@invented.example", 10_000)],
          [{ ...meeras[0]!, name: "M. I.", ids: ["meera@invented.example"] }],
        ),
      ],
      [
        [["choose", [["EXP-21"]]]],
        [["choose", [["EXP-21"]]]],
        [["matched", [["EXP-21"]]]],
        [["matched", [["EXP-21"]]]],
      ],
    );
    // A line naming a partner is never a new expense: owed nothing here, or already repaid by hand.
    const placed = (
      line: ReturnType<typeof debit>,
      owing: ReadonlyArray<PartnerCandidate>,
      payees: ReadonlyArray<PayeeCandidate> = [],
      bankRecordId?: string,
      bankDescription = line.description,
    ) => {
      const [one] = matchRows([line], {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        expenses: [],
        partners: owing,
        payees,
        ownAccounts: [],
        known: [],
        bank: null,
        bankDebits:
          bankRecordId === undefined
            ? []
            : [
                {
                  row: { ...line, description: bankDescription },
                  currency: "INR",
                  key: bankRecordId,
                  recordId: bankRecordId,
                },
              ],
        bankRows:
          bankRecordId === undefined
            ? new Map()
            : new Map([[line.index, { recordId: bankRecordId }]]),
      });
      return [
        one!.group,
        one!.candidates.map((c) => c.repays?.map((r) => r.key)),
        one!.suggestion,
      ] as const;
    };
    const repaid = {
      currency: "INR",
      day: "2026-10-06",
      amountMinor: 200_000,
      marks: [mark("EXP-4", 120_000), mark("EXP-5", 80_000)],
    };
    assert.deepStrictEqual(
      [
        placed(debit(0, "2026-10-08", "NEFT DR-MEERA RAO", 30_000), [
          { name: "Meera Rao", currency: "USD", owed: [owed("EXP-6", 3_000)] },
        ]),
        placed(
          debit(0, "2026-10-08", "IMPS-DEV MALHOTRA", 30_000),
          [],
          [{ name: "Dev Malhotra", repaid: [] }],
        ),
      ],
      [
        [
          "unmatched",
          [],
          {
            action: "later",
            why: "It names Meera Rao, who is owed nothing in INR, so it isn't offered as a new expense",
          },
        ],
        [
          "unmatched",
          [],
          {
            action: "later",
            why: "It names Dev Malhotra, who is owed nothing in INR, so it isn't offered as a new expense",
          },
        ],
      ],
    );
    const tied = {
      ...repaid,
      amountMinor: 270_000,
      marks: [mark("EXP-4", 120_000, "r-BNK-9"), mark("EXP-5", 80_000), mark("EXP-6", 70_000)],
    };
    const three = {
      ...repaid,
      amountMinor: 400_000,
      marks: [mark("EXP-3", 200_000), ...repaid.marks],
    };
    for (const [day, amount, marks, marked, keys, bankRecordId] of [
      ["2026-10-08", 200_000, repaid, true, ["EXP-4", "EXP-5"]],
      ["2026-10-08", 50_000, repaid, false],
      ["2026-10-08", 120_000, repaid, true, ["EXP-4"]],
      ["2026-10-17", 120_000, repaid, false],
      ["2026-10-08", 120_000, tied, false],
      ["2026-10-08", 150_000, tied, false],
      ["2026-10-10", 120_000, tied, false],
      ["2026-10-10", 150_000, tied, true, ["EXP-5", "EXP-6"]],
      ["2026-10-06", 120_000, tied, true, undefined, "r-BNK-9"],
      ["2026-10-06", 120_000, tied, false, undefined, "r-BNK-10"],
      // Within two days of the tied entry it may be that payment twice: the day's total stands.
      ["2026-10-04", 270_000, tied, true],
      ["2026-10-08", 270_000, tied, true],
      ["2026-10-09", 270_000, tied, false],
      ["2026-10-03", 150_000, tied, true, ["EXP-5", "EXP-6"]],
      ["2026-10-09", 150_000, tied, true, ["EXP-5", "EXP-6"]],
      ["2026-10-16", 150_000, tied, true, ["EXP-5", "EXP-6"]],
      ["2026-10-17", 150_000, tied, false],
      ["2026-10-08", 200_000, three, true, ["EXP-3"]],
      ["2026-10-08", 400_000, three, true, ["EXP-3", "EXP-4", "EXP-5"]],
      ["2026-10-08", 320_000, three, false],
      ["2026-10-08", 120_000, { ...repaid, currency: "USD" }, false],
    ] as const) {
      const result = placed(
        debit(0, day, "NEFT DR-MEERA RAO", amount),
        partners,
        [{ name: "Meera Rao", repaid: [marks] }],
        bankRecordId,
      );
      if (marked)
        assert.deepStrictEqual(result, [
          keys === undefined ? "unmatched" : "matched",
          keys === undefined ? [] : [[...keys]],
          {
            action: "later",
            why: "Looks like Meera Rao's repayment already marked on 2026-10-06, so it isn't recorded again",
          },
        ]);
      else assert.notInclude(result[2].why ?? "", "repayment already marked");
    }
    const transfer = placed(
      debit(0, "2026-10-08", "NEFT DR-MEERA RAO TO OWN ACCOUNT", 120_000),
      [],
      [{ name: "Meera Rao", repaid: [repaid] }],
      "r-BNK-9",
      "NEFT DR-MEERA RAO",
    );
    assert.deepStrictEqual(transfer, [
      "unmatched",
      [],
      { action: "transfer", why: "Looks like money moved between your own accounts" },
    ]);
    // Money back from the partner is never the repayment they were sent.
    assert.notInclude(
      placed(
        { ...debit(0, "2026-10-08", "NEFT CR-MEERA RAO", 120_000), direction: "credit" },
        [],
        [{ name: "Meera Rao", repaid: [repaid, { ...repaid, amountMinor: 120_000 }] }],
      )[2].why ?? "",
      "repayment already marked",
    );
    // Another partner's mark explains nothing for a line that may be to someone else.
    const rao = { name: "Meera Rao", id: "person:rao", repaid: [] };
    const shah = { name: "Meera Shah", id: "person:shah", repaid: [repaid] };
    for (const [description, payees, by] of [
      ["REIMBURSE MEERA", [rao, shah], undefined],
      ["NEFT DR-MEERA RAO", [{ ...shah, name: "Meera Rao" }, rao], undefined],
      ["NEFT DR-MEERA RAO", [{ ...rao, repaid: [repaid] }, shah], "Meera Rao"],
    ] as const) {
      const { why } = placed(debit(0, "2026-10-08", description, 120_000), [], payees)[2];
      if (by === undefined) assert.notInclude(why ?? "", "repayment already marked");
      else assert.include(why, `${by}'s repayment already marked`);
    }
    // A line can't pay back what was spent after it.
    assert.deepStrictEqual(
      placed(debit(0, "2026-10-08", "NEFT DR-MEERA RAO", 10_000), [
        {
          name: "Meera Rao",
          currency: "INR",
          owed: [{ ...owed("EXP-41", 10_000), day: "2026-10-09" }],
        },
      ]).slice(0, 2),
      ["unmatched", []],
    );
    // Names in any script, accents or none.
    assert.deepStrictEqual(
      [
        placed(debit(0, "2026-10-08", "TRANSFER 李娜", 10_000), [
          { name: "李娜", currency: "INR", owed: [owed("EXP-31", 10_000)] },
        ]).slice(0, 2),
        placed(debit(0, "2026-10-08", "NEFT-मीरा राव", 10_000), [
          { name: "मीरा राव", currency: "INR", owed: [owed("EXP-32", 10_000)] },
        ]).slice(0, 2),
        placed(debit(0, "2026-10-08", "IMPS ZOE SHEIKH", 10_000), [
          { name: "Zoë Sheikh", currency: "INR", owed: [owed("EXP-33", 10_000)] },
        ]).slice(0, 2),
      ],
      [
        ["matched", [["EXP-31"]]],
        ["matched", [["EXP-32"]]],
        ["matched", [["EXP-33"]]],
      ],
    );
    assert.deepStrictEqual(only([debit(0, "2026-10-08", "MEERA RAO", 2)], huge), [
      ["matched", [["EXP-11", "EXP-12", "EXP-13"]]],
    ]);
  });

  it.each([
    ["one mark", [1_200], [1_200, 1_200], [true, false]],
    ["two equal marks", [1_200, 1_200], [1_200, 1_200, 1_200], [true, true, false]],
    ["unequal marks", [1_200, 800], [1_200, 1_200], [true, false]],
    ["single before total", [1_200, 800], [1_200, 2_000], [true, false]],
    ["total before single", [1_200, 800], [2_000, 1_200], [true, false]],
    ["possible duplicate before a real debit", [1_200], [1_200, 1_200], [false, true], 0],
  ] as const)(
    "assigns %s in day order, not statement order",
    (_, marks, amounts, expected, possibleDuplicate?: 0) => {
      const debits = amounts.map((amount, index) =>
        row({
          index,
          direction: "debit",
          date: ["2026-10-07", "2026-10-09", "2026-10-10"][index]!,
          description: "NEFT DR-ARJUN MEHTA",
          amountMinor: amount * 100,
        }),
      );
      for (const rows of [debits, debits.toReversed()]) {
        const matches = matchRows(rows, {
          currency: "INR",
          withholdsAtSource: true,
          invoices: [],
          expenses: [],
          payees: [
            {
              id: "arjun",
              name: "Arjun Mehta",
              repaid: [
                {
                  currency: "INR",
                  day: "2026-10-06",
                  amountMinor: marks.reduce<number>((sum, mark) => sum + mark * 100, 0),
                  marks: marks.map((amount, index) => mark(`EXP-${index + 4}`, amount * 100)),
                },
              ],
            },
          ],
          possibleDuplicates: new Set(possibleDuplicate === undefined ? [] : [possibleDuplicate]),
          ownAccounts: [],
          known: [],
          bank: null,
        });
        assert.deepStrictEqual(
          matches.map(
            (match) => match.suggestion.why?.includes("repayment already marked") ?? false,
          ),
          rows.map((debit) => expected[debit.index]),
        );
      }
    },
  );

  it("gives each debit the same mark whatever order the marks and other lines arrive in", () => {
    const filed = (
      key: string,
      date: string,
      description = "UPI amehta77@okbank",
      over: Partial<StatementRow> = {},
      currency = "INR",
    ) => ({
      row: row({ direction: "debit", date, description, amountMinor: 120_000, ...over }),
      currency,
      key,
      recordId: `r-${key}`,
    });
    const day = (date: string) => ({
      currency: "INR",
      day: date,
      amountMinor: 120_000,
      marks: [mark("EXP-4", 120_000)],
    });
    // The 12th fits both marks and the 22nd only the later one: each mark explains one of them.
    const real = [filed("BNK-9", "2026-10-12"), filed("BNK-12", "2026-10-22")];
    // A filed line naming one partner only in part may be the repayment: it spends the mark first.
    const meera = { id: "meera", name: "Meera Shah", ids: [], repaid: [day("2026-10-10")] };
    const short = [
      filed("BNK-2", "2026-10-11", "NEFT DR-MEERA"),
      filed("BNK-9", "2026-10-15", "UPI MEERA SHAH"),
    ];
    const spent = assignRepaidMarks(short, [meera], []);
    assert.deepStrictEqual(
      short.map((one) => spent.get(one.row)?.day),
      ["2026-10-10", undefined],
    );
    // Earlier lines that spend no mark of Arjun's.
    const others = [
      filed("BNK-3", "2026-10-11", undefined, {}, "USD"),
      filed("BNK-4", "2026-10-11", "UPI amehta77@okbank TO A/C XX7710"),
      filed("BNK-5", "2026-10-11", undefined, { direction: "credit" }),
      filed("BNK-6", "2026-10-11", "NEFT ARJUN MEHTA"),
      filed("BNK-7", "2026-10-11", "UPI ZOYA RAO"),
      filed("BNK-8", "2026-10-11", "NEFT amehta77@okbank ZOYA RAO"),
    ];
    for (const repaid of [
      [day("2026-10-10"), day("2026-10-14")],
      [day("2026-10-14"), day("2026-10-10")],
    ])
      for (const debits of [real, [...others, ...real], [...others, ...real].toReversed()]) {
        const assigned = assignRepaidMarks(
          debits,
          [
            { id: "arjun", name: "Arjun Mehta", ids: ["amehta77@okbank"], repaid },
            { id: "arjun-2", name: "Arjun Mehta", ids: [], repaid: [] },
            { id: "zoya", name: "Zoya Rao", ids: [], repaid: [] },
          ],
          ["7710"],
        );
        assert.deepStrictEqual(
          debits.map((one) => [one.key, assigned.get(one.row)?.day]),
          debits.map((one) => [
            one.key,
            one.key === "BNK-9" ? "2026-10-10" : one.key === "BNK-12" ? "2026-10-14" : undefined,
          ]),
        );
      }
  });

  it.effect.each([
    ["a single mark", "2026-10-09", 120_000, ["EXP-4"]],
    ["a day total", "2026-10-09", 200_000, ["EXP-4", "EXP-5"]],
    ["a possible duplicate", "2026-10-08", 270_000, ["EXP-4", "EXP-5"]],
  ] as const)("returns the expenses spent by %s", ([, date, amountMinor, keys]) => {
    const line = row({
      direction: "debit",
      date,
      description: "NEFT DR-ARJUN MEHTA",
      amountMinor,
    });
    const marks = [mark("EXP-4", 120_000), mark("EXP-5", 80_000), mark("EXP-6", 70_000, "r-BNK-9")];
    const assigned = assignRepaidMarks(
      [],
      [
        {
          id: "arjun",
          name: "Arjun Mehta",
          repaid: [{ currency: "INR", day: "2026-10-06", amountMinor: 270_000, marks }],
        },
      ],
      [],
      { rows: [line], currency: "INR", ownAccounts: [] },
    );
    return Effect.sync(() =>
      assert.deepStrictEqual(assigned.get(line)?.marks, marks.slice(0, keys.length)),
    );
  });

  it("ranks a credit's refund and a partner's return together, and ticks neither on an amount alone", () => {
    const refund = expense({
      key: "EXP-3",
      recordId: "rec_refund",
      amountMinor: -1_250,
      day: "2026-10-05",
      vendor: "Cityline Cabs",
    });
    const credit = (description: string) =>
      row({ description, amountMinor: 1_250, direction: "credit", date: "2026-10-05" });
    const placed = (description: string, partners: ReadonlyArray<PartnerCandidate>) =>
      matchRows([credit(description)], {
        currency: "INR",
        withholdsAtSource: true,
        invoices: [],
        expenses: [refund],
        partners,
        ownAccounts: [],
        known: [],
        bank: null,
      }).map((one) => [one.group, one.candidates.map((c) => c.repays?.[0]?.key ?? c.key)])[0];
    const meera: PartnerCandidate = {
      name: "Meera Rao",
      currency: "INR",
      owed: [{ recordId: "rec_held", key: "EXP-5", amountMinor: -1_250 }],
    };
    assert.deepStrictEqual(
      [
        // The same amount on the same day says nothing about whose refund it is.
        placed("NEFT-INVENTED 4417", []),
        placed("NEFT-INVENTED 4417", [meera]),
        // Naming her outweighs a refund with no evidence; naming the vendor outweighs her.
        placed("IMPS-MEERA RAO-RETURN", [meera]),
        placed("NEFT-CITYLINE CABS REFUND", [meera]),
      ],
      [
        ["choose", ["EXP-3"]],
        ["choose", ["EXP-3"]],
        ["matched", ["EXP-5"]],
        ["matched", ["EXP-3"]],
      ],
    );
  });

  it("reads vendors the way banks write them", () => {
    assert.strictEqual(vendorOf("UPI/DR/412345/ZOMATO LTD/YESB/zomato@yes"), "Zomato Ltd");
    assert.strictEqual(vendorOf("ACH D- INVENTED INSURANCE CO-POLICY 88"), "Invented Insurance Co");
    // F29: the bank's own words before the payee are not its name.
    assert.strictEqual(vendorOf("UPI DR 412345 CLOUDNEST"), "Cloudnest");
    assert.strictEqual(vendorOf("DR FIGMA INC"), "Figma Inc");
    assert.strictEqual(vendorOf("POS DR THIRD WAVE COFFEE"), "Third Wave Coffee");
    // A card statement's line is often just the merchant and its city.
    assert.strictEqual(vendorOf("NETFLIX.COM MUMBAI"), "Netflix");
    // W-26: a narration no rail or channel word explains names nobody, and a generic word isn't one.
    assert.strictEqual(vendorOf("BEING AMOUNT PAID TOWARDS MAINTENANCE NOV"), undefined);
    assert.strictEqual(vendorOf("CHQ PAID 004512 CLEARING"), undefined);
    assert.strictEqual(vendorOf("BIL/INVOICE 22"), undefined);
    // An older expense's junk vendor is never offered again, since Kin would refuse it.
    const junk = suggest(
      row({ direction: "debit", description: "UPI-INVOICE-PAY", amountMinor: 1 }),
      {
        ownAccounts: [],
        known: [{ vendor: "Invoice", category: "software" }],
        bank: null,
      },
    );
    assert.strictEqual(junk.vendor, undefined);
  });
});
