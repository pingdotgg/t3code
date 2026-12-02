// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure, synchronous review hash; Digest would add a service.
import * as NodeCrypto from "node:crypto";
import {
  KIN_STATEMENT_CARD_ROWS,
  type KinStatementReviewCard,
  type KinStatementSection,
  type KinStatementSelectChange,
  type KinStatementSelection,
  type KinStatementTarget,
  KIN_TEXT_LOCALE,
  kinWhenFormat,
} from "@t3tools/contracts";

import { formatMoney } from "../money.ts";
import type { KnownRow } from "./bankList.ts";
import type { AlertCheck } from "./bankAlerts.ts";
import type { Candidate, RowMatch } from "./statementMatch.ts";
import type { Statement } from "./statementTable.ts";

/**
 * A statement's review card and the owner's selection on it. The card carries the first rows
 * of each section and the counts; the selection lives on the server, so Confirm applies exactly
 * what the owner chose, rows the device never loaded included.
 */

/** A bank row this statement recorded before that a fresh reading has no row for. */
export type Missing = {
  readonly key: string;
  readonly date: string | null;
  readonly amountMinor: number | null;
  readonly direction: "debit" | "credit" | null;
};
export type Review = {
  readonly statement: Statement;
  readonly format: string | null;
  readonly source: "file" | "agent";
  readonly withheldTax?: string | undefined;
  readonly known: ReadonlyMap<number, KnownRow>;
  /** Every row not already explained in Bank transactions. */
  readonly matches: ReadonlyMap<number, RowMatch>;
  readonly missing?: ReadonlyArray<Missing>;
  /** How its rows and the account's bank alerts agree, when Kin has alerts of it. */
  readonly alerts?: AlertCheck;
};

const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const clamp = (text: string, max: number) => {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};
const SHORT = kinWhenFormat("dateYear", { zone: "UTC", locale: KIN_TEXT_LOCALE });
const shortDay = (day: string) => SHORT.format(Date.parse(`${day}T00:00:00Z`));
const money = (minor: number, currency: string) => formatMoney({ minor, currency });

export const STATEMENT_REVIEW_TEXT =
  "Avalon Flow read a bank statement and matched its rows. Review and confirm them on its card.";

export const OPEN_INVOICE_NOTE = "An open invoice: pick it if this money is its payment";
/** Every key Confirm marks, or the count and its first and last when they don't all fit. */
const repaysNote = (repays: ReadonlyArray<{ readonly key: string }>) => {
  const all = `Marks ${repays.map((one) => one.key).join(", ")} repaid`;
  return all.length <= 200
    ? all
    : `Marks ${repays.length} expenses repaid: ${repays[0]!.key} … ${repays.at(-1)!.key}`;
};

const target = (
  candidate: Candidate,
  option: number,
  currency: string,
  withheldTax: string | undefined,
): KinStatementTarget => {
  const base = {
    option,
    kind: candidate.kind,
    key: candidate.key,
    label: clamp(`${candidate.key} · ${candidate.title}`, 200),
  };
  if (candidate.alreadyRepaid && candidate.repays !== undefined)
    return {
      ...base,
      label: clamp(
        `${candidate.repays.map((one) => one.key).join(", ")} · ${candidate.title}`,
        200,
      ),
      note: clamp(candidate.why[0]!, 200),
    };
  return {
    ...base,
    ...(candidate.repays !== undefined
      ? { note: repaysNote(candidate.repays) }
      : candidate.fit === "tds" && candidate.tdsMinor !== undefined
        ? {
            note: `Paid with ${money(candidate.tdsMinor, currency)} ${withheldTax === undefined ? "tax withheld by the client" : `${withheldTax} deducted`}`,
          }
        : candidate.fit === "part"
          ? { note: "Part payment" }
          : candidate.fit === "foreign"
            ? { note: "Same amount in its own currency" }
            : candidate.fit === "recorded"
              ? { note: "Payment already recorded: this links the bank row to it" }
              : candidate.fit === "open"
                ? { note: OPEN_INVOICE_NOTE }
                : {}),
  };
};

/**
 * Rows this statement already recorded and an undo kept, such as a payment with a receipt: shown
 * with what holds them, never applied again. By row, from `heldRows`.
 */
export type Held = ReadonlyMap<number, string>;
const NONE: Held = new Map();

/** The rows of one section, in statement order. */
const sectionRows = (review: Review, section: KinStatementSection) =>
  [...review.matches.entries()]
    .filter(([, match]) => match.group === section)
    .toSorted(([left], [right]) => left - right);

/** One page of a section as the card shows it. */
export const rowsOf = (
  review: Review,
  section: KinStatementSection,
  offset: number,
  limit: number,
  held: Held = NONE,
) => {
  const { statement, withheldTax } = review;
  const currency = statement.currency;
  const all = sectionRows(review, section);
  const shown = (index: number) => {
    const row = statement.rows[index]!;
    const recorded = held.get(index);
    return {
      row: index,
      date: row.date,
      text: clamp(row.description, 120),
      amount: money(row.amountMinor, currency),
      direction: row.direction,
      ...(recorded === undefined ? {} : { recorded: clamp(recorded, 200) }),
    };
  };
  const page = all.slice(offset, offset + limit);
  return {
    total: all.length,
    matched:
      section === "matched"
        ? page.map(([index, match]) => ({
            ...shown(index),
            target: target(match.candidates[0]!, 0, currency, withheldTax),
          }))
        : [],
    choose:
      section === "choose"
        ? page.map(([index, match]) => ({
            ...shown(index),
            options: match.candidates.map((one, option) =>
              target(one, option, currency, withheldTax),
            ),
          }))
        : [],
    unmatched:
      section === "unmatched"
        ? page.map(([index, match]) => ({
            ...shown(index),
            suggestion: match.suggestion.action,
            ...(match.suggestion.why === undefined
              ? {}
              : { why: clamp(match.suggestion.why, 200) }),
            ...(match.suggestion.vendor === undefined
              ? {}
              : { vendor: clamp(match.suggestion.vendor, 120) }),
            ...(match.suggestion.category === undefined
              ? {}
              : { category: match.suggestion.category }),
          }))
        : [],
  };
};

/** Binds a confirm to this exact review: each row as read, its entries and how its money fits them. */
export const reviewHash = (statementId: string, review: Review) => {
  const fit = (one: Candidate) => [
    one.recordId,
    one.fit,
    one.tdsMinor ?? null,
    ...(one.paymentId === undefined ? [] : [one.paymentId]),
  ];
  return hash(
    JSON.stringify({
      statementId,
      rows: [...review.matches.entries()]
        .toSorted(([left], [right]) => left - right)
        .map(([index, match]) => {
          const row = review.statement.rows[index];
          return [
            index,
            row?.date ?? null,
            row?.amountMinor ?? null,
            row?.direction ?? null,
            match.group,
            match.candidates.map(fit),
          ];
        }),
      recorded: review.statement.rows.length - review.matches.size,
    }),
  ).slice(0, 32);
};

/** Rows a lead read from images of a scan: no text on the page to check them against. */
const fromScan = (review: Review) => review.source === "agent" && review.format !== "pdf";
/** Why no match starts ticked, when the rows themselves may be wrong. */
const heldBackWhy = (review: Review) =>
  (review.missing?.length ?? 0) > 0
    ? "Nothing is ticked: rows recorded before from this statement aren't all in this reading (named above). Check the statement, then tick what's right."
    : fromScan(review)
      ? "Nothing is ticked: these rows were read from images of a scan. Check each against the statement, then tick it."
      : review.statement.check.status === "off"
        ? "Nothing is ticked: the statement doesn't check out, so a row may be misread. Check each, then tick it."
        : review.statement.check.status === "unchecked"
          ? "Nothing is ticked: Avalon Flow couldn't check these rows against the statement's own balances and text. Check each, then tick it."
          : undefined;
const alertLines = (check: AlertCheck, currency: string) => [
  ...(check.merged === 0
    ? []
    : [
        `${check.merged} row${check.merged === 1 ? " is" : "s are"} already in Bank transactions from bank alerts: the same entr${check.merged === 1 ? "y" : "ies"}, not new ones.`,
      ]),
  ...(check.notOnStatement.length === 0
    ? []
    : [
        `In bank alerts, not on this statement: ${check.notOnStatement
          .slice(0, 4)
          .map(
            (one) =>
              `${shortDay(one.date)} ${money(one.amountMinor, currency)}${one.direction === null ? "" : one.direction === "credit" ? " in" : " out"} (${one.key})`,
          )
          .join(", ")}${
          check.notOnStatement.length > 4 ? `, and ${check.notOnStatement.length - 4} more` : ""
        }. They stay in Bank transactions; check the statement covers those days.`,
      ]),
  ...(check.notInAlerts === 0
    ? []
    : [
        `On this statement, not in any bank alert since ${shortDay(check.alertsSince)}: ${check.notInAlerts} row${check.notInAlerts === 1 ? "" : "s"}.`,
      ]),
];
const missingLine = (missing: ReadonlyArray<Missing>, currency: string) =>
  `Recorded before, not found in this reading: ${missing
    .slice(0, 4)
    .map(
      (one) =>
        `${one.date === null ? "undated" : shortDay(one.date)} ${one.amountMinor === null ? "" : money(one.amountMinor, currency)}${one.direction === null ? "" : one.direction === "credit" ? " in" : " out"} (${one.key})`,
    )
    .join(
      ", ",
    )}${missing.length > 4 ? `, and ${missing.length - 4} more` : ""}. They stay recorded until you undo them.`;

export const defaultSelection = (review: Review): KinStatementSelection => ({
  revision: 0,
  ticked: heldBackWhy(review) === undefined ? "all" : "none",
  except: [],
  picks: [],
  suggestions: false,
  actions: [],
});

export type Decision = {
  readonly row: number;
  readonly option?: number;
  readonly action?: {
    readonly action: "expense" | "transfer" | "ignore";
    readonly vendor?: string;
    readonly category?: string;
  };
};

/** What Confirm records for a selection, row by row in statement order; held rows never. */
export const decisionsOf = (
  review: Review,
  selection: KinStatementSelection,
  held: Held = NONE,
) => {
  const except = new Set(selection.except);
  const picks = new Map(selection.picks.map((one) => [one.row, one.option]));
  const actions = new Map(selection.actions.map((one) => [one.row, one.action]));
  const decisions: Array<Decision> = [];
  for (const [row, match] of [...review.matches.entries()].toSorted(
    ([left], [right]) => left - right,
  )) {
    if (held.has(row)) continue;
    if (match.group === "matched") {
      if ((selection.ticked === "all") !== except.has(row)) decisions.push({ row, option: 0 });
    } else if (match.group === "choose") {
      const option = picks.get(row);
      if (option !== undefined) decisions.push({ row, option });
    } else {
      const suggested = selection.suggestions ? match.suggestion.action : "later";
      const action = actions.get(row) ?? suggested;
      if (action !== "later")
        decisions.push({
          row,
          action: {
            action,
            ...(action === "expense" && match.suggestion.vendor !== undefined
              ? { vendor: match.suggestion.vendor }
              : {}),
            ...(action === "expense" && match.suggestion.category !== undefined
              ? { category: match.suggestion.category }
              : {}),
          },
        });
    }
  }
  return decisions;
};

const chosenCounts = (review: Review, selection: KinStatementSelection, held: Held) => {
  const counts = { matched: 0, choose: 0, unmatched: 0 };
  for (const decision of decisionsOf(review, selection, held))
    counts[review.matches.get(decision.row)!.group] += 1;
  return counts;
};

/** The selection after one change on the card, or why the change can't be made. */
export const changeSelection = (
  review: Review,
  selection: KinStatementSelection,
  change: KinStatementSelectChange,
  held: Held = NONE,
): KinStatementSelection | string => {
  const match = "row" in change ? review.matches.get(change.row) : undefined;
  if ("row" in change && held.has(change.row))
    return "That row is already recorded from this statement; undo it first to change it.";
  const next = { ...selection, revision: selection.revision + 1 };
  switch (change._tag) {
    case "tick": {
      if (match?.group !== "matched") return "That row isn't one of this card's matches.";
      const except = new Set(selection.except);
      if ((selection.ticked === "all") === change.ticked) except.delete(change.row);
      else except.add(change.row);
      return { ...next, except: [...except].toSorted((left, right) => left - right) };
    }
    case "tickAll":
      return { ...next, ticked: change.ticked ? "all" : "none", except: [] };
    case "pick": {
      if (match?.group !== "choose") return "That row has no matches to pick from.";
      const picks = selection.picks.filter((one) => one.row !== change.row);
      if (change.option === null) return { ...next, picks };
      const candidate = match.candidates[change.option];
      if (candidate === undefined) return "That match isn't one of this row's.";
      const other = selection.picks.find(
        (one) =>
          one.row !== change.row &&
          review.matches.get(one.row)?.candidates[one.option]?.recordId === candidate.recordId,
      );
      if (other !== undefined) {
        const row = review.statement.rows[other.row]!;
        return `${candidate.key} is already picked for the ${shortDay(row.date)} row of ${money(row.amountMinor, review.statement.currency)}. One entry answers one row.`;
      }
      return {
        ...next,
        picks: [...picks, { row: change.row, option: change.option }].toSorted(
          (left, right) => left.row - right.row,
        ),
      };
    }
    case "action": {
      if (match?.group !== "unmatched") return "That row isn't one Avalon Flow left unmatched.";
      if (change.action === "expense" && review.statement.rows[change.row]?.direction !== "debit")
        return "Only money out can be recorded as an expense.";
      return {
        ...next,
        actions: [
          ...selection.actions.filter((one) => one.row !== change.row),
          { row: change.row, action: change.action },
        ].toSorted((left, right) => left.row - right.row),
      };
    }
    case "suggestions":
      // Taking Kin's suggestions replaces the owner's own choice on each row Kin suggests for.
      return {
        ...next,
        suggestions: true,
        actions: selection.actions.filter(
          (one) => review.matches.get(one.row)?.suggestion.action === "later",
        ),
      };
  }
};

/** The review card: its first rows, its counts and the owner's selection so far. */
export const reviewCard = (
  statementId: string,
  review: Review,
  categories: ReadonlyArray<string>,
  selection: KinStatementSelection = defaultSelection(review),
  held: Held = NONE,
  elsewhere: Held = NONE,
): KinStatementReviewCard => {
  const { statement } = review;
  const currency = statement.currency;
  const shown = elsewhere.size === 0 ? held : new Map([...elsewhere, ...held]);
  const page = (section: KinStatementSection) =>
    rowsOf(review, section, 0, KIN_STATEMENT_CARD_ROWS, shown);
  const matched = page("matched");
  const choose = page("choose");
  const unmatched = page("unmatched");
  const credits = statement.rows.filter((row) => row.direction === "credit");
  const debits = statement.rows.filter((row) => row.direction === "debit");
  const total = (rows: typeof credits) =>
    money(
      rows.reduce((sum, row) => sum + row.amountMinor, 0),
      currency,
    );
  const recorded = statement.rows.length - review.matches.size;
  const missing = review.missing ?? [];
  const account =
    statement.account === null
      ? (statement.bank ?? "Statement")
      : `${statement.bank ?? (statement.kind === "card" ? "Card" : "Account")} ••${statement.account}`;
  const period =
    statement.from !== null && statement.to !== null
      ? ` · ${shortDay(statement.from)} to ${shortDay(statement.to)}`
      : "";
  const heldBack = heldBackWhy(review);
  return {
    text: STATEMENT_REVIEW_TEXT,
    statementId,
    hash: reviewHash(statementId, review),
    title: clamp(`${account}${period}`, 200),
    summary: [
      ...(statement.currencyChoice === undefined
        ? []
        : [
            `The file doesn't say which currency it is in; shown in ${currency}. Pick its currency on the card below: nothing is recorded until you do.`,
          ]),
      `${statement.rows.length} rows: ${credits.length} in (${total(credits)}), ${debits.length} out (${total(debits)}).`,
      ...(statement.openingMinor === null || statement.closingMinor === null
        ? []
        : [
            `Opening ${money(statement.openingMinor, currency)}, closing ${money(statement.closingMinor, currency)}.`,
          ]),
      statement.check.line,
      ...(recorded === 0
        ? []
        : [
            `${recorded} row${recorded === 1 ? " is" : "s are"} already recorded in Bank transactions.`,
          ]),
      ...(held.size === 0
        ? []
        : [
            `${held.size} row${held.size === 1 ? " was" : "s were"} recorded from this statement before; Undo takes ${held.size === 1 ? "it" : "them"} back.`,
          ]),
      ...(missing.length === 0 ? [] : [missingLine(missing, currency)]),
      ...(review.alerts === undefined ? [] : alertLines(review.alerts, currency)),
      ...(fromScan(review)
        ? ["These rows were read from images of a scanned statement: check them against it."]
        : review.source === "agent"
          ? [
              statement.check.status === "adds_up"
                ? "Avalon Flow's lead read these rows from the statement's pages, and Avalon Flow found each one in the PDF's own text."
                : "Avalon Flow's lead read these rows from the statement's pages; Avalon Flow couldn't tie them all to the PDF's text.",
            ]
          : []),
    ].map((line) => clamp(line, 300)),
    balance: statement.check.status,
    ...(review.source === "agent" ? { readByAgent: true as const } : {}),
    matched: matched.matched,
    choose: choose.choose,
    unmatched: unmatched.unmatched,
    counts: { matched: matched.total, choose: choose.total, unmatched: unmatched.total },
    selection,
    chosen: chosenCounts(review, selection, shown),
    ...(heldBack === undefined ? {} : { heldBack }),
    ...(held.size === 0 ? {} : { recordedHere: held.size }),
    recorded,
    categories: [...categories],
    status: "open",
  };
};
