import {
  KinChatError,
  type KinChoiceCardState,
  type KinPersonId,
  type KinWidget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  kinAskEnded,
  kinAskInPlace,
  kinAskRefStatus,
  kinAskTapInput,
  kinAskView,
  kinAskWidgetView,
  makeKinAskCards,
  type KinAskCard,
  type KinAsksGetResult,
  type KinAskView,
  type KinAskViewer,
} from "./kinAskBlocks.ts";

const rhea = { personId: "rhea", access: "owner" } as KinAskViewer;
const meera = { personId: "meera", access: "co_owner" } as KinAskViewer;
const zoya = { personId: "zoya", access: "member" } as KinAskViewer;
const arjun = { personId: "arjun", access: "member" } as KinAskViewer;

const card = (blocks: unknown, more: Partial<KinChoiceCardState> = {}) =>
  ({
    question: "Record Juniper Cold Chain's payment?",
    detail: "Received 25,000 of 40,000.",
    options: [
      { optionId: "record", label: "Record it" },
      { optionId: "not-now", label: "Not now" },
    ],
    answer: null,
    ...(blocks === undefined ? {} : { blocks }),
    ...more,
  }) as KinChoiceCardState;

const to = (personId: string): KinAskCard => ({
  addressedTo: { kind: "person", personIds: [personId as KinPersonId] },
  closed: false,
});
const toOwners: KinAskCard = { addressedTo: { kind: "owner_level" }, closed: false };

const payment = {
  v: 1,
  show: [
    { type: "text", text: "Juniper Cold Chain paid INV-7.", fallback: "Juniper paid INV-7." },
    {
      type: "table",
      rows: [{ label: "Received", value: "25,000", was: "20,000" }],
      fallback: "Received 25,000 (was 20,000)",
    },
  ],
  ask: [],
  buttons: [
    { id: "not-now", label: "Not now", does: "answer" },
    {
      id: "record",
      label: "Record it",
      main: true,
      does: { action: "money.correct_payment" },
      line: "Takes back 20,000 and records 25,000 in one step.",
      protected: true,
    },
  ],
  status: { text: "Owner or co-owner" },
};

const blocksOf = (view: KinAskView) => {
  if (view.kind !== "blocks") throw new Error(`expected blocks, drew ${view.kind}`);
  return view;
};

describe("kinAskView", () => {
  it("a card with blocks draws one main button first, with the protected line above it", () => {
    const view = blocksOf(kinAskView(card(payment), rhea, to("rhea")));
    expect(view.buttons.map((button) => [button.id, button.main])).toEqual([
      ["record", true],
      ["not-now", false],
    ]);
    expect(view.buttons[0]).toMatchObject({
      does: "action",
      protected: true,
      line: "Takes back 20,000 and records 25,000 in one step.",
      mayTap: true,
    });
    expect(view.status).toBe("Owner or co-owner");
    expect(view.show[1]).toEqual({
      kind: "table",
      rows: [{ label: "Received", value: "25,000", was: "20,000" }],
    });

    // Unmarked, the first answer or submit is the main one.
    const unmarked = {
      ...payment,
      buttons: payment.buttons.map(({ main: _main, ...button }) => button),
    };
    expect(blocksOf(kinAskView(card(unmarked), rhea, to("rhea"))).buttons[0]?.id).toBe("not-now");
  });

  it("offers a personal ask to its person only, and an owner-level ask to any owner or co-owner", () => {
    const zoyas = blocksOf(kinAskView(card(payment), zoya, to("zoya")));
    expect(zoyas.mayTap).toBe(true);
    // A protected button is the owner's or co-owner's own tap, even on their own card.
    expect(zoyas.buttons.map((button) => button.mayTap)).toEqual([false, true]);
    expect(kinAskView(card(payment), meera, to("zoya")).mayTap).toBe(false);
    expect(kinAskView(card(payment), rhea, to("zoya")).mayTap).toBe(false);

    expect(kinAskView(card(payment), meera, toOwners).mayTap).toBe(true);
    expect(kinAskView(card(payment), rhea, toOwners).mayTap).toBe(true);
    expect(kinAskView(card(payment), zoya, toOwners).mayTap).toBe(false);

    const answered = card(payment, {
      answer: {
        optionId: "record",
        personId: "meera",
        via: "tap",
        emoji: null,
        answeredAt: "2026-11-30T08:00:00.000Z",
      },
      decidedBy: { personId: "meera", name: "Meera" },
    } as Partial<KinChoiceCardState>);
    expect(kinAskView(answered, rhea, toOwners)).toMatchObject({
      mayTap: false,
      addressedTo: { kind: "owner_level" },
      answeredBy: { personId: "meera", name: "Meera" },
    });
  });

  it("an answer given elsewhere says who is told; the asking chat's line says only how it ended", () => {
    const answered = card(payment, {
      answer: {
        optionId: "record",
        personId: "zoya",
        via: "tap",
        emoji: null,
        answeredAt: "2026-11-30T08:00:00.000Z",
      },
      decidedBy: { personId: "zoya", name: "Zoya" },
      toldTo: "Dispatch",
    } as Partial<KinChoiceCardState>);
    expect(kinAskView(answered, zoya, to("zoya")).told).toBe("Dispatch is told you answered.");
    expect(kinAskView(answered, rhea, to("zoya")).told).toBe("Dispatch is told Zoya answered.");
    expect(kinAskView(card(payment), zoya, to("zoya")).told).toBeNull();

    const line = (ended?: { ending: string; at: string; stale?: true }) =>
      ({
        askRef: { askId: "ASK-3", personId: "zoya", ...(ended === undefined ? {} : { ended }) },
      }) as Parameters<typeof kinAskRefStatus>[0];
    expect(kinAskRefStatus(line())).toBeNull();
    expect(kinAskRefStatus({})).toBeNull();
    // A tap that found its record changed reads apart from a card no longer needed.
    expect(kinAskRefStatus(line({ ending: "moot", at: "2026-11-30T08:00:00.000Z" }))).toBe(
      "No longer needed",
    );
    expect(
      kinAskRefStatus(line({ ending: "moot", at: "2026-11-30T08:00:00.000Z", stale: true })),
    ).toBe("Nothing was done");
    expect(kinAskRefStatus(line({ ending: "answered", at: "2026-11-30T08:00:00.000Z" }))).toBe(
      "Answered",
    );
    expect(kinAskRefStatus(line({ ending: "withdrawn", at: "2026-11-30T08:00:00.000Z" }))).toBe(
      "Withdrawn",
    );
    expect(kinAskRefStatus(line({ ending: "replaced", at: "2026-11-30T08:00:00.000Z" }))).toBe(
      "Replaced by a newer question",
    );
    expect(kinAskRefStatus(line({ ending: "expired", at: "2026-12-09T23:00:00.000Z" }))).toMatch(
      /^No answer by .*(9.*Dec|Dec.*9)/,
    );
  });

  it("an ended card keeps what was asked and says what was answered, and by whom", () => {
    const tapped = card(payment, {
      answer: {
        optionId: "record",
        personId: "meera",
        via: "tap",
        emoji: null,
        answeredAt: "2026-11-30T08:00:00.000Z",
      },
      decidedBy: { personId: "meera", name: "Meera" },
      outcome: { title: "Answered", text: "Record it" },
    } as Partial<KinChoiceCardState>);
    const chose = (viewer: KinAskViewer) =>
      kinAskEnded(blocksOf(kinAskView(tapped, viewer, toOwners)), viewer.personId, {
        answer: { label: "Record it", personId: "meera" as KinPersonId },
        outcome: { text: "Record it", refused: false },
        closedLine: "Expired",
      });
    expect(chose(rhea)).toEqual({
      question: "Record Juniper Cold Chain's payment?",
      outcome: "Meera chose “Record it”.",
    });
    expect(chose(meera).outcome).toBe("You chose “Record it”.");

    // A plan's own outcome follows the choice; words are the person's own, as Kin took them.
    const ran = kinAskEnded(blocksOf(kinAskView(tapped, rhea, toOwners)), rhea.personId, {
      answer: { label: "Record it", personId: "meera" as KinPersonId },
      outcome: { text: "Recorded 25,000 against INV-7.", refused: false },
      closedLine: "Expired",
    });
    expect(ran.outcome).toBe("Meera chose “Record it”. Recorded 25,000 against INV-7.");
    const words = card(payment, {
      decidedBy: { personId: "rhea", name: "Rhea" },
      answerWords: "Friday works, after the audit.",
      outcome: { title: "Answered", text: "Replied in words" },
    } as Partial<KinChoiceCardState>);
    expect(
      kinAskEnded(blocksOf(kinAskView(words, zoya, to("rhea"))), zoya.personId, {
        answer: null,
        outcome: null,
        closedLine: "Replied in words",
      }).outcome,
    ).toBe("Rhea replied: “Friday works, after the audit.”");
    expect(
      kinAskEnded(blocksOf(kinAskView(card(payment), rhea, to("rhea"))), rhea.personId, {
        answer: null,
        outcome: null,
        closedLine: "Withdrawn by Finance.",
      }),
    ).toEqual({
      question: "Record Juniper Cold Chain's payment?",
      outcome: "Withdrawn by Finance.",
    });
  });

  it("a button whose blocks leave out its sealed line shows the option's line before the tap", () => {
    const view = kinAskView(
      card(
        {
          v: 1,
          show: [],
          ask: [],
          buttons: [
            { id: "undo", label: "Undo", does: "answer" },
            { id: "keep", label: "Keep it", does: "answer" },
          ],
        },
        {
          options: [
            {
              optionId: "undo",
              label: "Undo",
              action: { line: "Undo BNK-4's repayment to Meera" },
            },
            { optionId: "keep", label: "Keep it" },
          ],
        },
      ),
      meera,
      toOwners,
    );
    if (view.kind !== "blocks") throw new Error("expected blocks");
    expect(view.buttons.find((button) => button.id === "undo")?.line).toBe(
      "Undo BNK-4's repayment to Meera",
    );
    expect(view.buttons.find((button) => button.id === "keep")?.line).toBeNull();
  });

  it("a malformed or future blocks value draws the legacy question and options", () => {
    for (const blocks of [
      undefined,
      { v: 1, show: "not a list", ask: [], buttons: [] },
      { ...payment, buttons: [] },
      { ...payment, v: 2 },
      "blocks",
    ]) {
      expect(kinAskView(card(blocks), rhea, to("rhea")).kind).toBe("legacy");
    }
  });

  it("an unknown block draws its fallback line", () => {
    const view = blocksOf(
      kinAskView(
        card({
          ...payment,
          show: [{ type: "chart", fallback: "Received 25,000 of 40,000" }],
          ask: [{ type: "signature", fallback: "Sign in the Avalon Flow app on your phone" }],
        }),
        rhea,
        to("rhea"),
      ),
    );
    expect(view.show).toEqual([{ kind: "fallback", text: "Received 25,000 of 40,000" }]);
    expect(view.ask).toEqual([
      { kind: "fallback", text: "Sign in the Avalon Flow app on your phone" },
    ]);
  });

  it("a fill ask submits the typed values; an untouched field submits the host's suggestion", () => {
    const fill = {
      v: 1,
      show: [],
      ask: [
        {
          type: "value",
          id: "gstin",
          label: "GSTIN",
          value: "29ABCDE1234F1Z5",
          fallback: "GSTIN: 29ABCDE1234F1Z5",
        },
        { type: "value", id: "pan", label: "PAN", fallback: "PAN" },
        { type: "value", id: "city", label: "City", fallback: "City" },
        { type: "words", id: "note", label: "Anything else", fallback: "Anything else" },
      ],
      buttons: [
        { id: "save", label: "Save these", does: "submit" },
        { id: "later", label: "Not now", does: "answer" },
      ],
    };
    const view = blocksOf(kinAskView(card(fill), zoya, to("zoya")));
    const [save, later] = view.buttons;
    if (save === undefined || later === undefined) throw new Error("expected two buttons");
    expect(save.main).toBe(true);
    const target = { widgetId: "widget-1", revision: 3 } as Pick<
      KinWidget,
      "widgetId" | "revision"
    >;
    expect(kinAskTapInput(target, view, save, { pan: "ABCDE1234F", note: "  " }, "tap-1")).toEqual({
      widgetId: "widget-1",
      revision: 3,
      actionId: "submit",
      value: { button: "save", values: { gstin: "29ABCDE1234F1Z5", pan: "ABCDE1234F" } },
      clientActionId: "tap-1",
    });
    expect(kinAskTapInput(target, view, later, {}, "tap-2")).toMatchObject({
      actionId: "choose",
      value: "later",
    });
  });
});

describe("an ask line in a group chat", () => {
  const line = { askRef: { askId: "ask-14", personId: "zoya" } } as Parameters<
    typeof kinAskInPlace
  >[0];
  const widget = (revision: number, closedAt: string | null = null) =>
    ({
      widgetId: "widget-14",
      type: "choice",
      revision,
      closedAt,
      awaiting: ["zoya"],
      state: card(payment),
    }) as unknown as KinWidget;
  const found = (revision: number) =>
    ({ askId: "ask-14", chatId: "zoya-finance", widget: widget(revision) }) as KinAsksGetResult;

  it.effect(
    "an askRef line is a line for Arjun and a card for Zoya; a not_found read is a line",
    () =>
      Effect.gen(function* () {
        expect(kinAskInPlace(line, arjun)).toEqual({ kind: "line" });
        expect(kinAskInPlace({}, zoya)).toEqual({ kind: "line" });
        expect(kinAskInPlace(line, zoya)).toEqual({ kind: "card", askId: "ask-14" });
        // An owner-level ask's personId is its home, not a reader: it is read from Waiting on you.
        const owners = { askRef: { ...line.askRef, ownerLevel: true } } as typeof line;
        expect(kinAskInPlace(owners, zoya)).toEqual({ kind: "line" });

        const reads: Array<string> = [];
        let revision = 1;
        const cards = makeKinAskCards((askId) =>
          Effect.sync(() => {
            reads.push(askId);
            return found(revision);
          }),
        );
        expect(yield* cards.get("ask-14")).toEqual({ kind: "card", ask: found(1) });
        yield* cards.get("ask-14");
        expect(reads).toEqual(["ask-14"]);
        cards.seen(widget(1));
        expect(cards.peek("ask-14")).toBeDefined();
        revision = 2;
        cards.seen(widget(2));
        expect(cards.peek("ask-14")).toBeUndefined();
        expect(yield* cards.get("ask-14")).toEqual({ kind: "card", ask: found(2) });
        cards.seen(widget(2, "2026-11-30T09:00:00.000Z"));
        expect(cards.peek("ask-14")).toBeUndefined();

        const gone = makeKinAskCards(() =>
          Effect.fail(new KinChatError({ reason: "not_found", message: "No such ask." })),
        );
        expect(yield* gone.get("ask-14")).toEqual({ kind: "line" });
        const down = makeKinAskCards(() =>
          Effect.fail(new KinChatError({ reason: "unavailable", message: "Host is busy." })),
        );
        expect((yield* Effect.flip(down.get("ask-14"))).reason).toBe("unavailable");
        expect(down.peek("ask-14")).toBeUndefined();

        expect(kinAskWidgetView(widget(1), zoya)?.kind).toBe("blocks");
        // The host's addressee wins over whom the card awaits.
        const toOwnerLevel = {
          ...widget(1),
          state: card(payment, { addressedTo: { kind: "owner_level" } }),
        } as KinWidget;
        expect(kinAskWidgetView(toOwnerLevel, meera)).toMatchObject({
          addressedTo: { kind: "owner_level" },
          mayTap: true,
        });
        expect(kinAskWidgetView(toOwnerLevel, zoya)?.mayTap).toBe(false);
      }),
  );
});
