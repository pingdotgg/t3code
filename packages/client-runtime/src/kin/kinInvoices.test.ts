import {
  KinChatError,
  KinListId,
  KinOrgId,
  KinRecordId,
  type KinListDefinition,
  type KinReceipt,
  type KinRecordDetail,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  kinAdvanceDraft,
  kinAdvanceInput,
  KIN_INVOICES,
  kinConfirmTotal,
  kinCreditNoteActions,
  kinCreditNoteDraftCheck,
  kinCreditNoteView,
  kinInvoiceActions,
  kinInvoiceDraftNote,
  kinInvoiceDue,
  kinInvoiceHead,
  kinInvoiceHistoryFold,
  kinInvoicePaymentsFold,
  kinInvoiceTitle,
  kinPaymentSaveLabel,
  kinPaymentStart,
  kinInvoiceMissingClient,
  kinInvoiceView,
  kinIssuedAmountQuestion,
  kinReceiptModes,
  kinReceiptNotice,
  kinReceiptReferencePlaceholder,
  kinReceiptView,
} from "./kinInvoices.ts";
import { kinListSend } from "./kinLists.ts";

// Invented company, clients and amounts only.
const orgId = KinOrgId.make("org");
// @effect-diagnostics-next-line globalDate:off
const now = new Date("2026-11-12T10:00:00+05:30");

const invoices = {
  list: KinListId.make("invoices"),
  name: "Invoices",
  prefix: "INV",
  builtIn: false,
  states: ["open", "waiting", "done", "dropped"],
  stateLabels: {},
  defaultState: "open",
  categories: [],
  fields: [],
  sensitive: true,
  amount: true,
  currency: "INR",
  payments: true,
  numbering: { prefix: "QST", series: "financial_year", width: 3 },
  archivedAt: null,
  rev: 1,
  open: 1,
} as unknown as KinListDefinition;

const invoice = (patch: Partial<KinRecordDetail>) =>
  ({
    recordId: KinRecordId.make("rec-inv"),
    orgId,
    key: "INV-8",
    title: "QST/2026-27/008 · Website build",
    state: "waiting",
    list: KinListId.make("invoices"),
    amount: { minor: 10_000_000, currency: "INR" },
    balance: { minor: 6_000_000, currency: "INR" },
    fields: { number: "QST/2026-27/008" },
    links: [],
    payments: [],
    changes: [],
    notes: "",
    ...patch,
  }) as unknown as KinRecordDetail;

const payment = (id: string, receipt: unknown, voidedAt: string | null = null, note = "") => ({
  paymentId: id,
  amount: { minor: 2_000_000, currency: "INR" },
  paidOn: "2026-11-05",
  note,
  recordedAt: "2026-11-05T00:00:00.000Z",
  voidedAt,
  receipt,
});

describe("kinInvoiceTitle", () => {
  it.each([
    ["QST/2026-27/008 · Website build", "QST/2026-27/008", "QST/2026-27/008", "Website build"],
    ["QST/2026-27/008 · Website build", null, "QST/2026-27/008", "Website build"],
    ["KIN/26-27/014 - Retainer", null, "KIN/26-27/014", "Retainer"],
    ["Website build", "QST/2026-27/009", "QST/2026-27/009", "Website build"],
    ["QST/2026-27/010", "QST/2026-27/010", "QST/2026-27/010", null],
    ["Website build for Acme", null, null, "Website build for Acme"],
    ["INV-12 notes: nothing", null, null, "INV-12 notes: nothing"],
  ])("reads %j with number field %j", (title, field, number, description) => {
    expect(kinInvoiceTitle(title, field)).toEqual({ number, description });
  });
});

describe("kinConfirmTotal", () => {
  it.each([
    [{ minor: 11_800_000, currency: "INR" }, "Lumen Grove", "Total ₹1,18,000 to Lumen Grove."],
    [{ minor: 245_050, currency: "USD" }, "Lumen Grove", "Total $2,450.50 to Lumen Grove."],
    [{ minor: 11_800_000, currency: "INR" }, null, "Total ₹1,18,000."],
    [undefined, "Lumen Grove", "To Lumen Grove."],
    [{ minor: 0, currency: "INR" }, "Lumen Grove", "To Lumen Grove."],
    [undefined, null, null],
  ] as const)("%j to %s says %s", (amount, client, line) => {
    expect(kinConfirmTotal(amount, client)).toBe(line);
  });
});

describe("kinInvoiceView", () => {
  it("heads with the number, totals the money, and gives each payment its receipt", () => {
    const view = kinInvoiceView(
      invoice({
        payments: [
          payment("p1", null),
          payment("p2", {
            key: null,
            number: "R/25-26/031",
            receivedOn: "2026-11-05",
            amount: { minor: 2_000_000, currency: "INR" },
            document: null,
          }),
          payment(
            "p3",
            {
              key: "RCT-2",
              number: "R/26-27/002",
              receivedOn: "2026-11-05",
              amount: { minor: 2_000_000, currency: "INR" },
              document: "D-9",
            },
            null,
            "R/26-27/002",
          ),
          payment("p4", undefined, "2026-11-06T00:00:00.000Z"),
        ] as never,
        links: [
          { kind: "record", record: { key: "D-4", title: "Invoice QST/2026-27/008" } },
          { kind: "record", record: { key: "C-1", title: "Acme Foods" } },
          { kind: "record", record: { key: "D-7", title: "Invoice QST/2026-27/008 (2)" } },
        ] as never,
      }),
      invoices,
      now,
    );
    expect(view).toMatchObject({
      heading: "QST/2026-27/008",
      description: "Website build",
      total: "₹1,00,000.00",
      received: "₹40,000.00",
      balance: "₹60,000.00",
      void: false,
      prefix: "QST",
    });
    expect(view.payments.map((one) => one.receipt)).toEqual([
      { _tag: "none" },
      { _tag: "noted", number: "R/25-26/031" },
      { _tag: "ready", number: "R/26-27/002", document: "D-9" },
      null,
    ]);
    expect(view.payments.map((one) => one.received)).toEqual([null, null, null, null]);
    expect(view.payments[2]?.note).toBeNull();
    expect(view.documents.map((doc) => doc.key)).toEqual(["D-7", "D-4"]);

    const cross = kinInvoiceView(
      invoice({
        amount: { minor: 100_000, currency: "USD" },
        balance: { minor: 0, currency: "USD" },
        received: { minor: 100_000, currency: "USD" },
        payments: [
          {
            ...payment("p-fx", null),
            amount: { minor: 100_000, currency: "USD" },
            received: { minor: 8_350_000, currency: "INR" },
            rate: "83.500000",
          },
          {
            ...payment("p-fx-void", null, "2026-11-06T00:00:00.000Z"),
            amount: { minor: 100_000, currency: "USD" },
            received: { minor: 8_350_000, currency: "INR" },
            rate: "83.500000",
          },
        ] as never,
      }),
      invoices,
      now,
    );
    expect(cross.payments.map((one) => [one.amount, one.received, one.voided])).toEqual([
      ["$1,000.00", "₹83,500.00 received, a rate of 83.50", false],
      ["$1,000.00", "₹83,500.00 received, a rate of 83.50", true],
    ]);
  });

  it("settles on TDS without counting it received, and offers no receipt for it", () => {
    const view = kinInvoiceView(
      invoice({
        state: "done",
        balance: { minor: 0, currency: "INR" },
        received: { minor: 9_000_000, currency: "INR" },
        tdsDeducted: { minor: 1_000_000, currency: "INR" },
        payments: [
          { ...payment("p1", null), amount: { minor: 9_000_000, currency: "INR" } },
          {
            ...payment("p2", null),
            amount: { minor: 1_000_000, currency: "INR" },
            withheld: true,
          },
        ] as never,
      }),
      invoices,
      now,
    );
    expect(view).toMatchObject({
      total: "₹1,00,000.00",
      received: "₹90,000.00",
      tdsDeducted: "₹10,000.00",
      balance: "₹0.00",
      settled: true,
    });
    expect(view.payments.map((one) => [one.tds, one.receipt])).toEqual([
      [false, { _tag: "none" }],
      [true, null],
    ]);
  });

  it("is never surer than the bank while owed, and says where each payment came from", () => {
    const seen = { through: "2026-10-31" };
    const bankOf = (patch: Partial<KinRecordDetail>) =>
      kinInvoiceView(invoice(patch), invoices, now).bank;
    const unpaid = { balance: { minor: 10_000_000, currency: "INR" } };
    expect(bankOf({ ...unpaid, bankKnown: seen })).toBe(
      "Not recorded as paid. Bank known to Oct 31.",
    );
    expect(bankOf({ ...unpaid, bankKnown: { through: null } })).toBe(
      "Not recorded as paid. Avalon Flow can't see the bank yet.",
    );
    expect(bankOf({ bankKnown: { through: "2025-12-31" } })).toBe(
      "The rest isn't recorded as paid. Bank known to Dec 31, 2025.",
    );
    // Paid in full, a draft, a void one or an older host: nothing to say.
    for (const patch of [
      { bankKnown: seen, balance: { minor: 0, currency: "INR" }, state: "done" as const },
      { bankKnown: seen, state: "open" as const },
      { bankKnown: seen, state: "dropped" as const },
      {},
    ])
      expect(bankOf(patch)).toBeNull();
    const view = kinInvoiceView(
      invoice({
        payments: [
          { ...payment("p1", null), source: { _tag: "statement" } },
          { ...payment("p2", null), source: { _tag: "person", personId: "rhea" } },
          {
            ...payment("p3", null),
            source: { _tag: "person", personId: "rhea", agentId: "finance" },
          },
          { ...payment("p4", null), source: { _tag: "agent", agentId: "finance" } },
          { ...payment("p5", null), source: { _tag: "recorded" } },
          payment("p6", null),
        ] as never,
      }),
      invoices,
      now,
      { people: new Map([["rhea", "Rhea"]]), agents: new Map([["finance", "Finance"]]) },
    );
    expect(view.payments.map((one) => one.source)).toEqual([
      "from the bank statement",
      "recorded by Rhea",
      "recorded by Finance on Rhea's word",
      "recorded by Finance",
      "recorded in Avalon Flow",
      null,
    ]);
  });

  it("reads a void invoice as void, owing nothing, with its way back", () => {
    const view = kinInvoiceView(invoice({ state: "dropped", late: true }), invoices, now);
    expect([view.void, view.balance]).toEqual([true, null]);
  });

  it("shows a draft owing nothing, with any money that came in on it", () => {
    const full = { minor: 10_000_000, currency: "INR" };
    const figures = (patch: Partial<KinRecordDetail>) => {
      const view = kinInvoiceView(invoice({ state: "open", ...patch }), invoices, now);
      return [view.total, view.balance, view.received];
    };
    expect(figures({ balance: full })).toEqual(["₹1,00,000.00", null, null]);
    expect(figures({ balance: full, received: { minor: 0, currency: "INR" } })).toEqual([
      "₹1,00,000.00",
      null,
      null,
    ]);
    expect(figures({})).toEqual(["₹1,00,000.00", null, "₹40,000.00"]);
  });

  it("shows credit offer, credited figure, split/applied/credit-note payment rows and credit note action", () => {
    const view = kinInvoiceView(
      invoice({
        key: "INV-14",
        title: "Freight handling",
        confirmed: true,
        party: { recordId: KinRecordId.make("rec-tf"), key: "C-9", title: "Tidewater Freight" },
        fields: { number: "INV-14" },
        amount: { minor: 500_000, currency: "USD" },
        balance: { minor: 380_000, currency: "USD" },
        received: { minor: 0, currency: "USD" },
        credited: { minor: 120_000, currency: "USD" },
        creditOffer: {
          receipt: "RCT-3",
          amount: { minor: 120_000, currency: "USD" },
          receivedOn: "2026-11-04",
        },
        payments: [
          {
            ...payment("p-split", null),
            amount: { minor: 100_000, currency: "USD" },
            splitCredit: "BNK-4",
          },
          {
            ...payment("p-apply", null),
            amount: { minor: 120_000, currency: "USD" },
            appliedCredit: "RCT-3",
            fromCredit: true,
          },
          {
            ...payment("p-unapplied", null),
            amount: { minor: 50_000, currency: "USD" },
            voidedAt: "2026-11-05T10:00:00.000Z",
            fromCredit: true,
          },
          {
            ...payment("p-back", null),
            amount: { minor: 20_000, currency: "USD" },
            voidedAt: "2026-11-05T10:00:00.000Z",
          },
          {
            ...payment("p-cn", null, null, "CN/26-27/001"),
            amount: { minor: 120_000, currency: "USD" },
            withheld: true,
            creditNote: { key: "CN-1", number: "CN/26-27/001" },
          },
        ] as never,
      }),
      invoices,
      now,
    );
    expect(view.credited).toBe("$1,200.00");
    expect(view.creditOffer).toEqual({
      receipt: "RCT-3",
      line: "Apply $1,200.00 credit from 4 Nov?",
      title: "Set the $1,200.00 credit from 4 Nov against INV-14?",
      detail: "$2,600.00 stays owed.",
      action: "Apply",
    });
    expect(view.payments[0]?.splitCredit).toEqual({
      key: "BNK-4",
      line: "From BNK-4 with other invoices",
      title: "Undo everything BNK-4 paid?",
      detail: "Each invoice owes again, its credit goes, and BNK-4 is Unexplained again.",
      action: "Undo",
    });
    expect(view.payments[1]?.appliedCredit).toEqual({
      key: "RCT-3",
      title: "Un-apply the $1,200.00 credit?",
      detail: "It goes back to Tidewater Freight's credit.",
      action: "Un-apply",
    });
    // Un-applied, a credit's payment went back to that credit; a taken-back one was taken back.
    expect(view.payments.map((one) => one.voidedLine)).toEqual([
      null,
      null,
      "Un-applied, back in credit",
      "Taken back",
      null,
    ]);
    expect(view.payments[4]).toMatchObject({
      tds: false,
      note: null,
      receipt: null,
      creditNote: { key: "CN-1", number: "CN/26-27/001", label: "Credit note CN/26-27/001" },
    });
    expect(
      kinInvoiceActions(view, invoices, {
        render: true,
        issue: true,
        receipt: true,
        creditNote: true,
      }).creditNote,
    ).toBe(true);
    expect(
      kinInvoiceActions(
        kinInvoiceView(
          invoice({ state: "done", balance: { minor: 0, currency: "USD" } }),
          invoices,
          now,
        ),
        invoices,
        { render: true, issue: true, receipt: true, creditNote: true },
      ).creditNote,
    ).toBe(false);
  });
});

describe("credit notes", () => {
  it("reads draft, issued and void credit notes with their confirms, actions and draft check", () => {
    const base = {
      recordId: KinRecordId.make("rec-cn"),
      orgId,
      key: "CN-1",
      title: "Credit note for INV-12",
      state: "open" as const,
      list: KinListId.make("credit_notes"),
      amount: { minor: 120_000, currency: "USD" },
      party: { recordId: KinRecordId.make("rec-tf"), key: "C-9", title: "Tidewater Freight" },
      fields: { invoice: "INV-12", reason: "Scope reduced" },
      links: [
        {
          kind: "record",
          relation: "relates",
          target: "rec-inv-12",
          record: { recordId: "rec-inv-12", key: "INV-12", title: "Freight" },
          number: "INV/26-27/012",
        },
        {
          kind: "record",
          relation: "relates",
          target: "rec-doc-7",
          record: { recordId: "rec-doc-7", key: "D-7", title: "Credit note CN-1" },
        },
      ],
      changes: [],
      notes: "",
    } as unknown as KinRecordDetail;

    const draft = kinCreditNoteView(base);
    expect(draft).toMatchObject({
      state: "draft",
      stateLabel: "Draft",
      takesOff: "Takes $1,200.00 off INV/26-27/012",
      documents: [{ key: "D-7", title: "Credit note CN-1" }],
    });
    expect(draft.issueAsk("CN/26-27/001")).toEqual({
      title: "Issue CN/26-27/001?",
      detail: "It takes $1,200.00 off what Tidewater Freight owes on INV/26-27/012.",
      action: "Issue",
    });
    expect(kinCreditNoteActions(draft, { issue: true, render: true })).toEqual({
      issue: true,
      void: true,
      makePdf: true,
    });

    const issued = kinCreditNoteView({
      ...base,
      state: "waiting",
      fields: { ...base.fields, number: "CN/26-27/001" },
    });
    expect(issued).toMatchObject({
      state: "issued",
      stateLabel: "Issued",
      heading: "CN/26-27/001",
      voidAsk: {
        title: "Void CN/26-27/001?",
        detail: "INV/26-27/012 owes the $1,200.00 again. Its number is kept.",
        action: "Void",
        destructive: true,
      },
    });
    expect(kinCreditNoteActions(issued, { issue: true, render: true })).toEqual({
      issue: false,
      void: true,
      makePdf: true,
    });

    const voided = kinCreditNoteView({
      ...base,
      state: "dropped",
      fields: { ...base.fields, number: "CN/26-27/001" },
    });
    expect(voided.stateLabel).toBe("Void");
    expect(voided.takesOff).toBeNull();
    expect(kinCreditNoteActions(voided, { issue: true, render: true })).toEqual({
      issue: false,
      void: false,
      makePdf: false,
    });

    const owed = { minor: 200_000, currency: "USD" };
    expect(kinCreditNoteDraftCheck("1,200", " Scope reduced ", owed)).toEqual({
      ok: true,
      amount: { minor: 120_000, currency: "USD" },
      reason: "Scope reduced",
    });
    expect(kinCreditNoteDraftCheck("3,000", "Too much", owed)).toMatchObject({ ok: false });
    expect(kinCreditNoteDraftCheck("1,200", "   ", owed)).toMatchObject({ ok: false });
  });
});

describe("kinInvoiceMissingClient", () => {
  it("opens the invoice's client when its missing tax details stopped the invoice", () => {
    const party = { key: "C-4", title: "Invented Foods" };
    const reason =
      "Nothing was made: the client has no place of supply: give it a GSTIN or a place of supply";
    expect(kinInvoiceMissingClient(reason, party)).toEqual({ key: "C-4", name: "Invented Foods" });
    expect(kinInvoiceMissingClient("Avalon Flow couldn't make it.", party)).toBeNull();
    expect(kinInvoiceMissingClient(reason, null)).toBeNull();
  });
});

describe("kinInvoiceActions", () => {
  const all = { render: true, issue: true, receipt: true };
  it.each([
    ["a draft", { void: false, number: null }, all, { make: true, issue: true, void: true }],
    ["an issued one", { void: false, number: "Q/1" }, all, { issue: false, void: true }],
    ["a void one", { void: true, number: "Q/1" }, all, { make: false, void: false, unvoid: true }],
    [
      "a device that may only read",
      { void: false, number: null },
      { render: false, issue: false, receipt: false },
      { make: false, issue: false, void: false, unvoid: false, receipt: false },
    ],
  ])("offers what fits %s", (_name, view, allowed, expected) => {
    expect(kinInvoiceActions(view, invoices, allowed)).toMatchObject(expected);
  });

  it("offers no number in a list that doesn't number its entries", () => {
    const plain = { ...invoices, numbering: undefined };
    expect(kinInvoiceActions({ void: false, number: null }, plain, all)).toMatchObject({
      issue: false,
      void: false,
    });
  });

  it("takes payments only once a draft of a numbered list is issued", () => {
    const draft = { void: false, number: null };
    expect(kinInvoiceDraftNote({ state: "open" }, draft, invoices)).toBe(
      KIN_INVOICES.payAfterIssue,
    );
    expect(kinInvoiceDraftNote({ state: "waiting" }, { ...draft, number: "Q/1" }, invoices)).toBe(
      null,
    );
    expect(kinInvoiceDraftNote({ state: "open" }, draft, { numbering: undefined })).toBe(null);
  });
});

describe("kinIssuedAmountQuestion", () => {
  const lakh = (minor: number) => ({ minor, currency: "INR" });
  it("asks before an issued invoice's total changes, naming both totals", () => {
    expect(kinIssuedAmountQuestion(invoice({}), lakh(9_000_000))).toEqual({
      title: KIN_INVOICES.amountTitle,
      message:
        "QST/2026-27/008 was issued for ₹1,00,000.00. Change its total to ₹90,000.00? Its number stays, and the change is kept in its history with your name.",
      confirm: KIN_INVOICES.amountConfirm,
    });
    const sent = invoice({
      sent: [
        {
          to: ["accounts@client.test"],
          subject: "Invoice",
          at: "2026-11-10T05:00:00Z",
          threadId: null,
        },
      ],
    });
    expect(kinIssuedAmountQuestion(sent, null)?.message).toBe(
      "QST/2026-27/008 was issued and sent for ₹1,00,000.00. Change its total to no amount? Your client's copy still says ₹1,00,000.00. The change is kept in its history with your name.",
    );
  });

  it.each([
    ["a draft", invoice({ fields: {}, title: "Website build" }), lakh(9_000_000)],
    ["a void invoice", invoice({ state: "dropped" }), lakh(9_000_000)],
    ["the same total", invoice({}), lakh(10_000_000)],
    ["another list", invoice({ list: KinListId.make("expenses") }), lakh(9_000_000)],
  ])("asks nothing for %s", (_name, item, next) => {
    expect(kinIssuedAmountQuestion(item, next)).toBeNull();
  });
});

describe("receipts", () => {
  it("offers India's UPI and UTR to a company in India or with no country, as before countries", () => {
    const form = (country: string | null | undefined) => [
      kinReceiptModes(country).some((mode) => mode.value === "upi"),
      kinReceiptReferencePlaceholder(country),
    ];
    const india = [true, "UTR or cheque number"];
    expect([form("IN"), form(null), form(undefined), form("GB")]).toEqual([
      india,
      india,
      india,
      [false, "Payment reference"],
    ]);
  });

  const receipt = (patch: Partial<KinReceipt>): KinReceipt =>
    ({
      key: "RCT-3",
      number: "R/26-27/003",
      state: "done",
      receivedOn: "2026-11-10",
      amount: { minor: 2_500_000, currency: "INR" },
      receivedFrom: { recordId: "rec-acme", key: "C-1", title: "Acme Foods" },
      towards: "Advance for the website build",
      mode: null,
      reference: null,
      invoice: null,
      invoiceNumber: null,
      paymentId: null,
      advance: true,
      document: { key: "D-11", title: "Receipt R/26-27/003" },
      ...patch,
    }) as KinReceipt;

  it("lets an unapplied advance be set against an invoice, and nothing else", () => {
    expect(kinReceiptView(receipt({}), now)).toMatchObject({
      heading: "R/26-27/003",
      amount: "₹25,000.00",
      advance: true,
      applied: "Not set against an invoice yet",
      settable: { party: "C-1" },
      document: "D-11",
    });
    expect(kinReceiptView(receipt({ invoice: "INV-8" as never }), now)).toMatchObject({
      applied: "Set against INV-8",
      settable: null,
    });
    expect(
      kinReceiptView(receipt({ invoice: "INV-8" as never, towards: "Invoice INV-8" }), now).towards,
    ).toBeNull();
    expect(
      kinReceiptView(receipt({ invoice: "INV-8" as never, invoiceNumber: "INV/26-27/008" }), now)
        .applied,
    ).toBe("Set against INV/26-27/008");
    expect(kinReceiptView(receipt({ state: "dropped" }), now)).toMatchObject({
      void: true,
      settable: null,
    });
    expect(kinReceiptView(receipt({ receivedFrom: null }), now).settable).toBeNull();
    expect(kinReceiptView(receipt({ advance: false, number: null }), now)).toMatchObject({
      heading: "RCT-3",
      applied: null,
      settable: null,
    });
  });

  it("says an advance was set against its invoice, not made again", () => {
    expect(kinReceiptNotice({ receipt: receipt({}), problems: [] })).toBe(
      "Receipt R/26-27/003 made.",
    );
    expect(
      kinReceiptNotice({ receipt: receipt({ invoice: "INV-8" as never }), problems: ["no font"] }),
    ).toBe(
      "Receipt R/26-27/003 is set against INV-8. The receipt and its number stand, but Avalon Flow couldn't make its PDF: no font",
    );
    expect(
      kinReceiptNotice({
        receipt: receipt({ invoice: "INV-8" as never, invoiceNumber: "INV/26-27/008" }),
        problems: [],
      }),
    ).toBe("Receipt R/26-27/003 is set against INV/26-27/008.");
  });

  it("makes an advance's receipt from what was typed, or says what is missing", () => {
    const draft = {
      ...kinAdvanceDraft("2026-11-12"),
      party: "C-1" as never,
      towards: "  Phase 1 ",
    };
    expect(kinAdvanceInput(orgId, { ...draft, amount: "25,000" }, "INR", "req-1")).toEqual({
      ok: true,
      input: {
        orgId,
        advance: {
          client: "C-1",
          amount: { minor: 2_500_000, currency: "INR" },
          receivedOn: "2026-11-12",
        },
        towards: "Phase 1",
        clientRequestId: "req-1",
      },
    });
    expect(kinAdvanceInput(orgId, draft, "INR", "req-1")).toMatchObject({ ok: false });
  });
});

describe("kinListSend refusals", () => {
  const refused = (reason: KinChatError["reason"], message: string) =>
    kinListSend({
      online: () => true,
      send: async () =>
        AsyncResult.failure(Cause.fail(new KinChatError({ reason, message }))) as never,
    });

  it.each([
    [
      "not_allowed",
      "That retry key already created a different entry.",
      "This was already sent once with different details. Close it and start again.",
    ],
    ["not_allowed", "Only the owner can see Work yet.", "Only the owner can see Work yet."],
    [
      "limit",
      "Too many chats are open on this device. Close some and try again.",
      "Too many chats are open on this device. Close some and try again.",
    ],
    ["limit", "kin_work over cap", "That didn't go through. Check the details."],
  ] as const)("shows %s (%s) in plain words", async (reason, message, shown) => {
    expect(await refused(reason, message)).toMatchObject({ ok: false, problem: shown });
  });
});

describe("an invoice's own page", () => {
  it("is named by what it is for, with its number and client in one quiet line", () => {
    const view = kinInvoiceView(invoice({}), invoices, now);
    expect(kinInvoiceHead(view, "Orbit Dental Care")).toEqual({
      title: "Website build",
      quiet: "QST/2026-27/008 · Orbit Dental Care",
    });
    const draft = kinInvoiceView(
      invoice({ title: "Website build", fields: {}, state: "open" }),
      invoices,
      now,
    );
    expect(kinInvoiceHead(draft, null)).toEqual({ title: "Website build", quiet: null });
  });

  it("leads an issued invoice with what is still due, as the host sent it", () => {
    const item = invoice({ received: { minor: 4_000_000, currency: "INR" } });
    expect(kinInvoiceDue(item, kinInvoiceView(item, invoices, now))).toEqual({
      figure: "₹60,000.00",
      line: "₹40,000.00 received of ₹1,00,000.00",
    });
    const untouched = invoice({ balance: { minor: 10_000_000, currency: "INR" } });
    expect(kinInvoiceDue(untouched, kinInvoiceView(untouched, invoices, now))).toEqual({
      figure: "₹1,00,000.00",
      line: null,
    });
    const settled = invoice({ balance: { minor: 0, currency: "INR" }, state: "done" });
    expect(kinInvoiceDue(settled, kinInvoiceView(settled, invoices, now))).toBeNull();
    const draft = invoice({ title: "Website build", fields: {}, state: "open" });
    expect(kinInvoiceDue(draft, kinInvoiceView(draft, invoices, now))).toBeNull();
  });

  // The card and Money home owe nothing on a Draft or a Paid invoice, whatever its balance; what
  // came in still shows, and nothing at all is no ₹0.00 row.
  it.each([
    ["a numbered Draft with money received", "open", 3_000_000, "₹30,000.00"],
    ["a Paid invoice with no payment recorded", "done", 0, null],
  ] as const)("shows nothing due on %s", (_, state, minor, shown) => {
    const item = invoice({ state, received: { minor, currency: "INR" } });
    const view = kinInvoiceView(item, invoices, now);
    expect([kinInvoiceDue(item, view), view.balance, view.received]).toEqual([null, null, shown]);
  });

  it("shows the newest three payments, then folds the rest into one counted row", () => {
    const eight = ["p8", "p7", "p6", "p5", "p4", "p3", "p2", "p1"];
    expect(kinInvoicePaymentsFold(eight, false)).toEqual({
      shown: ["p8", "p7", "p6"],
      earlier: "Earlier payments · 5",
      hide: null,
    });
    expect(kinInvoicePaymentsFold(eight, true)).toEqual({
      shown: eight,
      earlier: null,
      hide: "Hide earlier payments",
    });
    expect(kinInvoiceHistoryFold(eight, false).earlier).toBe("Earlier · 5");
    expect(kinInvoicePaymentsFold(["p2", "p1"], false)).toEqual({
      shown: ["p2", "p1"],
      earlier: null,
      hide: null,
    });
  });

  it("starts Record payment at the balance and names the amount on its button", () => {
    const left = { minor: 2_720_000, currency: "INR" };
    const start = kinPaymentStart(left, "2026-11-30");
    expect(start).toEqual({ amount: "27200", paidOn: "2026-11-30", note: "", tds: "" });
    expect(kinPaymentSaveLabel(start, left)).toBe("Record ₹27,200.00 received");
    expect(kinPaymentSaveLabel({ ...start, amount: "20000" }, left)).toBe(
      "Record ₹20,000.00 received",
    );
    // Nothing readable, or more than is owed: the button says what it does, with no amount.
    expect(kinPaymentSaveLabel({ ...start, amount: "" }, left)).toBe("Record payment");
    expect(kinPaymentSaveLabel({ ...start, amount: "90000" }, left)).toBe("Record payment");
  });
});
