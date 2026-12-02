import {
  KIN_MONEY_IN_CHECK_CARD,
  type EnvironmentId,
  type KinMoneyInCheckCard,
  type KinWidget,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { kinCardView } from "./kinCardPresentation.ts";
import { kinMoneyInShown, type KinMoneyInCheckView } from "./kinMoneyInCheck.ts";

const TITLE = "Money in, 1 Nov to 28 Nov, against the bank";
const MATCHED = "BNK-2, ₹47,200.00 received 10 Nov; INV-1: ₹47,200.00 recorded as received 10 Nov.";
const BANK_ONLY = "BNK-3, ₹18,500.00 received 17 Nov: Avalon Flow can't tell what it is.";

const line = (
  id: string,
  group: KinMoneyInCheckCard["lines"][number]["group"],
  text: string,
): KinMoneyInCheckCard["lines"][number] => ({
  id,
  group,
  day: "2026-11-10",
  payments: [],
  text,
  printed: "NEFT CR TIDEWATER FREIGHT HDFC0001234",
});

const card = (overrides: Partial<KinMoneyInCheckCard> = {}): KinMoneyInCheckCard => ({
  from: "2026-11-01",
  through: "2026-11-28",
  checkedOn: "2026-11-28",
  title: TITLE,
  counts: { matched: 1, bankOnly: 1, kinOnly: 0, notSeenYet: 0, differs: 0 },
  explained: 0,
  covered: [],
  // The host puts bank-only lines after matches; the card shows matches first either way.
  lines: [line("bank:BNK-3", "bankOnly", BANK_ONLY), line("bank:BNK-2", "matched", MATCHED)],
  text: `${TITLE}\n1 matches.\n${MATCHED}\n1 is at the bank and not in Avalon Flow.\n${BANK_ONLY}`,
  ...overrides,
});

const HOST = "env-home" as EnvironmentId;
const view = (state: unknown): KinMoneyInCheckView => {
  const widget = {
    orgId: "org",
    chatId: "chat",
    widgetId: "w1",
    messageId: "m1",
    widgetClass: "native",
    type: KIN_MONEY_IN_CHECK_CARD,
    revision: 1,
    state,
    awaiting: [],
  } as unknown as KinWidget;
  const drawn = kinCardView(widget, HOST, () => true);
  if (drawn.kind !== "money_in_check") throw new Error(`expected money in, got ${drawn.kind}`);
  return drawn.check;
};

describe("kinMoneyInCheckView", () => {
  it("draws a first check: its title and each line under its group, never the bank's words", () => {
    const check = view(card());
    expect(check).toMatchObject({ title: TITLE, changes: null, superseded: false });
    expect(check.rows).toEqual([
      { key: "bank:BNK-2", heading: "Matches", text: MATCHED },
      { key: "bank:BNK-3", heading: "At the bank, not in Avalon Flow", text: BANK_ONLY },
    ]);
    expect(check.accessibilityLabel).toContain(BANK_ONLY);
    expect(JSON.stringify(check)).not.toContain("NEFT");
    expect(kinMoneyInShown(check, false)).toEqual({ rows: check.rows, toggle: null });
  });

  it("says what changed since the last check, and quiets a check a newer one replaced", () => {
    const again = view(card({ changes: "Nothing changed since the check on 28 Nov." }));
    expect(again.changes).toBe("Nothing changed since the check on 28 Nov.");
    expect(again.superseded).toBe(false);

    const old = view(card({ superseded: true, text: `A newer check is below.\n${TITLE}` }));
    expect(old.superseded).toBe(true);
    expect(old.rows).toHaveLength(2);
    expect(old.accessibilityLabel.startsWith("A newer check is below. ")).toBe(true);
  });

  it("folds a long check to its first ten lines under Show all, and opens it whole", () => {
    const lines = Array.from({ length: 100 }, (_, index) =>
      line(`bank:BNK-${index + 1}`, "bankOnly", `BNK-${index + 1}, ₹100.00 received 3 Nov.`),
    );
    const check = view(card({ lines }));
    const folded = kinMoneyInShown(check, false);
    expect(folded.rows).toHaveLength(10);
    expect(folded.rows[0]?.heading).toBe("At the bank, not in Avalon Flow");
    expect(folded.toggle).toBe("Show all 100");
    const open = kinMoneyInShown(check, true);
    expect(open.rows).toHaveLength(100);
    expect(open.rows[99]?.text).toBe("BNK-100, ₹100.00 received 3 Nov.");
    expect(open.toggle).toBe("Show less");
  });

  it("shows what a card missing fields has, never a blank card", () => {
    // No lines: the host's own text, without the lines the card already shows.
    const { lines: _lines, ...noLines } = card({ changes: "Since the check on 20 Nov: 1 fixed." });
    expect(view(noLines)).toMatchObject({
      title: TITLE,
      changes: "Since the check on 20 Nov: 1 fixed.",
      rows: [
        { heading: null, text: "1 matches." },
        { heading: null, text: MATCHED },
        { heading: null, text: "1 is at the bank and not in Avalon Flow." },
        { heading: null, text: BANK_ONLY },
      ],
    });
    // No title, a line with no group, and a line with no words.
    const { title: _title, ...noTitle } = card({
      lines: [
        { ...line("", "matched", MATCHED), group: undefined } as never,
        line("x", "differs", " "),
      ],
    });
    expect(view(noTitle)).toMatchObject({
      title: "Money in, against the bank",
      rows: [{ key: "line:0", heading: null, text: MATCHED }],
    });
    // Nothing at all to show falls back to the generic card.
    const empty = { orgId: "org", widgetClass: "native", type: KIN_MONEY_IN_CHECK_CARD, state: {} };
    expect(kinCardView(empty as unknown as KinWidget, HOST, () => true)).toEqual({
      kind: "unknown",
      text: null,
    });
  });
});
