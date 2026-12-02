// @effect-diagnostics globalDate:off - Fixtures read a batch's day against a fixed now.
import {
  KinBillsKeepReadChanged,
  KinChatError,
  parseKinMoney,
  type KinAttachment,
  type KinBillBatchSummary,
  type KinBillRow,
  type KinBillsAddResult,
  type KinBillsListResult,
  type KinRecordKey,
  type KinWidget,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_BILLS,
  createKinBillBatchesList,
  kinBillBatchCardView,
  kinBillBatchItems,
  kinBillBatchSentence,
  kinBillCardButtons,
  kinBillCardKeep,
  kinBillReader,
  kinBillExpenseStart,
  kinBillFileRefusal,
  kinBillFixFirstNeed,
  kinBillFixInput,
  kinBillFixNeeds,
  kinBillFixStart,
  kinBillFixStillNeeded,
  kinBillName,
  kinBillsUnreadAgain,
  kinBillReviewCounts,
  kinBillRowView,
  kinBillRowViews,
  kinBillsAddingStart,
  kinBillsCanKeepAll,
  kinBillsButton,
  kinBillsEntry,
  kinBillsKeptAll,
  kinBillsOutcome,
  kinBillsSend,
  kinBillUploadBatch,
  kinBillUploadText,
  kinBillsStep,
  type KinBillsAdding,
  type KinBillsEvent,
} from "./kinBills.ts";

const SHA = (n: number) => String(n).padStart(64, "0");

const row = (overrides: Partial<KinBillRow> = {}): KinBillRow =>
  ({
    sha256: SHA(1),
    batchId: "b-1",
    file: {
      attachmentId: "kin-chat-1",
      name: "sample-cloud.jpg",
      mimeType: "image/jpeg",
      chatId: "chat-1",
      messageId: "m-1",
    },
    state: "read",
    read: {},
    expense: { key: "EXP-4", rev: 2, title: "Sample Cloud, Nov 2026" },
    addedAt: "2026-11-24T09:00:00.000Z",
    ...overrides,
  }) as KinBillRow;

describe("a bill on the review list", () => {
  it("says its state and offers what that state allows", () => {
    const cases: ReadonlyArray<[Partial<KinBillRow>, string, ReadonlyArray<string>]> = [
      [{ state: "reading", expense: undefined }, "Reading…", []],
      [{ state: "read" }, "Read", ["keep", "edit", "drop"]],
      [{ state: "kept" }, "Kept", ["openExpense"]],
      [{ state: "dropped" }, "Dropped", ["openExpense"]],
      [
        { state: "duplicate", expense: undefined, duplicateOf: { key: "EXP-2", title: "Fuel" } },
        "Looks like EXP-2 Fuel",
        ["addAnyway", "dismiss", "openDuplicate"],
      ],
      [
        { state: "unreadable", expense: undefined, problem: "Couldn't read: amount" },
        "Couldn't read this one",
        ["byHand", "readAgain", "dismiss"],
      ],
    ];
    for (const [overrides, label, actions] of cases) {
      const view = kinBillRowView(row(overrides));
      expect(view.label).toBe(label);
      expect(view.actions).toEqual(actions);
    }
    // The host's own sentence, as it wrote it; Read again only where reading again can change it.
    const unread: ReadonlyArray<[string, "amount" | "date" | null, ReadonlyArray<string>]> = [
      [
        "Couldn't read: currency. Finance: No currency printed.",
        null,
        ["byHand", "readAgain", "dismiss"],
      ],
      ["Finance: The photo is blurred.", null, ["byHand", "readAgain", "dismiss"]],
      ["The amount is far above the rest of Expenses: check it.", "amount", ["byHand", "dismiss"]],
      ["The date is after today: check it.", "date", ["byHand", "dismiss"]],
      ["The date is more than ten years back: check it.", "date", ["byHand", "dismiss"]],
    ];
    const LABEL = {
      amount: "Check the amount",
      date: "Check the date",
    } as const;
    for (const [problem, check, actions] of unread) {
      const view = kinBillRowView(
        row({
          state: "unreadable",
          expense: undefined,
          problem,
          ...(check === null ? {} : { readClean: true, check }),
        }),
      );
      // A clean read waiting on a check says which figure; only a bill not read says it couldn't be.
      expect([view.label, view.problem, view.actions]).toEqual([
        check === null ? "Couldn't read this one" : LABEL[check],
        problem,
        actions,
      ]);
    }
    // A photo of a kind Kin can't read reads the same again: entered by hand or dismissed.
    const kind = kinBillRowView(
      row({
        state: "unreadable",
        expense: undefined,
        problem: "Avalon Flow can't read this kind of photo: add it as a JPEG or PNG.",
        wrongKind: true,
      }),
    );
    expect([kind.label, kind.actions]).toEqual(["Couldn't read this one", ["byHand", "dismiss"]]);
    // Anything read at all is fixed in place, with what was read; by hand is for a blank read.
    const partly: ReadonlyArray<[Partial<KinBillRow>, ReadonlyArray<string>]> = [
      [
        { problem: "Couldn't read: date", read: { vendor: "Harbor Cafe", amount: "1200" } },
        ["fix", "readAgain", "dismiss"],
      ],
      [
        { problem: "Finance: The photo is blurred.", read: { number: "HC-12" } },
        ["fix", "readAgain", "dismiss"],
      ],
      [
        {
          problem: "The amount is far above the rest of Expenses: check it.",
          readClean: true,
          check: "amount",
          read: { vendor: "Harbor Cafe", amount: "120000", currency: "INR", date: "2026-11-06" },
        },
        ["fix", "dismiss"],
      ],
      [
        { problem: "Couldn't read: amount", read: { vendor: "  " } },
        ["byHand", "readAgain", "dismiss"],
      ],
    ];
    for (const [overrides, actions] of partly)
      expect(
        kinBillRowView(row({ state: "unreadable", expense: undefined, ...overrides })).actions,
      ).toEqual(actions);
    expect(KIN_BILLS.action.fix).toBe("Fix and keep");
    expect(kinBillRowView(row({ state: "unreadable", problem: "It is for 0" })).problem).toBe(
      "It is for 0",
    );
    // A problem shows only on a bill that couldn't be read.
    expect(kinBillRowView(row({ state: "read", problem: "old" })).problem).toBeNull();
  });

  it("leaves every blank the reader left empty, and shows money in its own currency", () => {
    const view = kinBillRowView(
      row({ read: { vendor: "Tidewater Freight", amount: "1250", currency: "USD" } }),
    );
    expect(view.fields.map((field) => [field.key, field.value])).toEqual([
      ["vendor", "Tidewater Freight"],
      ["date", null],
      ["amount", "$1,250.00"],
      ["tax", null],
      ["category", null],
      ["number", null],
    ]);
    const money = (read: KinBillRow["read"]) =>
      kinBillRowView(row({ read }))
        .fields.filter((field) => field.key === "amount" || field.key === "tax")
        .map((field) => field.value);
    // Plain numbers in the bill's own currency, whatever the company's, through the one formatter.
    expect(money({ amount: "1200.50", tax: "60.03", currency: "CAD" })).toEqual([
      "CA$1,200.50",
      "CA$60.03",
    ]);
    expect(money({ amount: "1200", tax: "180", currency: "PKR" })).toEqual([
      "PKR\u00a01,200",
      "PKR\u00a0180",
    ]);
    expect(money({ amount: "-500", currency: "EUR" })).toEqual(["−€500.00", null]);
    // No currency printed: the figure as read, no currency guessed.
    expect(money({ amount: "4999" })).toEqual(["4999", null]);
    // A figure the host couldn't read in its currency stays as read, never converted.
    expect(money({ amount: "1200.50", currency: "PKR" })).toEqual(["1200.50 PKR", null]);
    expect(money({ amount: "€20", currency: "INR" })).toEqual(["€20 INR", null]);
    expect(money({ amount: "  " })).toEqual([null, null]);
    // Kin took the company's currency where none was printed: said beside the figures.
    expect(view.currencyNote).toBeNull();
    expect(
      kinBillRowView(row({ read: { amount: "800", currency: "INR", currencyAssumed: true } }))
        .currencyNote,
    ).toBe("No currency printed: read as INR");
    expect(
      kinBillRowView(row({ read: { amount: "12", currency: "AED", currencyAssumed: true } }))
        .currencyNote,
    ).toBe("No currency printed: read as AED");
  });

  it("shows a kept or dropped bill as its expense stands, and one still to keep as read", () => {
    const read = {
      vendor: "Granite Furniture",
      date: "2026-11-21",
      amount: "980000000",
      currency: "INR",
      tax: "9",
      number: "9042",
    };
    const expense = {
      key: "EXP-8",
      rev: 3,
      title: "Granite Furniture, Nov 2026",
      vendor: "Granite Furniture Mart",
      date: "2026-11-20",
      amount: { minor: 980_000, currency: "INR" },
    };
    const shown = (overrides: Partial<KinBillRow>) =>
      kinBillRowView(row({ read, expense, ...overrides })).fields.map((field) => field.value);
    const asExpense = ["Granite Furniture Mart", "Nov 20, 2026", "₹9,800.00", null, null, "9042"];
    expect(shown({ state: "kept" })).toEqual(asExpense);
    expect(shown({ state: "dropped" })).toEqual(asExpense);
    expect(shown({ state: "read" })).toEqual([
      "Granite Furniture",
      "Nov 21, 2026",
      "₹98,00,00,000.00",
      "₹9.00",
      null,
      "9042",
    ]);
    // A host that sends no figures for the expense: what was read, as before.
    expect(shown({ state: "kept", expense: { key: "EXP-8", rev: 3, title: "Granite" } })).toEqual([
      "Granite Furniture",
      "Nov 21, 2026",
      "₹98,00,00,000.00",
      "₹9.00",
      null,
      "9042",
    ]);
  });

  it("shows the smaller copy when the host has one, and opens the original", () => {
    const original = row().file;
    const preview = { ...original, attachmentId: "kin-bill-preview-1" };
    const view = kinBillRowView(row({ preview }));
    expect([view.picture, view.file]).toEqual([preview, original]);
    // An older host, a PDF, or no copy yet: the original both ways.
    expect(kinBillRowView(row()).picture).toEqual(original);
  });

  it("says a bill missing only its date needs its date, not that it couldn't be read", () => {
    const dateOnly = {
      state: "unreadable",
      expense: undefined,
      problem: "Couldn't read: date",
      read: { vendor: "Harbor Power", amount: "84.20", currency: "USD", number: "HP-118" },
    } as const;
    const view = kinBillRowView(row(dateOnly));
    expect([view.label, view.problem, view.actions]).toEqual([
      "Needs its date",
      "Every other figure was read: fix the date and keep it, or read it again.",
      ["fix", "readAgain", "dismiss"],
    ]);
    expect(view.accessibilityLabel).not.toContain("Couldn't read");
    // The reading agent's own words about it stay whole.
    const said = "Couldn't read: date. Finance: The date is torn off.";
    expect(kinBillRowView(row({ ...dateOnly, problem: said }))).toMatchObject({
      label: "Needs its date",
      problem: said,
    });
    // Anything else missing too, or a date that was read, is still a bill not read.
    for (const other of [
      { ...dateOnly, problem: "Couldn't read: date, amount" },
      { ...dateOnly, read: { vendor: "Harbor Power", currency: "USD" } },
      { ...dateOnly, read: { ...dateOnly.read, date: "2026-11-02" } },
    ])
      expect(kinBillRowView(row(other)).label).toBe("Couldn't read this one");
    // A clean read whose date is in question already says so.
    expect(
      kinBillRowView(
        row({
          ...dateOnly,
          problem: "The date is after today: check it.",
          readClean: true,
          check: "date",
          read: { ...dateOnly.read, date: "2027-01-02" },
        }),
      ).label,
    ).toBe("Check the date");
  });

  it("carries why Keep all left it", () => {
    const skipped = new Map([[SHA(1), "Already kept."]]);
    expect(kinBillRowView(row(), { skipped }).skipped).toBe("Already kept.");
    expect(kinBillRowView(row({ sha256: SHA(2) }), { skipped }).skipped).toBeNull();
  });

  it("shows To pay on the kept mail row only while the expense is open", () => {
    const mail = { from: "billing@inkspot.example", receivedAt: "2026-11-24T22:30:00.000Z" };
    const expense = row().expense!;
    expect(
      kinBillRowView(row({ state: "kept", mail, expense: { ...expense, state: "open" } })).label,
    ).toBe("Kept · to pay");
    expect(
      kinBillRowView(row({ state: "kept", mail, expense: { ...expense, state: "done" } })).label,
    ).toBe("Kept");
    expect(kinBillRowView(row({ state: "kept", mail })).label).toBe("Kept");
  });

  it("says who mailed it and the day it arrived, in the reader's own zone", () => {
    const mail = { from: "billing@inkspot.example", receivedAt: "2026-11-24T22:30:00.000Z" };
    const line = (zone: string) =>
      kinBillRowView(row({ mail }), { zone, locale: "en-GB" }).mailLine;
    expect(line("UTC")).toBe(
      "Read by Avalon Flow from a mail from billing@inkspot.example, received 24 Nov.",
    );
    expect(line("Asia/Kolkata")).toBe(
      "Read by Avalon Flow from a mail from billing@inkspot.example, received 25 Nov.",
    );
    expect(kinBillRowView(row({ mail }), { zone: "UTC" }).accessibilityLabel).toContain(
      "Read by Avalon Flow from a mail from billing@inkspot.example",
    );
    expect(kinBillRowView(row()).mailLine).toBeNull();
  });
});

describe("telling bills on one review apart", () => {
  const mailed = (n: number, read: KinBillRow["read"]) =>
    row({
      sha256: SHA(n),
      file: {
        ...row().file,
        attachmentId: `kin-mail-${n}`,
        name: "Mail from billing@inkspot.example, 27 Nov.txt",
        mimeType: "text/plain",
      },
      read,
      mail: { from: "billing@inkspot.example", receivedAt: "2026-11-27T08:00:00.000Z" },
    });

  it("names each by vendor and amount once read, else as the host names it, else by its number", () => {
    const views = kinBillRowViews([
      mailed(1, { vendor: "Inkspot Cloud", amount: "49", currency: "USD" }),
      mailed(2, { vendor: "Inkspot Cloud", amount: "120", currency: "USD" }),
      mailed(3, {}),
      mailed(4, { vendor: "Inkspot Cloud" }),
      { ...mailed(5, {}), name: "Photo 3 · bill 2 of 3" },
    ]);
    expect(views.map((view) => view.name)).toEqual([
      "Inkspot Cloud, $49.00",
      "Inkspot Cloud, $120.00",
      "Bill 3",
      "Bill 4",
      "Photo 3 · bill 2 of 3",
    ]);
    // Read aloud and on its receipt line by the host's name, else the file's.
    expect(views.map((view) => kinBillName(view.row))).toEqual([
      ...Array(4).fill("Mail from billing@inkspot.example, 27 Nov.txt"),
      "Photo 3 · bill 2 of 3",
    ]);
    expect(views[4]!.accessibilityLabel.startsWith("Photo 3 · bill 2 of 3. ")).toBe(true);
  });

  it("adds the number when two read the same", () => {
    const same = { vendor: "Inkspot Cloud", amount: "49", currency: "USD" };
    expect(kinBillRowViews([mailed(1, same), mailed(2, same)]).map((view) => view.name)).toEqual([
      "Inkspot Cloud, $49.00, bill 1",
      "Inkspot Cloud, $49.00, bill 2",
    ]);
  });

  it("shows a mailed bill's text as a file, and only a picture as a picture", () => {
    expect(kinBillRowViews([mailed(1, {})])[0]!.asFile).toBe(true);
    expect(kinBillRowView(row()).asFile).toBe(false);
    const pdf = { ...row().file, name: "bill.pdf", mimeType: "application/pdf" };
    expect(kinBillRowView(row({ file: pdf })).asFile).toBe(true);
  });

  it("says once that Kin couldn't read a bill", () => {
    for (const problem of ["Avalon Flow could not read this one", "Kin could not read this one"]) {
      const generic = kinBillRowView(row({ state: "unreadable", problem }));
      expect([generic.label, generic.problem]).toEqual(["Couldn't read this one", null]);
      expect(generic.accessibilityLabel).not.toContain("could not read");
    }
    const why = kinBillRowView(row({ state: "unreadable", problem: "It is for 0" }));
    expect(why.problem).toBe("It is for 0");
  });
});

describe("the files an add takes", () => {
  it("takes photos and PDFs and says why for anything else, before uploading", () => {
    expect(kinBillFileRefusal({ name: "a.jpg", mimeType: "image/jpeg" })).toBeNull();
    expect(kinBillFileRefusal({ name: "a.heic", mimeType: "image/heic" })).toBeNull();
    expect(kinBillFileRefusal({ name: "bill.PDF", mimeType: "application/pdf" })).toBeNull();
    expect(kinBillFileRefusal({ name: "bill.pdf", mimeType: "" })).toBeNull();
    expect(kinBillFileRefusal({ name: "rates.xlsx", mimeType: "" })).toBe(KIN_BILLS.notABill);
    expect(kinBillFileRefusal({ name: "notes.txt", mimeType: "text/plain" })).toBe(
      KIN_BILLS.notABill,
    );
  });

  it("refuses past a hundred, one by one", () => {
    const files = Array.from({ length: 101 }, (_, n) => ({
      id: `f${n}`,
      name: `${n}.jpg`,
      mimeType: "image/jpeg",
      source: n,
    }));
    const state = kinBillsStep(kinBillsAddingStart<number>(), { _tag: "chose", files });
    expect(state.files.at(-1)?.upload).toEqual({ _tag: "refused", reason: KIN_BILLS.tooMany });
    expect(kinBillsButton(state).count).toBe(100);
  });
});

const attachment = (id: string): KinAttachment => ({
  type: "image",
  id,
  name: `${id}.jpg`,
  mimeType: "image/jpeg",
  sizeBytes: 10,
});

const answered = (added: ReadonlyArray<string>): KinBillsAddResult => ({
  batchId: "b-1",
  chatId: "chat-1" as KinBillsAddResult["chatId"],
  widgetId: "bills:b-1" as KinBillsAddResult["widgetId"],
  added: added.map((name, n) => ({ name, sha256: SHA(n) })),
  already: [],
  refused: [],
});

/** A dialog's state held the way the hook holds it, for `kinBillsSend` to drive. */
function harness(names: ReadonlyArray<string>) {
  let state: KinBillsAdding<string> = kinBillsStep(kinBillsAddingStart<string>(), {
    _tag: "chose",
    files: names.map((name) => ({ id: name, name, mimeType: "image/jpeg", source: name })),
  });
  let ids = 0;
  return {
    state: () => state,
    dispatch: (event: KinBillsEvent<string>) => {
      state = kinBillsStep(state, event);
    },
    newId: () => `request-${++ids}`,
  };
}

describe("adding bills", () => {
  it("goes on past a file that fails to upload, and adds the rest in one request", async () => {
    const held = harness(["a", "b", "c"]);
    const sent: Array<{ ids: ReadonlyArray<string>; requestId: string }> = [];
    const result = await kinBillsSend({
      ...held,
      upload: async (source) => {
        if (source === "b") throw new Error("The connection dropped.");
        return attachment(source);
      },
      add: async (attachments, requestId) => {
        sent.push({ ids: attachments.map((one) => one.id), requestId });
        return { ok: true, value: answered(["a", "c"]) };
      },
    });
    expect(result?.batchId).toBe("b-1");
    expect(sent).toEqual([{ ids: ["a", "c"], requestId: "request-1" }]);
    expect(held.state().files.map((file) => file.upload._tag)).toEqual([
      "added",
      "failed",
      "added",
    ]);
    expect(held.state().files[1]?.upload).toEqual({
      _tag: "failed",
      problem: "The connection dropped.",
    });
    // The one left is the button's; with a file that didn't go in, the dialog stays open.
    expect(kinBillsButton(held.state())).toMatchObject({ count: 1, label: "Scan 1 bill" });
    expect(kinBillsOutcome(held.state())).toMatchObject({ review: "b-1", close: false });
  });

  it("sends a retried add with the same request id, and new files with a new one", async () => {
    const held = harness(["a", "b"]);
    const sent: Array<string> = [];
    const answers = [
      { ok: false as const, problem: "Couldn't reach Avalon Flow." },
      { ok: true as const, value: answered(["a", "b"]) },
    ];
    const run = () =>
      kinBillsSend({
        ...held,
        upload: async (source) => attachment(source),
        add: async (_attachments, requestId) => {
          sent.push(requestId);
          return answers.shift() ?? { ok: false, problem: "none" };
        },
      });
    await run();
    expect(held.state().problem).toBe("Couldn't reach Avalon Flow.");
    expect(kinBillsButton(held.state())).toMatchObject({ count: 2, disabled: false });
    await run();
    expect(sent).toEqual(["request-1", "request-1"]);
    expect(kinBillsOutcome(held.state())).toEqual({
      review: "b-1",
      close: true,
      lines: [],
      dropped: [],
    });

    held.dispatch({
      _tag: "chose",
      files: [{ id: "c", name: "c", mimeType: "image/jpeg", source: "c" }],
    });
    answers.push({ ok: true, value: answered(["c"]) });
    await run();
    expect(sent.at(-1)).not.toBe("request-1");
  });

  it("stays open to say what was already added or refused", () => {
    const state = kinBillsStep(harness(["a"]).state(), {
      _tag: "added",
      result: {
        ...answered([]),
        already: [{ name: "a.jpg", sha256: SHA(3) }],
        refused: [{ name: "b.txt", reason: "Only photos and PDFs are read as bills." }],
      },
    });
    expect(kinBillsOutcome(state)).toEqual({
      review: null,
      close: false,
      lines: ["Already added before: a.jpg.", "b.txt: Only photos and PDFs are read as bills."],
      dropped: [],
    });
  });

  it("says which file's expense was dropped, with that expense, and offers it no other add", async () => {
    const held = harness(["a", "b", "c"]);
    await kinBillsSend({
      ...held,
      upload: async (source) => attachment(source),
      add: async () => ({
        ok: true,
        value: {
          ...answered(["c"]),
          already: [
            {
              name: "a.jpg",
              sha256: SHA(3),
              expense: "EXP-4" as KinRecordKey,
              attachmentId: "a",
              batchId: "b-0",
            },
            {
              name: "b.jpg",
              sha256: SHA(4),
              expense: "EXP-5" as KinRecordKey,
              dropped: true,
              attachmentId: "b",
            },
          ],
        },
      }),
    });
    // Each file's line says what this add did with it: only "c" went in.
    expect(
      held
        .state()
        .files.map((file) => [kinBillUploadText(file.upload), kinBillUploadBatch(file.upload)]),
    ).toEqual([
      ["Already added before", "b-0"],
      ["Already added before", null],
      ["Added", null],
    ]);
    expect(kinBillsOutcome(held.state())).toEqual({
      review: "b-1",
      close: false,
      lines: ["Already added before: a.jpg."],
      dropped: [
        {
          key: SHA(4),
          text: "b.jpg was added before, and its expense was dropped.",
          expense: "EXP-5",
        },
      ],
    });
    expect(kinBillsButton(held.state())).toMatchObject({ count: 0, disabled: true });
  });

  it("marks a file the server refused as not added with its reason, and keeps it out of added ones", async () => {
    const held = harness(["a.jpg", "b.heic", "c.jpg"]);
    await kinBillsSend({
      ...held,
      upload: async (source) => attachment(source),
      add: async () => ({
        ok: true,
        value: {
          ...answered(["a.jpg", "c.jpg"]),
          refused: [
            {
              name: "b.heic",
              reason: "Only photos and PDFs are read as bills.",
              attachmentId: "b.heic",
            },
          ],
        },
      }),
    });
    expect(
      held.state().files.map((file) => [file.upload._tag, kinBillUploadText(file.upload)]),
    ).toEqual([
      ["added", "Added"],
      ["refused", "Not added: Only photos and PDFs are read as bills."],
      ["added", "Added"],
    ]);
    expect(held.state().files.filter((file) => file.upload._tag === "added")).toHaveLength(2);
    expect(kinBillsButton(held.state())).toMatchObject({ count: 0, disabled: true });
    expect(kinBillsOutcome(held.state())).toMatchObject({
      review: "b-1",
      close: false,
      lines: ["b.heic: Only photos and PDFs are read as bills."],
    });
    // Older hosts omit `attachmentId`: if every sent file was refused, none reads "Added".
    const legacy = harness(["x.heic"]);
    await kinBillsSend({
      ...legacy,
      upload: async (source) => attachment(source),
      add: async () => ({
        ok: true,
        value: {
          ...answered([]),
          refused: [{ name: "x.heic", reason: "File too large." }],
        },
      }),
    });
    expect(
      legacy.state().files.map((file) => [file.upload._tag, kinBillUploadText(file.upload)]),
    ).toEqual([["refused", "Not added: File too large."]]);
  });

  it("takes the host's answer as it is when it cuts a long name, matching nothing by name", async () => {
    const long = `${"Tidewater Freight invoice ".repeat(10)}.jpg`;
    const held = harness([long, "b"]);
    await kinBillsSend({
      ...held,
      upload: async (source) => attachment(source === long ? "long" : source),
      add: async () => ({
        ok: true,
        value: {
          ...answered(["b"]),
          already: [{ name: long.slice(0, 200), sha256: SHA(9) }],
        },
      }),
    });
    expect(held.state().files.map((file) => [file.name, file.upload._tag])).toEqual([
      [long, "added"],
      ["b", "added"],
    ]);
    expect(kinBillsOutcome(held.state())?.lines).toEqual([
      `Already added before: ${long.slice(0, 200)}.`,
    ]);
  });
});

describe("a batch", () => {
  const summary = (
    batchId: string,
    addedAt: string,
    states: Partial<KinBillBatchSummary["states"]>,
  ): KinBillBatchSummary =>
    ({
      batchId,
      addedBy: "p-rhea",
      addedAt,
      chatId: "chat-1",
      widgetId: `bills:${batchId}`,
      bills: 4,
      states: {
        reading: 0,
        read: 0,
        kept: 0,
        dropped: 0,
        duplicate: 0,
        unreadable: 0,
        ...states,
      },
    }) as KinBillBatchSummary;
  const now = new Date("2026-11-24T12:00:00");

  it("lists every batch a page at a time, past the newest 50, and reads again only when bills change", async () => {
    const all = Array.from({ length: 120 }, (_, n) =>
      summary(`b-${n}`, "2026-11-01T10:00:00", { kept: 4 }),
    );
    const asked: Array<number | undefined> = [];
    const waiting: Array<() => void> = [];
    let changes = 1;
    const list = createKinBillBatchesList({
      read: (cursor) => {
        asked.push(cursor);
        const from = cursor ?? 0;
        const answer: KinBillsListResult = {
          batches: all.slice(from, from + 50),
          bills: [],
          ...(from + 50 < all.length ? { next: from + 50 } : {}),
        };
        return new Promise((resolve) => waiting.push(() => resolve(AsyncResult.success(answer))));
      },
      changes: () => changes,
      onChange: () => {},
      schedule: () => () => {},
    });
    const answer = async () => {
      waiting.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    };
    list.start();
    await answer();
    expect(list.getState()).toMatchObject({ more: true, seq: 1 });
    expect(list.getState().records).toHaveLength(50);
    void list.loadMore();
    await answer();
    void list.loadMore();
    await answer();
    expect(asked).toEqual([undefined, 50, 100]);
    expect(list.getState().records.map((batch) => batch.batchId)).toEqual(
      all.map((batch) => batch.batchId),
    );
    expect(list.getState().more).toBe(false);

    list.changed(1);
    expect(waiting).toHaveLength(0);
    changes = 2;
    list.changed(2);
    expect(waiting).toHaveLength(1);
  });

  it("heads the batches that need someone, as the host put them first, and no heads out of order", () => {
    const needs = summary("b-1", "2026-11-20T09:00:00", { read: 1, kept: 1 });
    const dup = summary("b-2", "2026-11-10T09:00:00", { duplicate: 1 });
    const done = summary("b-3", "2026-11-23T09:00:00", { kept: 3 });
    const heads = (batches: ReadonlyArray<KinBillBatchSummary>) =>
      kinBillBatchItems(batches).map((item) => (item.kind === "head" ? item.label : item.id));
    expect(heads([needs, dup, done])).toEqual([
      "Needs you",
      "b-1",
      "b-2",
      "Kept, dropped or still reading",
      "b-3",
    ]);
    expect(heads([needs])).toEqual(["Needs you", "b-1"]);
    expect(heads([done])).toEqual(["b-3"]);
    // An older host, newest first: no heads, each row still says whether it needs someone.
    expect(heads([done, needs])).toEqual(["b-3", "b-1"]);
    expect(
      kinBillBatchItems([done, needs]).map((item) => item.kind === "batch" && item.needs),
    ).toEqual([false, true]);
  });

  it("is reached from Expenses once there is one, or by who may scan before, straight to a lone one", () => {
    expect(kinBillsEntry([], now)).toBeNull();
    // Someone who may scan reaches the empty page from Expenses before the first batch.
    expect(kinBillsEntry([], now, true)).toEqual({
      batchId: null,
      label: "Scanned bills",
      detail: "No bills scanned yet",
    });
    const one = summary("b-1", "2026-11-24T09:00:00", { read: 2, kept: 1, duplicate: 1 });
    expect(kinBillsEntry([one], now)).toEqual({
      batchId: "b-1",
      // The day and time as the reader's locale writes them, without the year this year: two
      // batches of one day read apart.
      label: expect.stringMatching(/^Bills added on (24 Nov|Nov 24), (09:00|9:00\s?[AP]M)$/i),
      detail: "4 bills: 2 to keep, 1 looks like a duplicate, 1 kept.",
    });
    // A clean read waiting on a check is not one that couldn't be read.
    expect(
      kinBillBatchSentence(
        { reading: 0, read: 1, kept: 0, dropped: 0, duplicate: 0, unreadable: 3, check: 2 },
        4,
      ),
    ).toBe("4 bills: 1 to keep, 1 couldn't be read, 2 need a check.");
    // A bill missing only its date is counted as that, from the batch's rows over the host's count.
    const missingDate = row({
      sha256: SHA(3),
      state: "unreadable",
      expense: undefined,
      problem: "Couldn't read: date",
      read: { vendor: "Inkspot Cloud", amount: "12", currency: "USD" },
    });
    const inQuestion = row({
      sha256: SHA(4),
      state: "unreadable",
      expense: undefined,
      problem: "The date is after today: check it.",
      readClean: true,
      check: "date",
    });
    const blurred = row({
      sha256: SHA(5),
      state: "unreadable",
      expense: undefined,
      problem: "Avalon Flow could not read this one",
    });
    const host = {
      reading: 0,
      read: 1,
      kept: 0,
      dropped: 0,
      duplicate: 0,
      unreadable: 3,
      check: 1,
    };
    const rows = [row(), missingDate, inQuestion, blurred];
    expect(kinBillBatchSentence(kinBillReviewCounts(host, rows), 4)).toBe(
      "4 bills: 1 to keep, 1 couldn't be read, 1 needs a check, 1 needs its date.",
    );
    expect(kinBillBatchSentence(kinBillReviewCounts(null, rows), 4)).toBe(
      "4 bills: 1 to keep, 1 couldn't be read, 1 needs a check, 1 needs its date.",
    );
    const allDates = [missingDate, { ...missingDate, sha256: SHA(6) }];
    const none = {
      reading: 0,
      read: 0,
      kept: 0,
      dropped: 0,
      duplicate: 0,
      unreadable: 2,
      check: 0,
    };
    const counts = kinBillReviewCounts(none, allDates);
    expect(kinBillBatchSentence(counts, 2)).toBe("2 bills: 2 need their date.");
    // The host keeps only a clean read's expense, so Keep all has nothing to keep here.
    expect(kinBillsCanKeepAll(counts)).toBe(false);
    const older = summary("b-0", "2025-03-02T09:00:00", { read: 1, unreadable: 3 });
    expect(kinBillsEntry([one, older], now)).toEqual({
      batchId: null,
      label: "Scanned bills",
      detail: expect.stringMatching(/^Newest on (24 Nov|Nov 24) · 3 to keep$/),
    });
  });

  it("counts only bills whose read has landed, and says what is still being read apart", () => {
    const counts = (states: Partial<KinBillBatchSummary["states"]>) => ({
      reading: 0,
      read: 0,
      kept: 0,
      dropped: 0,
      duplicate: 0,
      unreadable: 0,
      ...states,
    });
    // From the first second: nothing read yet is no bill count at all.
    expect(kinBillBatchSentence(counts({ reading: 17 }), 17)).toBe("17 being read.");
    // A photo cut into pieces grows what is being read; the bills counted only ever grow.
    expect(kinBillBatchSentence(counts({ reading: 35, unreadable: 1 }), 36)).toBe(
      "1 bill so far: 1 couldn't be read. 35 more being read.",
    );
    expect(kinBillBatchSentence(counts({ reading: 4, read: 6, unreadable: 37 }), 47)).toBe(
      "43 bills so far: 6 to keep, 37 couldn't be read. 4 more being read.",
    );
    expect(kinBillBatchSentence(counts({ read: 10, unreadable: 37 }), 47)).toBe(
      "47 bills: 10 to keep, 37 couldn't be read.",
    );
  });

  it("offers to read again every bill that reading again can change", () => {
    const unread = (n: number, overrides: Partial<KinBillRow> = {}) =>
      row({ sha256: SHA(n), state: "unreadable", expense: undefined, ...overrides });
    const views = kinBillRowViews([
      unread(1, { problem: "Finance: The photo is blurred." }),
      unread(2, { problem: "Couldn't read: date", read: { vendor: "Harbor Cafe" } }),
      unread(3, { problem: "The date is after today: check it.", readClean: true, check: "date" }),
      unread(4, { problem: "Avalon Flow can't read this kind of photo.", wrongKind: true }),
      row({ sha256: SHA(5) }),
      row({ sha256: SHA(6), state: "reading", expense: undefined }),
    ]);
    expect(kinBillsUnreadAgain(views).map((view) => view.key)).toEqual([SHA(1), SHA(2)]);
    expect(KIN_BILLS.readUnreadAgain(2)).toBe("Read the 2 unread again");
    expect(KIN_BILLS.readUnreadAgain(1)).toBe("Read the unread one again");
  });

  it("says how many Keep all kept, and why each other one wasn't", () => {
    expect(kinBillsKeptAll({ kept: ["EXP-1", "EXP-2"], skipped: [] }).said).toBe(
      "Kept 2 expenses.",
    );
    const some = kinBillsKeptAll({
      kept: ["EXP-1"],
      skipped: [{ sha256: SHA(5), key: "EXP-9", why: "Already kept." }],
    });
    expect(some.said).toBe("Kept 1 expense. 1 wasn't: why is on each.");
    // Bills left for a check are counted as that, apart from the rest.
    const checks = kinBillsKeptAll({
      kept: ["EXP-1"],
      skipped: [
        { sha256: SHA(6), why: "Its amount needs a check.", check: true },
        { sha256: SHA(7), why: "Still being read." },
      ],
    });
    expect(checks.said).toBe("Kept 1 expense. 1 needs a check and 1 other wasn't: why is on each.");
    expect(some.skipped.get(SHA(5))).toBe("Already kept.");
  });

  it("draws its card with the host's sentence and a count while Kin reads", () => {
    const card = (state: Record<string, unknown>) =>
      ({
        orgId: "org",
        type: "bill_batch",
        state: {
          text: "Reading 12 bills: 4 done.",
          batchId: "b-1",
          total: 12,
          done: 4,
          counts: { read: 3, duplicate: 1, unreadable: 0, already: 0 },
          addedBy: "p-rhea",
          ...state,
        },
      }) as unknown as KinWidget;
    expect(kinBillBatchCardView(card({ status: "reading" }))).toEqual({
      orgId: "org",
      batchId: "b-1",
      text: "Reading 12 bills: 4 done.",
      reading: true,
      progress: "4 of 12",
      // An older host draws none of these: the card is its sentence and Review.
      totals: [],
      needs: [],
      needsMore: null,
      keepable: null,
    });
    expect(kinBillBatchCardView(card({ status: "done", done: 12 }))?.progress).toBeNull();
    // Held by the reader's daily limit: the host's sentence says so, and no count looks alive.
    const paused =
      "Reading 12 bills: 4 done. Paused until 00:00: today's limit for Finance is used up.";
    expect(
      kinBillBatchCardView(
        card({ status: "reading", text: paused, pausedUntil: "2026-11-25T00:00:00.000Z" }),
      ),
    ).toMatchObject({ text: paused, reading: true, progress: null });
    // Reading goes on: the field is gone and the count is back.
    expect(kinBillBatchCardView(card({ status: "reading" }))?.progress).toBe("4 of 12");
  });
});

const KEEPABLE = { count: 41, revision: "0123456789abcdef01234567" };
const doneCard = (state: Record<string, unknown> = {}) =>
  ({
    orgId: "org",
    type: "bill_batch",
    state: {
      text: "48 bills from 17 photos: 41 read cleanly, 7 need you.",
      batchId: "b-1",
      status: "done",
      total: 17,
      done: 17,
      counts: { read: 41, duplicate: 1, unreadable: 6, already: 0 },
      addedBy: "p-rhea",
      totals: [
        {
          currency: "INR",
          categories: [
            { category: "Meals", amount: "4320" },
            { category: "Travel", amount: "1150.50" },
            { category: "No category", amount: "300" },
          ],
        },
        { currency: "USD", categories: [{ category: "Software", amount: "49.00" }] },
      ],
      needs: [
        { name: "Photo 3, bill 2", reason: "no date printed." },
        { name: "Photo 7, bill 1", reason: "two different totals." },
      ],
      needsMore: 2,
      keepable: KEEPABLE,
      ...state,
    },
  }) as unknown as KinWidget;

describe("the bills card in chat", () => {
  it("says the host's totals per currency, its needs by name, and what is left for Review", () => {
    const view = kinBillBatchCardView(doneCard());
    expect(view).toMatchObject({
      text: "48 bills from 17 photos: 41 read cleanly, 7 need you.",
      totals: ["Meals ₹4,320 · Travel ₹1,150.50 · No category ₹300", "Software $49"],
      needs: ["Photo 3, bill 2: no date printed.", "Photo 7, bill 1: two different totals."],
      needsMore: "And 2 more in Review.",
      keepable: KEEPABLE,
    });
    expect(kinBillBatchCardView(doneCard({ needsMore: 1 }))?.needsMore).toBe(
      "And 1 more in Review.",
    );
    expect(kinBillBatchCardView(doneCard({ needsMore: 0 }))?.needsMore).toBeNull();
    // A refund leaves a category below zero; a figure that won't read stays as sent.
    expect(
      kinBillBatchCardView(
        doneCard({
          totals: [{ currency: "EUR", categories: [{ category: "Office", amount: "-12.5" }] }],
        }),
      )?.totals,
    ).toEqual(["Office −€12.50"]);
  });

  it("offers Keep to the owners while it can, and Review to them always", () => {
    const owner = { ownerLevel: true, canKeep: true };
    const view = (state: Record<string, unknown> = {}) => kinBillBatchCardView(doneCard(state))!;
    expect(kinBillCardButtons(view(), owner)).toEqual({
      keep: "Keep all 41 that read cleanly",
      review: true,
    });
    expect(kinBillCardButtons(view({ keepable: { ...KEEPABLE, count: 1 } }), owner).keep).toBe(
      "Keep 1 that read cleanly",
    );
    // Nothing clean, still reading, or drawn by an older host: Review alone.
    for (const state of [
      { keepable: { ...KEEPABLE, count: 0 } },
      { status: "reading" },
      { keepable: undefined },
    ])
      expect(kinBillCardButtons(view(state), owner)).toEqual({ keep: null, review: true });
    // A device that may not keep, and a teammate: no Keep; a teammate no Review either.
    expect(kinBillCardButtons(view(), { ownerLevel: true, canKeep: false }).keep).toBeNull();
    expect(kinBillCardButtons(view(), { ownerLevel: false, canKeep: true })).toEqual({
      keep: null,
      review: false,
    });
  });

  it("says the card is stale by the host's tag, and any other failure in the usual words", async () => {
    const failing = (error: unknown) => async () => AsyncResult.failure(Cause.fail(error)) as never;
    expect(
      await kinBillCardKeep({
        online: () => true,
        send: failing(new KinBillsKeepReadChanged({ message: "changed" })),
      }),
    ).toEqual({ _tag: "stale", text: KIN_BILLS.card.stale });
    expect(KIN_BILLS.card.stale).toBe("These bills changed since this card was drawn: look again.");
    // The words alone are not the tag.
    expect(
      await kinBillCardKeep({
        online: () => true,
        send: failing(
          new KinChatError({
            reason: "not_allowed",
            message: "These bills changed since this card was drawn: look again.",
          }),
        ),
      }),
    ).toMatchObject({ _tag: "failed" });
    expect(
      await kinBillCardKeep({ online: () => false, send: failing(new Error("never sent")) }),
    ).toMatchObject({ _tag: "failed", text: expect.stringMatching(/./) });
    expect(
      await kinBillCardKeep({
        online: () => true,
        send: async () => AsyncResult.success({ kept: [], skipped: [] }) as never,
      }),
    ).toEqual({ _tag: "kept" });
  });
});

describe("where bills are added", () => {
  it("goes to the agent that reads them, as the host picks it", () => {
    const lead = (agentId: string, domain: string, retired?: string) => ({
      agentId,
      name: agentId,
      domain,
      ...(retired === undefined ? {} : { retired }),
    });
    const sales = lead("Harbor Sales", "growth");
    const chief = lead("Chief of staff", "chief-of-staff");
    const finance = lead("Books", "finance");
    expect(kinBillReader([sales, chief, finance])).toBe(finance);
    // No Finance: the Chief of staff, never an agent whose name only sounds like money.
    expect(kinBillReader([lead("Money matters", "growth"), chief])).toBe(chief);
    expect(kinBillReader([lead("Books", "finance", "2026-11-01"), sales, chief])).toBe(chief);
    expect(kinBillReader([sales])).toBe(sales);
    expect(kinBillReader([])).toBeNull();
  });
});

describe("a bill typed by hand", () => {
  it("starts the form with its file and what was read, an amount only in the home currency", () => {
    const unread = row({
      state: "unreadable",
      read: { vendor: "Sample Cloud", date: "2026-11-02", amount: "49.00", category: "Software" },
    });
    expect(kinBillExpenseStart(unread, "INR", ["software", "travel"])).toEqual({
      receipt: "kin-chat-1",
      title: "Sample Cloud",
      vendor: "Sample Cloud",
      paidOn: "2026-11-02",
      // No currency read: the amount comes in, in the company's, for the person to change.
      amount: "49.00",
      currency: "INR",
      category: "software",
    });
    const home = row({ read: { amount: "2350.75", currency: "INR" } });
    const start = kinBillExpenseStart(home, "INR", []);
    expect(start).toEqual({ receipt: "kin-chat-1", amount: "2350.75", currency: "INR" });
    // The form reads the plain number back in the currency it starts with.
    expect(parseKinMoney(start.amount ?? "", start.currency ?? "INR")).toEqual({
      money: { minor: 235075, currency: "INR" },
    });
    // An amount in another currency comes in too, with its currency picked.
    expect(
      kinBillExpenseStart(row({ read: { amount: "1200.50", currency: "CAD" } }), "INR", []),
    ).toEqual({ receipt: "kin-chat-1", amount: "1200.50", currency: "CAD" });
  });
});

describe("a bill not read cleanly, fixed and kept", () => {
  const partly = row({
    state: "unreadable",
    expense: undefined,
    problem: "Couldn't read: date",
    read: {
      vendor: "Harbor Cafe",
      amount: "1200",
      currency: "USD",
      tax: "60",
      category: "Meals",
      number: "HC-12",
    },
  });

  it("starts with every figure read, the missing ones marked as needed", () => {
    const draft = kinBillFixStart(partly, "INR", ["meals", "travel"]);
    expect(draft).toEqual({
      vendor: "Harbor Cafe",
      date: "",
      amount: "1200",
      currency: "USD",
      tax: "60",
      category: "meals",
      number: "HC-12",
    });
    expect(kinBillFixNeeds(draft)).toEqual(["date"]);
    // Nothing read for the currency: the company's own.
    const blank = kinBillFixStart(row({ state: "unreadable", read: {} }), "INR", []);
    expect([blank.currency, kinBillFixNeeds(blank)]).toEqual(["INR", ["vendor", "date", "amount"]]);
  });

  it("names what is still needed in one line, and opens on the first of it", () => {
    const draft = kinBillFixStart(partly, "INR", []);
    expect(
      [[], ["date"], ["date", "amount"], ["vendor", "date", "amount"]].map((needs) =>
        kinBillFixStillNeeded(needs as ReturnType<typeof kinBillFixNeeds>),
      ),
    ).toEqual([
      null,
      "Still needed: date.",
      "Still needed: date and amount.",
      "Still needed: who was paid, date and amount.",
    ]);
    expect(kinBillFixFirstNeed(draft)).toBe("date");
    expect(kinBillFixFirstNeed({ ...draft, vendor: " ", amount: "" })).toBe("vendor");
    expect(kinBillFixFirstNeed({ ...draft, date: "2026-11-06" })).toBeNull();
  });

  it("keeps only once every needed figure is in, each as plain figures in its currency", () => {
    const draft = kinBillFixStart(partly, "INR", ["meals"]);
    expect(kinBillFixInput(draft)).toEqual({
      ok: false,
      field: "date",
      problem: "Enter the date.",
    });
    expect(kinBillFixInput({ ...draft, date: "2026-11-06", amount: "0" })).toEqual({
      ok: false,
      field: "amount",
      problem: "Enter the amount.",
    });
    expect(kinBillFixInput({ ...draft, date: "2026-11-06", tax: "some" })).toEqual({
      ok: false,
      field: "tax",
      problem: "The tax isn't a valid amount.",
    });
    expect(
      kinBillFixInput({ ...draft, date: "2026-11-06", amount: "1,250.5", number: " ", tax: "" }),
    ).toEqual({
      ok: true,
      entered: {
        vendor: "Harbor Cafe",
        date: "2026-11-06",
        amount: "1250.50",
        currency: "USD",
        category: "meals",
      },
    });
    // A code typed with the amount names its own currency.
    expect(kinBillFixInput({ ...draft, date: "2026-11-06", amount: "JPY 1200" })).toMatchObject({
      ok: true,
      entered: { amount: "1200", currency: "JPY", tax: "60" },
    });
  });
});
