import {
  kinWhenFormat,
  kinWhenParts,
  type KinCash,
  type KinCompanyProfile,
  type KinFigureBehind,
  type KinListDefinition,
  type KinMoneySummary,
  type KinNamedFigure,
  type KinOutlook,
  type KinRecordKey,
  type KinSignedMoney,
} from "@t3tools/contracts";

import { kinCount } from "./kinCount.ts";
import { KIN_CURRENCY } from "./kinCurrency.ts";
import {
  KIN_LIST_DEFAULT_FILTER,
  kinMoneyText,
  kinTotalsLines,
  kinTotalsText,
} from "./kinLists.ts";
import { KIN_MONEY, kinMoneyView, type KinListOpen } from "./kinMoney.ts";
import { kinWorkDueLabel } from "./kinWork.ts";

/**
 * Money's home on the phone: the bank's own figure first, then the newest bank lines, what is
 * owed either way, partners, one row each for the month, the next 30 days and what to look at,
 * and one quiet row for set-up. Every figure is the host's; this only words and orders them.
 */

export const KIN_MONEY_HOME = {
  bank: "In the bank",
  notRead: "Not read yet",
  notReadDetail:
    "Avalon Flow reads the balance from your bank's alert mails, or from a statement you send.",
  turnOnAlerts: "Turn on bank alerts",
  sendStatement: "Send a statement instead",
  estimate: "Estimate",
  accounts: (count: number) => kinCount(count, "account"),
  recent: "Recent",
  recorded: "Recorded in Avalon Flow",
  all: "All",
  unexplained: "Unexplained",
  owed: "Owed",
  clientsOwe: "Clients owe you",
  youOwe: "You owe",
  nothingOwed: "Nothing owed either way",
  overdue: (amount: string) => `${amount} overdue`,
  dueThisWeek: (count: number) => `${count} due this week`,
  late: (count: number) => `${count} late`,
  partners: "Partners",
  isOwed: (name: string) => `${name} is owed`,
  holds: (name: string) => `${name} holds`,
  nextDays: "Next 30 days",
  toLook: "To look at",
  suggested: (count: number) =>
    `${kinCount(count, "suggested entry", "suggested entries")} to keep`,
  facts: (count: number) => `${kinCount(count, "thing")} to look at`,
  nothingIn: "Nothing due in",
  nothingOut: "nothing due out",
  inOut: (received: string, spent: string) => `${received} in · ${spent} out`,
  setup: "Statements, bank alerts, rates and more",
  setupTitle: "More",
  setupGroup: "Set-up",
  statements: "Statements",
  rates: {
    updated: (day: string) => `ECB reference rates, updated ${day}`,
    own: (currencies: ReadonlyArray<string>) => `your own for ${currencies.join(", ")}`,
    retrying: "the last fetch failed, Avalon Flow tries again each day",
    never:
      "Not fetched yet. Avalon Flow fetches the ECB's rates each day and uses them once it has them",
    failing: "Avalon Flow couldn't fetch the ECB's rates yet and tries again each day",
    off: "Reference rates are off, so only rates you set are used",
    offShort: "reference rates are off",
  },
  nothingBehind: "Nothing is behind this figure now.",
  loading: "Loading…",
  loadFailed: "Couldn't load the bank figure",
  recordedSince: "recorded in Avalon Flow",
  /** "Since then: ₹12,000 in · ₹3,200 out, recorded in Kin". */
  since: (parts: ReadonlyArray<string>) =>
    `Since then: ${parts.join(" · ")}, recorded in Avalon Flow`,
  sinceDay: (day: string, parts: ReadonlyArray<string>) =>
    `Since ${day}: ${parts.join(" · ")}, recorded in Avalon Flow`,
  estimateMadeOf: (bank: string, day: string, moved: ReadonlyArray<string>) =>
    moved.length === 0
      ? `The bank said ${bank} on ${day}. Nothing recorded since changes it.`
      : `The bank said ${bank} on ${day}. Since then Avalon Flow recorded ${moved.join(" and ")}.`,
  alertWord: "bank alert",
  statementWord: "statement",
  asOfWord: (day: string) => `as of ${day}`,
  detail: {
    alert: "Bank alert",
    statement: "Last statement you confirmed",
    closed: (day: string) => `Closed ${day}`,
    daysOld: (days: number) => `${days} days old`,
    noStatement: "No confirmed statement yet",
    noStatementLine: "Send one so Avalon Flow can check this account",
    apart: "Looks like another account",
    apartLine: "Send the missing month's statement so the two link up",
    moneyIn: "Money in",
    moneyOut: "Money out",
    refunded: "Refunded",
    entriesMore: (count: number) => `${count} more`,
    paid: "Paid personally",
    refund: "Refund received personally",
    notCounted: "Not counted yet",
    statementTo: (day: string) => `Statement to ${day}`,
    standing: {
      "not yet confirmed": "Read, waiting for you to confirm",
      "its totals don't check out": "Doesn't add up, so not counted",
      "its confirm was undone": "Confirmed, then undone",
    },
    ownedOnCard: "owed on card",
    note: "The figure at the top is the bank's own. Avalon Flow shows what it recorded since then beside it and never adds it in.",
    estimateNote:
      "The estimate is the bank's last figure plus what Avalon Flow recorded since. It assumes every payment went through these accounts.",
  },
  /** The computer's wider home: the month and the next 30 days under one heading. */
  monthAndNext: "This month and next",
  /** The computer's name for the set-up row; its line is `setup`. */
  moreTitle: "More in Money",
  sendOne: "Send a statement",
} as const;

/** Signed with a real minus, paise always: the bank's own figure. */
const exact = (money: KinSignedMoney) => kinMoneyText(money, true);
/** "+₹12,000.00", "−₹3,200.00": a line in or out. */
const signedLine = (money: KinSignedMoney) =>
  money.minor > 0 ? `+${kinMoneyText(money, true)}` : kinMoneyText(money, true);
const positive = (money: KinSignedMoney) => ({ ...money, minor: Math.abs(money.minor) });
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const lower = (label: string) =>
  label === "Today" || label === "Yesterday" || label === "Tomorrow" ? label.toLowerCase() : label;

const dayOf = (at: string | number, zone: string) => {
  const ms = typeof at === "number" ? at : Date.parse(at);
  try {
    return kinWhenParts(ms, zone).isoDay;
  } catch {
    return kinWhenParts(ms, "UTC").isoDay;
  }
};
const clock = (at: string, zone: string) => {
  try {
    return kinWhenFormat("time", { zone }).format(Date.parse(at));
  } catch {
    return kinWhenFormat("time").format(Date.parse(at));
  }
};
/** "today 14:20", "27 Nov 09:12": when a bank alert was sent. */
const alertWhen = (at: string, zone: string, now: Date) =>
  `${lower(kinWorkDueLabel(dayOf(at, zone), now, zone))} ${clock(at, zone)}`;
/** "today", "yesterday", "31 Oct", with its year when it isn't this one: a statement's day. */
const dayLabel = (day: string, now: Date, zone: string | null = null) => {
  const word = lower(kinWorkDueLabel(day, now, zone));
  if (word === "today" || word === "yesterday" || word === "tomorrow") return word;
  return dateOnly(day, now);
};
/** "31 Oct" always: a statement is named by the day it closed on. */
const dateOnly = (day: string, now: Date) => {
  const style = day.slice(0, 4) === String(now.getFullYear()) ? "date" : "dateYear";
  return kinWhenFormat(style, { zone: "UTC" }).format(Date.parse(`${day}T00:00:00Z`));
};

// In the bank

export interface KinBankFigureView {
  readonly id: string;
  /** "₹4,82,310.50", "about ₹4,82,600"; null when no total can be given. */
  readonly amount: string | null;
  readonly basis: "bank" | "estimate" | "withheld";
  /** Fits the 26 pt hero at the smallest phone; longer drops a size, never cut. */
  readonly large: boolean;
  /** "HDFC ••4821 · bank alert, today 14:20", or what the estimate is made of. */
  readonly source: string;
  /** What Kin recorded since, beside the figure and never added in; null when nothing moved. */
  readonly since: string | null;
}

export type KinBankHeroView =
  | { readonly state: "read"; readonly figures: ReadonlyArray<KinBankFigureView> }
  | { readonly state: "notRead" };

const named = (cash: KinCash, name: string) =>
  (cash.figures ?? []).filter((figure) => figure.name === name);
const currencyOf = (figure: KinNamedFigure) =>
  figure.values[0]?.currency ?? figure.parts?.[0]?.values[0]?.currency ?? "";

/** Word the direction of each nonzero movement from the host. */
const movedParts = (moneyIn: KinSignedMoney | undefined, moneyOut: KinSignedMoney | undefined) => [
  ...(moneyIn === undefined || moneyIn.minor === 0
    ? []
    : [`${kinMoneyText(positive(moneyIn))} in`]),
  ...(moneyOut === undefined || moneyOut.minor === 0
    ? []
    : [`${kinMoneyText(positive(moneyOut))} ${moneyOut.minor > 0 ? "refunded" : "out"}`]),
];
const partValue = (figure: KinNamedFigure | undefined, label: string) =>
  figure?.parts?.find((part) => part.label === label)?.values[0];

/** One currency's figure from the host's named figures. */
function namedFigure(cash: KinCash, balance: KinNamedFigure, now: Date): KinBankFigureView {
  const zone = cash.timeZone;
  const currency = currencyOf(balance);
  const same = (figure: KinNamedFigure) => currencyOf(figure) === currency;
  const moved = named(cash, "cash.moved_since").find(same);
  const estimate = named(cash, "cash.estimate").find(same);
  const moneyIn = partValue(moved, KIN_MONEY_HOME.detail.moneyIn);
  const moneyOut = partValue(moved, KIN_MONEY_HOME.detail.moneyOut);
  const parts = movedParts(moneyIn, moneyOut);
  const value = balance.values[0];
  if (value === undefined)
    return {
      id: currency,
      amount: null,
      basis: "withheld",
      large: false,
      source: balance.line ?? KIN_MONEY_HOME.accounts(balance.parts?.length ?? 0),
      since: null,
    };
  const accounts = balance.parts?.length ?? 1;
  const statementDay = (() => {
    const account = cash.accounts.find((one) => one.label === balance.label);
    // A statement's figure is true at the end of its day: the day is the one before that instant.
    return (
      account?.on ??
      (balance.asOf === null ? cash.today : dayOf(Date.parse(balance.asOf) - 1000, zone))
    );
  })();
  const when =
    balance.source === "bank alert" && balance.asOf !== null
      ? `${KIN_MONEY_HOME.alertWord}, ${alertWhen(balance.asOf, zone, now)}`
      : balance.source === "statement"
        ? `${KIN_MONEY_HOME.statementWord}, ${dateOnly(statementDay, now)}`
        : KIN_MONEY_HOME.asOfWord(dayLabel(statementDay, now));
  const who = accounts === 1 ? balance.label : KIN_MONEY_HOME.accounts(accounts);
  const estimated = estimate?.values[0];
  if (estimated !== undefined) {
    const amount = `about ${kinMoneyText(estimated)}`;
    return {
      id: currency,
      amount,
      basis: "estimate",
      large: amount.length <= 22,
      source: KIN_MONEY_HOME.estimateMadeOf(exact(value), dateOnly(statementDay, now), parts),
      since: null,
    };
  }
  const amount = exact(value);
  return {
    id: currency,
    amount,
    basis: "bank",
    large: amount.length <= 16,
    source: `${who} · ${when}`,
    since: parts.length === 0 ? null : KIN_MONEY_HOME.since(parts),
  };
}

/** From an older host, which names no figure: each account's own, or the host's statement total. */
function olderFigures(cash: KinCash, now: Date): ReadonlyArray<KinBankFigureView> {
  const zone = cash.timeZone;
  const fromCurrencies = cash.byCurrency.map((one): KinBankFigureView => {
    const mine = cash.accounts.filter((account) => account.balance.currency === one.currency);
    const single = mine.length === 1 ? mine[0]! : null;
    const moved = movedParts(one.receivedSince, {
      ...one.spentSince,
      minor: -one.spentSince.minor,
    });
    const since =
      moved.length === 0 ? null : KIN_MONEY_HOME.sinceDay(dayLabel(one.since, now), moved);
    if (single?.alert !== undefined) {
      const amount = exact(single.alert.balance);
      return {
        id: one.currency,
        amount,
        basis: "bank",
        large: amount.length <= 16,
        source: `${single.label} · ${KIN_MONEY_HOME.alertWord}, ${alertWhen(single.alert.at, zone, now)}`,
        // What was recorded counts from the statement's day, not the alert's: not "since then".
        since,
      };
    }
    const total = single?.balance ?? one.total;
    if (total === null)
      return {
        id: one.currency,
        amount: null,
        basis: "withheld",
        large: false,
        source: `No total: two accounts look the same`,
        since: null,
      };
    if (one.stale && one.estimate !== null) {
      const amount = `about ${kinMoneyText(one.estimate)}`;
      return {
        id: one.currency,
        amount,
        basis: "estimate",
        large: amount.length <= 22,
        source: KIN_MONEY_HOME.estimateMadeOf(exact(total), dateOnly(one.since, now), moved),
        since: null,
      };
    }
    const amount = exact(total);
    return {
      id: one.currency,
      amount,
      basis: "bank",
      large: amount.length <= 16,
      source: `${single?.label ?? KIN_MONEY_HOME.accounts(one.accounts)} · ${KIN_MONEY_HOME.statementWord}, ${dateOnly(one.since, now)}`,
      since,
    };
  });
  // Accounts only alerts know: each its own figure, never added together here.
  const alone = (cash.alertAccounts ?? []).map((one, index): KinBankFigureView => {
    const amount = exact(one.alert.balance);
    return {
      id: `alert:${one.label}:${index}`,
      amount,
      basis: "bank",
      large: amount.length <= 16,
      source: `${one.label} · ${KIN_MONEY_HOME.alertWord}, ${alertWhen(one.alert.at, zone, now)}`,
      since: null,
    };
  });
  return [...fromCurrencies, ...alone];
}

const homeFirst = (home: string | null) => (a: KinBankFigureView, b: KinBankFigureView) =>
  a.id === home ? -1 : b.id === home ? 1 : 0;

/**
 * The bank's own figure per currency, with where and when it came from. An estimate only where
 * the host gives one (a week-old statement and no alert since), and "Not read yet" with no figure.
 */
export function kinBankHero(cash: KinCash, now: Date, home: string | null = null): KinBankHeroView {
  const balances = named(cash, "cash.balance");
  const figures =
    cash.figures === undefined
      ? olderFigures(cash, now)
      : balances.map((one) => namedFigure(cash, one, now));
  if (figures.length === 0) return { state: "notRead" };
  return { state: "read", figures: [...figures].sort(homeFirst(home)) };
}

export interface KinBankRowView {
  readonly id: string;
  readonly label: string;
  readonly line: string | null;
  /** Orange: something to look at. */
  readonly look: boolean;
  readonly amount: string | null;
  /** The entry it opens, when it is one. */
  readonly key: KinRecordKey | null;
}

export interface KinBankDetailView {
  readonly hero: KinBankHeroView;
  /** One per account, the bank's figures for it, each a row. */
  readonly accounts: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly rows: ReadonlyArray<KinBankRowView>;
  }>;
  /** What Kin recorded since the bank's figure, per currency: in, out, and the entries. */
  readonly recorded: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly rows: ReadonlyArray<KinBankRowView>;
  }>;
  readonly notCounted: ReadonlyArray<KinBankRowView>;
  readonly note: string;
}

/** "In the bank": what replaces the Why paragraph, each sentence a row with its own figure. */
export function kinBankDetail(
  cash: KinCash,
  now: Date,
  home: string | null = null,
): KinBankDetailView {
  const zone = cash.timeZone;
  const words = KIN_MONEY_HOME.detail;
  const hero = kinBankHero(cash, now, home);
  const row = (
    id: string,
    rest: Omit<KinBankRowView, "id" | "key" | "look"> & Partial<KinBankRowView>,
  ) => ({ id, key: null, look: false, ...rest }) satisfies KinBankRowView;
  const accounts = [
    ...cash.accounts.map((one, index) => ({
      id: `${one.label}:${index}`,
      title: one.kind === "card" ? `${one.label} · ${words.ownedOnCard}` : one.label,
      rows: [
        ...(one.alert === undefined
          ? []
          : [
              row("alert", {
                label: words.alert,
                line: capital(alertWhen(one.alert.at, zone, now)),
                amount: exact(one.alert.balance),
              }),
            ]),
        row("statement", {
          label: words.statement,
          line: [
            words.closed(dateOnly(one.on, now)),
            one.stale && one.alert === undefined ? words.daysOld(one.ageDays) : null,
          ]
            .filter((part) => part !== null)
            .join(" · "),
          look: one.stale && one.alert === undefined,
          amount: exact(one.balance),
        }),
        ...(one.cannotTellApart
          ? [row("apart", { label: words.apart, line: words.apartLine, look: true, amount: null })]
          : []),
      ],
    })),
    ...(cash.alertAccounts ?? []).map((one, index) => ({
      id: `alert:${one.label}:${index}`,
      title: one.label,
      rows: [
        row("alert", {
          label: words.alert,
          line: capital(alertWhen(one.alert.at, zone, now)),
          amount: exact(one.alert.balance),
        }),
        row("statement", { label: words.noStatement, line: words.noStatementLine, amount: null }),
      ],
    })),
  ];
  const recorded = named(cash, "cash.moved_since").map((figure) => {
    const moneyIn = partValue(figure, words.moneyIn);
    const moneyOut = partValue(figure, words.moneyOut);
    return {
      id: currencyOf(figure),
      title: figure.label,
      rows: [
        ...(moneyIn === undefined || moneyIn.minor === 0
          ? []
          : [row("in", { label: words.moneyIn, line: null, amount: signedLine(moneyIn) })]),
        ...(moneyOut === undefined || moneyOut.minor === 0
          ? []
          : [
              row("out", {
                label: moneyOut.minor > 0 ? words.refunded : words.moneyOut,
                line: null,
                amount: signedLine(moneyOut),
              }),
            ]),
        ...kinEntryRows(figure.behind, now, zone),
      ],
    };
  });
  const notCounted = [
    ...cash.accounts.flatMap((one, index) =>
      one.newerRead === null
        ? []
        : [
            row(`newer:${index}`, {
              label: `${one.label} · ${words.statementTo(dateOnly(one.newerRead.on, now))}`,
              line: words.standing[one.newerRead.standing],
              look: one.newerRead.standing === "not yet confirmed",
              amount: exact(one.newerRead.balance),
            }),
          ],
    ),
    ...cash.notOfRecord.map((one, index) =>
      row(`read:${index}`, {
        label: `${one.label} · ${words.statementTo(dateOnly(one.on, now))}`,
        line: words.standing[one.standing],
        look: one.standing === "not yet confirmed",
        amount: exact(one.balance),
      }),
    ),
  ];
  const estimated = hero.state === "read" && hero.figures.some((one) => one.basis === "estimate");
  return {
    hero,
    accounts,
    recorded,
    notCounted,
    note: estimated ? words.estimateNote : words.note,
  };
}

/**
 * The entries behind a figure, each in a person's words with its day and amount and the key quiet
 * beside the day. An older host gives keys only: those rows are the key alone, as before.
 */
function kinEntryRows(
  behind: KinFigureBehind | undefined,
  now: Date,
  zone: string | null,
  partner = false,
): ReadonlyArray<KinBankRowView> {
  if (behind?._tag !== "entries") return [];
  const words = KIN_MONEY_HOME.detail;
  const more =
    behind.more === 0
      ? []
      : [
          {
            id: "more",
            label: words.entriesMore(behind.more),
            line: null,
            look: false,
            amount: null,
            key: null,
          },
        ];
  if (behind.rows === undefined)
    return [
      ...behind.keys.map((key) => ({
        id: `key:${key}`,
        label: key,
        line: null,
        look: false,
        amount: null,
        key,
      })),
      ...more,
    ];
  return [
    ...behind.rows.map((one, index) => ({
      id: `row:${one.key}:${index}`,
      label: one.title.trim() === "" ? one.key : one.title,
      line: [
        partner ? (one.money.minor < 0 ? words.refund : words.paid) : null,
        capital(dayLabel(one.day, now, zone)),
        one.key,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      look: false,
      // A partner's side is in its line; the bank's in and out is in its sign.
      amount: partner ? exact(positive(one.money)) : signedLine(one.money),
      key: one.key,
    })),
    ...more,
  ];
}

/**
 * The rates row: which rates Kin uses for "about" figures and when it last fetched them. A rate
 * someone set wins for its currency, so it is named; nothing here asks anyone to set one.
 */
export function kinRatesLine(
  profile: Pick<KinCompanyProfile, "rates" | "autoRates" | "rateFetch">,
  now: Date,
  zone: string | null,
): string {
  const words = KIN_MONEY_HOME.rates;
  const own =
    profile.rates.length === 0 ? null : words.own(profile.rates.map((one) => one.currency));
  if (!profile.autoRates) return own === null ? words.off : `${capital(own)}; ${words.offShort}`;
  const fetch = profile.rateFetch ?? null;
  const at = fetch?.lastSuccessAt ?? null;
  const first =
    at === null
      ? fetch?.failingSince == null
        ? words.never
        : words.failing
      : words.updated(dayLabel(dayOf(at, zone ?? "UTC"), now, zone));
  return [first, at !== null && fetch?.failingSince != null ? words.retrying : null, own]
    .filter((part) => part !== null)
    .join(" · ");
}

/**
 * What "Your own rates" says with none set: that Kin is using the reference rates, or, only when
 * there are truly none, that no foreign amount gets an estimate.
 */
export function kinNoOwnRatesLine(profile: Pick<KinCompanyProfile, "referenceRates">): string {
  return (profile.referenceRates ?? []).length > 0 ? KIN_CURRENCY.noOwnRates : KIN_CURRENCY.noRates;
}

// Recent

export interface KinRecentView {
  /** "Recent" for the bank's own lines; "Recorded in Kin" when there are none. */
  readonly title: string;
  readonly rows: ReadonlyArray<{
    readonly key: KinRecordKey;
    readonly title: string;
    /** "Paid INV-0405 · Today", "Unexplained · Yesterday". */
    readonly line: string;
    readonly look: boolean;
    readonly amount: string;
  }>;
  /** The bank's whole list, when the host names it. */
  readonly all: KinListOpen | null;
}

/** The newest five lines, newest first, as the host sends them; null when there are none. */
export function kinRecentView(cash: KinCash, now: Date): KinRecentView | null {
  const rows = (cash.recent ?? []).slice(0, 5);
  if (rows.length === 0) return null;
  const bank = rows.some((one) => one.state !== "recorded");
  const list = named(cash, "cash.balance")
    .map((one) => (one.behind?._tag === "list" ? one.behind.list : null))
    .find((one) => one !== null);
  return {
    title: bank ? KIN_MONEY_HOME.recent : KIN_MONEY_HOME.recorded,
    rows: rows.map((one) => {
      const day = capital(dayLabel(one.day, now, cash.timeZone));
      const unexplained = one.state === "unexplained";
      return {
        key: one.key,
        title: one.title,
        line: `${unexplained ? KIN_MONEY_HOME.unexplained : one.line} · ${day}`,
        look: unexplained,
        // A bank row whose way the list doesn't say reads as its list does: unsigned.
        amount:
          one.direction === "unknown"
            ? kinMoneyText(positive(one.money), true)
            : signedLine(one.money),
      };
    }),
    all:
      bank && list !== undefined
        ? { list, filter: { ...KIN_LIST_DEFAULT_FILTER, show: "all" } }
        : null,
  };
}

// Partners

export interface KinPartnerRowView {
  readonly id: string;
  /** The drill-down route, as the figure ID followed by its display label on a new line. */
  readonly figure: string;
  /** "Meera Iyer is owed", "Dev Malhotra holds". */
  readonly title: string;
  readonly line: string | null;
  /** One per currency, never added across them. */
  readonly amounts: ReadonlyArray<string>;
}

/** "holds ₹6,000: a refund paid to them" says what the row's title already does. */
const HOLDS_PREFIX = /^holds [^:]+:\s*/;

function partnerFigureId(figure: KinNamedFigure): string | undefined {
  if (figure.name !== "partners.owed" && figure.name !== "partners.holds") return undefined;
  if (figure.partnerPersonId !== undefined)
    return JSON.stringify([figure.name, "person", figure.partnerPersonId]);
  const recordKey = figure.behind?._tag === "entries" ? figure.behind.keys[0] : undefined;
  return recordKey === undefined ? undefined : JSON.stringify([figure.name, "record", recordKey]);
}

function partnerRow(figure: KinNamedFigure, id: string): KinPartnerRowView {
  const owed = figure.name === "partners.owed";
  return {
    id,
    figure: `${id}\n${figure.label}`,
    title: owed ? KIN_MONEY_HOME.isOwed(figure.label) : KIN_MONEY_HOME.holds(figure.label),
    line:
      figure.line === undefined
        ? null
        : owed
          ? figure.line
          : capital(figure.line.replace(HOLDS_PREFIX, "")),
    amounts: figure.values.map((one) => kinMoneyText(positive(one))),
  };
}

/** Who the company owes back and who holds its money, from the host's partner figures. */
export function kinPartnerRows(cash: KinCash): ReadonlyArray<KinPartnerRowView> {
  return (cash.figures ?? []).flatMap((figure) => {
    const id = partnerFigureId(figure);
    return id === undefined ? [] : [partnerRow(figure, id)];
  });
}

export interface KinFigureEntriesView {
  readonly title: string;
  /** The figure's own total per currency, as its home row shows it. */
  readonly amounts: ReadonlyArray<string>;
  readonly line: string | null;
  readonly rows: ReadonlyArray<KinBankRowView>;
}

/** A partner's page: the total at the top, then each entry behind it. Null when it is gone. */
export function kinFigureEntries(
  cash: KinCash,
  figure: string,
  now: Date,
): KinFigureEntriesView | null {
  const id = figure.split("\n", 1)[0] ?? "";
  const named = (cash.figures ?? []).find((one) => partnerFigureId(one) === id);
  if (named === undefined) return null;
  const found = partnerRow(named, id);
  return {
    title: found.title,
    amounts: found.amounts,
    line: found.line,
    rows: kinEntryRows(named.behind, now, cash.timeZone, true),
  };
}

// Owed

export interface KinOwedRowView {
  readonly id: "clients" | "you";
  readonly title: string;
  /** One per currency. */
  readonly amounts: ReadonlyArray<string>;
  /** "5 invoices", "3 bills · 1 due this week". */
  readonly line: string;
  /** The red part: "₹60,000 overdue", "2 late". */
  readonly late: string | null;
  /** The host's "about" total across currencies. */
  readonly about: string | null;
  readonly open: KinListOpen | null;
}

/** The red part after a row's line, in spaces that never break so "₹1,07,200 overdue" wraps whole. */
export const kinMoneyLatePart = (line: string | null, late: string) =>
  `${line === null ? "" : " · "}${late.replaceAll(" ", "\u00A0")}`;

/** Clients owe you (overdue inside it), then You owe; empty when nothing is owed either way. */
export function kinOwedRows(
  summary: KinMoneySummary,
  lists: ReadonlyArray<KinListDefinition>,
  invoicesOn: boolean,
): ReadonlyArray<KinOwedRowView> {
  const view = kinMoneyView(summary, lists);
  const { owed, toPay } = summary;
  const clients: ReadonlyArray<KinOwedRowView> =
    !invoicesOn || owed.invoices === 0
      ? []
      : [
          {
            id: "clients",
            title: KIN_MONEY_HOME.clientsOwe,
            amounts: kinTotalsLines(owed.total),
            line: kinCount(owed.invoices, "invoice"),
            late:
              owed.overdueInvoices === 0 || owed.overdue.length === 0
                ? null
                : KIN_MONEY_HOME.overdue(kinTotalsText(owed.overdue)),
            about:
              summary.about?.owed === undefined
                ? null
                : `about ${kinMoneyText(summary.about.owed.total)} in all`,
            open: view.owed.open,
          },
        ];
  const you: ReadonlyArray<KinOwedRowView> =
    toPay === undefined || toPay.bills === 0
      ? []
      : [
          {
            id: "you",
            title: KIN_MONEY_HOME.youOwe,
            amounts: kinTotalsLines(toPay.total),
            line: [
              kinCount(toPay.bills, "bill"),
              toPay.dueSoonBills === 0 ? null : KIN_MONEY_HOME.dueThisWeek(toPay.dueSoonBills),
            ]
              .filter((part) => part !== null)
              .join(" · "),
            late: toPay.lateBills === 0 ? null : KIN_MONEY_HOME.late(toPay.lateBills),
            about: null,
            open: view.toPay?.open ?? null,
          },
        ];
  return [...clients, ...you];
}

// Folds

/** "November" and "₹2,50,000 in · ₹1,63,485 out". */
export function kinMonthFold(summary: KinMoneySummary) {
  const view = kinMoneyView(summary, []);
  return {
    title: view.monthLabel.split(" ")[0] ?? view.monthLabel,
    line: KIN_MONEY.monthSummary(view.received.lines, view.spent.lines),
  };
}

/** "₹1,80,000 in · ₹1,14,500 out", "Nothing due in · ₹38,900 out". */
export function kinNextDaysLine(outlook: KinOutlook): string {
  const received = kinTotalsText(outlook.expectedIn, "");
  const spent = kinTotalsText(outlook.expectedOut, "");
  if (received === "" && spent === "")
    return `${KIN_MONEY_HOME.nothingIn}, ${KIN_MONEY_HOME.nothingOut}`;
  return [
    received === "" ? KIN_MONEY_HOME.nothingIn : `${received} in`,
    spent === "" ? KIN_MONEY_HOME.nothingOut : `${spent} out`,
  ].join(" · ");
}

/** "2 suggested entries to keep · 1 thing to look at"; null when there is nothing. */
export function kinToLookLine(summary: KinMoneySummary, facts: number): string | null {
  const suggested = Math.max(
    (summary.suggestedLists ?? []).reduce((count, one) => count + one.count, 0),
    (summary.suggested ?? []).length,
  );
  const parts = [
    suggested === 0 ? null : KIN_MONEY_HOME.suggested(suggested),
    facts === 0 ? null : KIN_MONEY_HOME.facts(facts),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}
