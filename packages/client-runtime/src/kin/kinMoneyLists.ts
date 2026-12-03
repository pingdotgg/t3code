import {
  kinBankDirection,
  kinWhenFormat,
  kinWhenParts,
  type KinBankRowMatch,
  type KinInvoiceRowDays,
  type KinListDefinition,
  type KinListPartyTotals,
  type KinListStateCounts,
  type KinPersonId,
  type KinRecord,
  type KinRecordKey,
  type KinRecordState,
  type KinWorkListInput,
  type KinWorkListResult,
} from "@t3tools/contracts";

import { kinCount } from "./kinCount.ts";
import { kinRowEstimate, type KinRates } from "./kinCurrency.ts";
import { kinCivilDaysBetween } from "./kinDays.ts";
import {
  kinCategoryLabel,
  kinListChips,
  kinListSameFilter,
  kinMoneyText,
  kinRecordName,
  kinTotalsLines,
  type KinListChip,
  type KinListContext,
  type KinListFilter,
} from "./kinLists.ts";
import { kinIsBankRegister } from "./kinShell.ts";
import { kinMoneyListChips } from "./kinMoney.ts";
import { KIN_MONEY_HOME } from "./kinMoneyHome.ts";
import { kinWorkDueLabel, kinWorkName } from "./kinWork.ts";

/**
 * The lists behind Money's home on the phone: bank lines and expenses by day, invoices by client,
 * each row worded by what it is and where it stands. Counts and sums are the host's; this only
 * words and orders what one page of the list holds.
 */

const KIN_MONEY_LISTS = {
  unexplained: "Unexplained",
  ignored: "Ignored",
  explained: "Explained",
  matchedTo: (title: string, more: number) =>
    more === 0 ? `Matched to ${title}` : `Matched to ${title} and ${more} more`,
  draft: "Draft",
  void: "Void",
  paid: "Paid",
  paidOn: (day: string) => `Paid ${day}`,
  credited: "Credited",
  accepted: "Accepted",
  toPay: "To pay",
  late: (days: number) => (days === 1 ? "1 day late" : `${days} days late`),
  lateToday: "Overdue today",
  wasDue: (day: string) => `Was due ${day}`,
  dueToday: "Due today",
  dueTomorrow: "Due tomorrow",
  dueIn: (days: number) => `Due in ${days} days`,
  daysLeft: (days: number) => (days === 1 ? "1 day left" : `${days} days left`),
  lastDay: "Last day today",
  sent: "Sent",
  expired: "Expired",
  toRepay: (name: string) => `${name} to be repaid`,
  /** Money's home words a partner's refund this way too. */
  refundHeld: (name: string) => `${KIN_MONEY_HOME.detail.refund} by ${name}`,
  noClient: "No client",
  invoices: (count: number) => kinCount(count, "invoice"),
  overdue: (amount: string) => `${amount} overdue`,
  nothingOwed: "Nothing owed",
  every: (count: number | null) => (count === null ? "Every invoice" : `Every invoice · ${count}`),
  moreClients: (count: number) => `${kinCount(count, "more client")}`,
} as const;

/** A tab with the host's count of what it lists; null where the host gave none. */
export interface KinListTab extends KinListChip {
  readonly count: string | null;
}

/** Money's tabs for a list, or its status chips, each with the host's count when it sent one. */
export function kinListTabs(
  def: KinListDefinition,
  filter: KinListFilter,
  month: string,
  counts: KinListStateCounts | null,
): ReadonlyArray<KinListTab> {
  const chips = kinMoneyListChips(def, filter, month) ?? kinListChips(def, filter);
  const countOf = (id: string): number | undefined => {
    if (counts === null) return undefined;
    if (id === "all") return counts.all;
    if (id === "late") return counts.late;
    // A count of another month than the tab's is no count of it.
    if (id === "month")
      return counts.month === undefined || counts.month === month ? counts.thisMonth : undefined;
    return counts.states.find((one) => one.state === id)?.count;
  };
  return chips.map((chip) => {
    const count = countOf(chip.id);
    return { ...chip, count: count === undefined ? null : String(count) };
  });
}

/**
 * The month Expenses' month tab counts and opens, `2026-11`: this month in the company's time
 * zone, so a count held from before its midnight never passes last month off as this one. With
 * no zone known, the month the host counted. The phone's own zone never decides it.
 */
export function kinListMonth(counts: KinListStateCounts | null, context: KinListContext): string {
  const zone = context.names.zone ?? null;
  if (zone !== null) return dayOf(context.now.getTime(), zone).slice(0, 7);
  return counts?.month ?? dayOf(context.now.getTime(), null).slice(0, 7);
}

const dayFormat = kinWhenFormat("date", { zone: "UTC" });
const dayYearFormat = kinWhenFormat("dateYear", { zone: "UTC" });
/** "Nov 20", with its year when it isn't this one. */
const dateText = (day: string, now: Date) =>
  (day.slice(0, 4) === String(now.getFullYear()) ? dayFormat : dayYearFormat).format(
    Date.parse(`${day}T00:00:00Z`),
  );

const dayOf = (ms: number, zone: string | null) => {
  try {
    return kinWhenParts(ms, zone ?? "UTC").isoDay;
  } catch {
    return kinWhenParts(ms, "UTC").isoDay;
  }
};
const dayAt = (at: string, zone: string | null) => dayOf(Date.parse(at), zone);
/** Whole days from `from` to `to`, both calendar days. */
const daysBetween = (from: string, to: string) =>
  kinCivilDaysBetween(Date.parse(`${from}T00:00:00Z`), Date.parse(`${to}T00:00:00Z`));

/** "3 days left" or "Last day today" on a waiting quote valid until `dueAt`; null once it has expired. */
export function kinQuoteLeft(dueAt: string, now: Date, zone: string | null): string | null {
  const left = daysBetween(dayOf(now.getTime(), zone), dayAt(dueAt, zone));
  if (left < 0) return null;
  return left === 0 ? KIN_MONEY_LISTS.lastDay : KIN_MONEY_LISTS.daysLeft(left);
}

/** The day a row belongs to: when it happened, else when it was added. */
const rowDay = (record: Pick<KinRecord, "dateAt" | "createdAt">, zone: string | null) =>
  dayAt(record.dateAt ?? record.createdAt, zone);

export interface KinMoneyListRowView {
  readonly key: KinRecordKey;
  /** What a tap opens: the entry a bank line was matched to, else the row itself. */
  readonly opens: KinRecordKey;
  readonly title: string;
  readonly line: string;
  /** The line in orange: something to look at. */
  readonly look: boolean;
  /** The red part, after the line: "18 days late". */
  readonly late: string | null;
  readonly amount: string | null;
  /** "₹60,000 still owed" on a part-paid invoice. */
  readonly owed: string | null;
  /** "about ₹8,200" beside a foreign amount, at the owner's rates; never added into anything. */
  readonly about: string | null;
  readonly state: KinRecordState;
  readonly closed: boolean;
  readonly accessibilityLabel: string;
}

/**
 * A bank line's amount with its way, as the host reads it: "+₹12,000.00" in, "−₹3,200.00" out.
 * A way the host can't read gets no sign it didn't give.
 */
const signed = (record: KinRecord) => {
  if (record.amount === undefined) return null;
  const way = kinBankDirection(record.fields?.direction);
  const size = Math.abs(record.amount.minor);
  if (way === null) return kinMoneyText(record.amount, true);
  const text = kinMoneyText({ ...record.amount, minor: way === "debit" ? -size : size }, true);
  return way === "credit" && size > 0 ? `+${text}` : text;
};

/**
 * When it falls due, from today: "Due in 5 days", or the red "18 days late". Whether it is late is
 * the host's (`record.late`), to the instant; the calendar only words it.
 */
function duePhrase(
  record: KinRecord,
  dueAt: string | null,
  today: string,
  zone: string | null,
  now: Date,
) {
  if (dueAt === null) return { line: null, late: null };
  const days = daysBetween(today, dayAt(dueAt, zone));
  if (record.late)
    return { line: null, late: days < 0 ? KIN_MONEY_LISTS.late(-days) : KIN_MONEY_LISTS.lateToday };
  if (days < 0)
    return { line: KIN_MONEY_LISTS.wasDue(dateText(dayAt(dueAt, zone), now)), late: null };
  return {
    line:
      days === 0
        ? KIN_MONEY_LISTS.dueToday
        : days === 1
          ? KIN_MONEY_LISTS.dueTomorrow
          : KIN_MONEY_LISTS.dueIn(days),
    late: null,
  };
}

const joined = (parts: ReadonlyArray<string | null>) =>
  parts.filter((one) => one !== null && one !== "").join(" · ");

/** Where the row stands, in its list's words: the status part of its line and any red part. */
function standing(
  record: KinRecord,
  def: KinListDefinition,
  context: KinListContext,
  match: KinBankRowMatch | undefined,
  days: KinInvoiceRowDays | undefined,
) {
  const words = KIN_MONEY_LISTS;
  const zone = context.names.zone ?? null;
  const today = dayOf(context.now.getTime(), zone);
  const plain = { status: null as string | null, late: null as string | null, look: false };
  switch (kinIsBankRegister(def) ? "bank" : def.list) {
    case "bank": {
      const [first] = match?.to ?? [];
      if (record.state === "open") return { ...plain, status: words.unexplained, look: true };
      if (record.state === "dropped") return { ...plain, status: words.ignored };
      if (first !== undefined)
        return { ...plain, status: words.matchedTo(first.title, (match?.to.length ?? 1) - 1) };
      return {
        ...plain,
        status:
          record.listCategory === undefined
            ? words.explained
            : kinCategoryLabel(record.listCategory, def),
      };
    }
    case "invoices": {
      if (record.state === "open") return { ...plain, status: words.draft };
      if (record.state === "dropped") return { ...plain, status: words.void };
      // The day it was paid as the host has it; when the host doesn't say, only that it was paid.
      if (record.state === "done")
        return {
          ...plain,
          status:
            days?.credited === true
              ? words.credited
              : days?.paidOn === undefined
                ? words.paid
                : words.paidOn(dateText(days.paidOn, context.now)),
        };
      // With no due date of its own, it falls due by its client's terms, on the host's day.
      const due = duePhrase(record, record.dueAt ?? days?.dueAt ?? null, today, zone, context.now);
      return { ...plain, status: due.line, late: due.late };
    }
    case "quotes": {
      if (record.state === "open") return { ...plain, status: words.draft };
      if (record.state === "done") return { ...plain, status: words.accepted };
      if (record.state === "dropped")
        return { ...plain, status: def.stateLabels?.dropped ?? words.void };
      const left = record.dueAt === null ? null : kinQuoteLeft(record.dueAt, context.now, zone);
      if (record.dueAt !== null && left === null) return { ...plain, late: words.expired };
      return { ...plain, status: left ?? def.stateLabels?.waiting ?? words.sent };
    }
    case "expenses": {
      const funded = record.fields?.fundedBy;
      const settled = record.fields?.reimbursement;
      // A partner's money: owed back until it is repaid, unless it was given. A refund they took is
      // the company's money they hold, never one owed back to them.
      const partner =
        typeof funded === "string" &&
        funded.startsWith("person:") &&
        settled !== "repaid" &&
        settled !== "not reimbursable"
          ? kinWorkName(
              { _tag: "person", personId: funded.slice("person:".length) as KinPersonId },
              context.names,
              "You",
            )
          : null;
      const category =
        record.listCategory === undefined ? null : kinCategoryLabel(record.listCategory, def);
      const refund = (record.amount?.minor ?? 0) < 0;
      const repay =
        partner === null ? null : refund ? words.refundHeld(partner) : words.toRepay(partner);
      if (record.state === "dropped") return { ...plain, status: words.void };
      if (record.state === "open") {
        const due = duePhrase(record, record.dueAt, today, zone, context.now);
        return {
          status: joined([category, def.stateLabels?.open ?? words.toPay, due.line, repay]),
          late: due.late,
          look: repay !== null,
        };
      }
      return { ...plain, status: joined([category, repay]), look: repay !== null };
    }
    default:
      return plain;
  }
}

/**
 * One row of a Money list, in a person's words: a bank line by what it was matched to, an invoice
 * by how late it is, a quote by the days it has left, an expense by whom it is to be repaid to.
 * The entry's number is the line's last, quiet part; a bank line has none worth saying.
 */
export function kinMoneyListRow(
  record: KinRecord,
  def: KinListDefinition,
  context: KinListContext,
  options: {
    readonly match?: KinBankRowMatch | undefined;
    /** The client the list is narrowed to, which its rows needn't say again. */
    readonly party?: KinRecordKey | null;
    readonly rates?: KinRates | null;
    /** An invoice's days as the host counts them (`invoiceDays`). */
    readonly days?: KinInvoiceRowDays | undefined;
  } = {},
): KinMoneyListRowView {
  const bank = kinIsBankRegister(def);
  const { status, late, look } = standing(record, def, context, options.match, options.days);
  const party =
    record.party === undefined || record.party.key === (options.party ?? null)
      ? null
      : record.party.title;
  const partPaid =
    record.balance !== undefined &&
    record.amount !== undefined &&
    record.balance.minor > 0 &&
    record.balance.minor < record.amount.minor;
  const amount = bank
    ? signed(record)
    : record.amount === undefined
      ? null
      : kinMoneyText(record.amount);
  const owed = partPaid ? `${kinMoneyText(record.balance!)} still owed` : null;
  const about =
    bank || record.amount === undefined
      ? null
      : (kinRowEstimate(record.amount, options.rates ?? null)?.text ?? null);
  const line = joined([
    status,
    party,
    bank ? null : kinRecordName(record.key, record.fields?.number),
  ]);
  const [matchedTo] = options.match?.to ?? [];
  return {
    key: record.key,
    opens: bank && record.state === "done" && matchedTo !== undefined ? matchedTo.key : record.key,
    title: forWhat(record),
    line,
    look,
    late,
    amount,
    owed,
    about,
    state: record.state,
    // An explained bank line or a paid expense is the usual state, not a finished one: only void dims.
    closed:
      record.state === "dropped" || (record.state === "done" && !bank && def.list !== "expenses"),
    accessibilityLabel: [forWhat(record), amount, about, owed, late, line]
      .filter((one) => one !== null && one !== "")
      .join(". "),
  };
}

/** "Saffron Lane Hotels: brand film" is "Brand film" beside the client the line already names. */
const forWhat = (record: KinRecord) => {
  const lead = record.party === undefined ? null : `${record.party.title}: `;
  if (lead === null || !record.title.startsWith(lead) || record.title.length === lead.length)
    return record.title;
  const rest = record.title.slice(lead.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

export interface KinInvoiceClientView {
  readonly id: string;
  /** Null for invoices with no client. */
  readonly party: { readonly key: KinRecordKey; readonly title: string } | null;
  readonly title: string;
  readonly line: string;
  readonly late: string | null;
  readonly amounts: ReadonlyArray<string>;
}

/** Each client's invoices as the host adds them up: count, owed, and the overdue part in red. */
function kinInvoiceClients(
  parties: ReadonlyArray<KinListPartyTotals>,
): ReadonlyArray<KinInvoiceClientView> {
  // The host's order (most invoices first), with the invoices no client holds last.
  const named = [
    ...parties.filter((one) => one.party !== null),
    ...parties.filter((one) => one.party === null),
  ];
  return named.map((one, index) => ({
    id: one.party?.key ?? `none:${index}`,
    party: one.party,
    title: one.party?.title ?? KIN_MONEY_LISTS.noClient,
    line: KIN_MONEY_LISTS.invoices(one.count),
    late:
      one.overdue.length === 0
        ? null
        : KIN_MONEY_LISTS.overdue(kinTotalsLines(one.overdue).join(" and ")),
    amounts: one.owed.length === 0 ? [KIN_MONEY_LISTS.nothingOwed] : kinTotalsLines(one.owed),
  }));
}

export type KinMoneyListItem =
  | { readonly kind: "day"; readonly id: string; readonly label: string }
  | { readonly kind: "row"; readonly id: string; readonly row: KinMoneyListRowView }
  | { readonly kind: "owing"; readonly id: string; readonly owing: KinInvoiceClientView }
  | { readonly kind: "every"; readonly id: string; readonly label: string };

/** Whether this list is one Money words its own way on the phone. */
export const kinMoneyListWorded = (def: Pick<KinListDefinition, "list" | "name" | "builtIn">) =>
  kinIsBankRegister(def) ||
  def.list === "expenses" ||
  def.list === "invoices" ||
  def.list === "quotes";

/**
 * What the list shows, in order. Bank lines and expenses under a heading per day, as the host
 * pages them. Invoices open on their clients when the host sent each one's figures and nothing
 * narrows the list, with "Every invoice" below; otherwise the rows themselves.
 */
export function kinMoneyListItems(input: {
  readonly def: KinListDefinition;
  readonly records: ReadonlyArray<KinRecord>;
  readonly context: KinListContext;
  readonly filter: KinListFilter;
  readonly matched: ReadonlyMap<string, KinBankRowMatch>;
  readonly parties: ReadonlyArray<KinListPartyTotals> | null;
  /** Clients past those `parties` lists, as the host counted them. */
  readonly omitted?: number;
  /** Invoice rows' days, by key (`invoiceDays`). */
  readonly days?: ReadonlyMap<string, KinInvoiceRowDays>;
  /** The person asked for every invoice instead of the clients. */
  readonly flat: boolean;
  /** The host's count of every match; null before it answers. */
  readonly total: number | null;
  /** The host pages newest first by day; an older one doesn't, so its rows aren't put under days. */
  readonly dayOrdered: boolean;
  readonly rates?: KinRates | null;
}): ReadonlyArray<KinMoneyListItem> {
  const { def, context, filter } = input;
  const zone = context.names.zone ?? null;
  if (
    def.list === "invoices" &&
    !input.flat &&
    input.parties !== null &&
    input.parties.length > 0 &&
    filter.party === null &&
    !filter.noParty &&
    filter.text.trim() === ""
  )
    return [
      ...kinInvoiceClients(input.parties).map((owing): KinMoneyListItem => ({
        kind: "owing",
        id: `owing:${owing.id}`,
        owing,
      })),
      // Their invoices are under "Every invoice", as is every other.
      ...((input.omitted ?? 0) > 0
        ? [
            {
              kind: "every" as const,
              id: "more",
              label: KIN_MONEY_LISTS.moreClients(input.omitted ?? 0),
            },
          ]
        : []),
      { kind: "every", id: "every", label: KIN_MONEY_LISTS.every(input.total) },
    ];
  const party = filter.party?.key ?? null;
  const byDay =
    input.dayOrdered &&
    (kinIsBankRegister(def) || def.list === "expenses") &&
    filter.groupBy === "none";
  const items: Array<KinMoneyListItem> = [];
  let current: string | null = null;
  for (const record of input.records) {
    if (byDay) {
      const day = rowDay(record, zone);
      if (day !== current) {
        current = day;
        items.push({
          kind: "day",
          id: `day:${day}`,
          label: kinWorkDueLabel(day, context.now, zone),
        });
      }
    }
    const row = kinMoneyListRow(record, def, context, {
      match: input.matched.get(record.key),
      days: input.days?.get(record.key),
      party,
      rates: input.rates ?? null,
    });
    items.push({ kind: "row", id: row.key, row });
  }
  return items;
}

/** What the host sent beside a list's pages: counts per tab, clients, and bank matches so far. */
export interface KinListBeside {
  readonly filter: KinListFilter;
  readonly counts: KinListStateCounts | null;
  readonly parties: ReadonlyArray<KinListPartyTotals> | null;
  readonly omitted: number;
  readonly matched: ReadonlyMap<string, KinBankRowMatch>;
  readonly days: ReadonlyMap<string, KinInvoiceRowDays>;
}

const NO_MATCHES: ReadonlyMap<string, KinBankRowMatch> = new Map();
const NO_DAYS: ReadonlyMap<string, KinInvoiceRowDays> = new Map();
/** The filter as its tabs leave it: a count per tab holds whichever tab is open. */
const tabless = (filter: KinListFilter): KinListFilter => ({
  ...filter,
  show: "all",
  late: false,
  spent: null,
});

/**
 * One page's answer folded into what the list held. A first page starts again: what it doesn't
 * carry, the host has none of, so nothing from before stands beside its rows.
 */
export function kinListBeside(
  before: KinListBeside | null,
  filter: KinListFilter,
  input: Pick<KinWorkListInput, "cursor">,
  result: Pick<
    KinWorkListResult,
    "stateCounts" | "parties" | "partiesOmitted" | "matched" | "days"
  >,
): KinListBeside {
  const same = before !== null && kinListSameFilter(before.filter, filter);
  const fresh = input.cursor === undefined || !same;
  const matched = new Map(fresh ? [] : before.matched);
  for (const one of result.matched ?? []) matched.set(one.key, one);
  const days = new Map(fresh ? [] : before.days);
  for (const one of result.days ?? []) days.set(one.key, one);
  const counts =
    result.stateCounts ??
    (!fresh && before !== null && kinListSameFilter(tabless(before.filter), tabless(filter))
      ? before.counts
      : null);
  return {
    filter,
    counts,
    parties: result.parties ?? (fresh ? null : before.parties),
    omitted:
      result.parties === undefined ? (fresh ? 0 : before.omitted) : (result.partiesOmitted ?? 0),
    matched,
    days,
  };
}

/** What still speaks for the filter shown: counts across its tabs, the rest for it alone. */
export function kinListBesideFor(beside: KinListBeside | null, filter: KinListFilter) {
  const same = beside !== null && kinListSameFilter(beside.filter, filter);
  return {
    counts:
      beside !== null && kinListSameFilter(tabless(beside.filter), tabless(filter))
        ? beside.counts
        : null,
    parties: same ? beside.parties : null,
    omitted: same ? beside.omitted : 0,
    matched: same ? beside.matched : NO_MATCHES,
    days: same ? beside.days : NO_DAYS,
  };
}
