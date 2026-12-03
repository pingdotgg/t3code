import { formatKinMoney, KIN_GST_STATES, kinCurrency, KinDocumentLine } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { Money, Value } from "./recipe.ts";

/**
 * A recipe's computed fields: every figure a document shows that Kin doesn't store, worked out
 * here in exact integers from the inputs, by a fixed set of functions a recipe names in order.
 * Templates only lay out what this returns, so no sum is ever the model's or a template's.
 */

export type Computed = Readonly<Record<string, unknown>>;
type Scope = Readonly<Record<string, unknown>>;
type Spec = Readonly<Record<string, unknown>>;

// Thrown inside the pure evaluator and caught once by `computeData`, never into Effect code.
// @effect-diagnostics-next-line extendsNativeError:off
class ComputeError extends Error {}
const fail = (message: string): never => {
  throw new ComputeError(message);
};

/**
 * What one computation may do and make, sized for a year of rows (50,000 by 40 columns) worked
 * over a few times: past either, the fields would hold the server up before Typst even starts.
 */
const COMPUTE_BUDGET = {
  operations: 25_000_000,
  values: 12_000_000,
  bytes: 256 * 1024 * 1024,
};
const tooLarge = () =>
  fail(
    "this recipe's computed fields grow too large for Avalon Flow to work out: keep each field to the rows and columns it needs",
  );
// The evaluator is synchronous, so one set of counters per `computeData` call can't interleave.
let operations = 0;
let made = { values: 0, bytes: 0 };
let measured = new WeakMap<object, Size>();
const spend = (count: number) => {
  operations += count;
  if (operations > COMPUTE_BUDGET.operations) tooLarge();
};

/** The functions a computed field may name; each spec is one of these as its only key. */
export const FUNCTIONS = [
  "times",
  "percent",
  "sum",
  "minus",
  "first",
  "each",
  "words",
  "date",
  "gst",
  "markdown",
] as const;
const ROUNDINGS = ["half-up", "half-even", "down", "up"] as const;
type Rounding = (typeof ROUNDINGS)[number];

const isMoney = (value: unknown): value is Money =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "minor") === "number" &&
  typeof Reflect.get(value, "currency") === "string";
const money = (minor: bigint, currency: string): Money => {
  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < -BigInt(Number.MAX_SAFE_INTEGER))
    fail("an amount is too large to show exactly");
  return { minor: Number(minor), currency };
};

/** A decimal as an exact fraction: "1.5" is 15/10. */
const fraction = (value: unknown): { readonly num: bigint; readonly den: bigint } => {
  const text = typeof value === "number" ? String(value) : value;
  const match =
    typeof text === "string" ? /^\s*(-?)(\d{1,15})(?:\.(\d{1,9}))?\s*$/.exec(text) : null;
  if (match === null) return fail(`${String(text).slice(0, 40)} isn't a number`);
  const digits = match[3] ?? "";
  return {
    num: BigInt(`${match[1]}${match[2]}${digits}`),
    den: 10n ** BigInt(digits.length),
  };
};
const decimalText = (num: bigint, den: bigint): string => {
  // Shortest exact decimal of num/den, up to 9 places: 9/1 is "9", 25/10 "2.5".
  let scale = 1n;
  let digits = 0;
  while ((num * scale) % den !== 0n && digits < 9) {
    scale *= 10n;
    digits += 1;
  }
  const whole = (num * scale) / den;
  const negative = whole < 0n;
  const text = (negative ? -whole : whole).toString().padStart(digits + 1, "0");
  const out = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  return negative ? `-${out}` : out;
};

/** num/den to a whole number by the rule; the default rounds halves away from zero. */
const divide = (num: bigint, den: bigint, rounding: Rounding = "half-up"): bigint => {
  if (den === 0n) return fail("a division by zero");
  const negative = num < 0n !== den < 0n;
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = a / b;
  const r = a % b;
  const up =
    r === 0n
      ? false
      : rounding === "up"
        ? true
        : rounding === "down"
          ? false
          : rounding === "half-even"
            ? 2n * r > b || (2n * r === b && q % 2n === 1n)
            : 2n * r >= b;
  const magnitude = up ? q + 1n : q;
  return negative ? -magnitude : magnitude;
};

/** "₹1,18,000.00" from paise; every minor digit the currency has. */
const formatMoney = (value: Money) =>
  formatKinMoney(value.minor, value.currency, { cents: "always" });

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const belowHundred = (n: number) =>
  n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]!}${n % 10 > 0 ? ` ${ONES[n % 10]!}` : ""}`;
const belowThousand = (n: number) =>
  [
    n >= 100 ? `${ONES[Math.floor(n / 100)]!} Hundred` : "",
    n % 100 > 0 ? belowHundred(n % 100) : "",
  ]
    .filter(Boolean)
    .join(" ");
/** A whole number in words: lakh and crore when Indian, million and billion otherwise. */
const inWords = (value: bigint, indian: boolean): string => {
  let n = value;
  if (n === 0n) return "Zero";
  const parts: Array<string> = [];
  if (indian) {
    const crore = n / 10_000_000n;
    n %= 10_000_000n;
    if (crore > 0n) parts.push(`${inWords(crore, true)} Crore`);
    const lakh = Number(n / 100_000n);
    n %= 100_000n;
    if (lakh > 0) parts.push(`${belowHundred(lakh)} Lakh`);
    const thousand = Number(n / 1000n);
    n %= 1000n;
    if (thousand > 0) parts.push(`${belowHundred(thousand)} Thousand`);
  } else
    for (const [size, name] of [
      [1_000_000_000n, "Billion"],
      [1_000_000n, "Million"],
      [1000n, "Thousand"],
    ] as const) {
      const count = n / size;
      n %= size;
      if (count > 0n) parts.push(`${inWords(count, false)} ${name}`);
    }
  if (n > 0n) parts.push(belowThousand(Number(n)));
  return parts.join(" ");
};
/** "Rupees One Thousand and Ninety Nine Paise Only"; "Yen One Thousand Two Hundred Only". */
const amountInWords = (value: Money) => {
  const c = kinCurrency(value.currency);
  const indian = c.grouping === "indian";
  const minor = BigInt(value.minor);
  const abs = minor < 0n ? -minor : minor;
  const unit = 10n ** BigInt(c.decimals);
  const words = `${minor < 0n ? "Minus " : ""}${c.major} ${inWords(abs / unit, indian)}`;
  const cents = abs % unit;
  return `${cents > 0n ? `${words} and ${inWords(cents, indian)} ${c.minor || "Cents"}` : words} Only`;
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DATE_FORMATS = ["D MMM YYYY", "D MMMM YYYY", "DD/MM/YYYY", "MMMM YYYY"] as const;
const formatDate = (day: string, format: string) => {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(day);
  if (match === null) return fail(`${day.slice(0, 20)} isn't a day`);
  const [, y, m, d = "01"] = match;
  const month = MONTHS[Number(m) - 1] ?? fail(`${day} isn't a day`);
  switch (format) {
    case "D MMM YYYY":
      return `${Number(d)} ${month.slice(0, 3)} ${y}`;
    case "D MMMM YYYY":
      return `${Number(d)} ${month} ${y}`;
    case "DD/MM/YYYY":
      return `${d}/${m}/${y}`;
    case "MMMM YYYY":
      return `${month} ${y}`;
    default:
      return fail(`date formats are ${DATE_FORMATS.join(", ")}`);
  }
};

const STATES = KIN_GST_STATES;
// Union territories without a legislature charge UTGST in place of SGST.
const UT_WITHOUT_LEGISLATURE = new Set(["04", "26", "31", "35", "38"]);
const letters = (text: string) => text.toLowerCase().replace(/[^a-z]/g, "");
/** A state code from a GSTIN or a place; `null` when neither is given, `undefined` abroad. */
const stateOf = (gstin: unknown, place: unknown): string | null | undefined => {
  if (typeof gstin === "string" && gstin.length > 0) return gstin.slice(0, 2);
  if (typeof place !== "string" || place.trim() === "") return null;
  const code = /^\s*(\d{2})\b/.exec(place)?.[1];
  if (code !== undefined && STATES[code] !== undefined) return code;
  const wanted = letters(place);
  for (const [key, name] of Object.entries(STATES)) if (letters(name) === wanted) return key;
  if (wanted === "orissa") return "21";
  if (wanted === "pondicherry") return "34";
  return undefined;
};
const stateName = (code: string) => `${STATES[code] ?? code} (${code})`;

/**
 * The GST on a supply, split by where the two parties are: CGST and SGST (or UTGST) within a
 * state, IGST between states, none on an export under a letter of undertaking or from a seller
 * with no GSTIN. From the taxable value when there is one, else out of the tax-inclusive total,
 * keeping a recorded tax exactly.
 */
const gst = (args: {
  readonly taxable: Money | null;
  readonly total: Money | null;
  readonly recordedTax: Money | null;
  readonly rate: string;
  readonly customerAccounts?: CustomerAccounts;
  readonly supplierGstin: unknown;
  readonly supplierPlace: unknown;
  readonly clientGstin: unknown;
  readonly clientPlace: unknown;
  readonly exportUnderLut: boolean;
  /** The line its documents print instead of tax: the company said it isn't registered for GST. */
  readonly notRegistered: string | undefined;
}) => {
  const registered =
    args.notRegistered === undefined &&
    typeof args.supplierGstin === "string" &&
    args.supplierGstin.length > 0;
  const supplier = stateOf(args.supplierGstin, args.supplierPlace);
  const client = stateOf(args.clientGstin, args.clientPlace);
  const exported = client === undefined;
  if (registered && client === null && args.customerAccounts === undefined)
    fail("the client has no place of supply and needs a GSTIN or a place of supply");
  if (registered && (supplier === null || supplier === undefined))
    fail("the company's state isn't known and it needs a GSTIN or place of supply");
  const rate = fraction(args.rate);
  const half = { num: rate.num, den: rate.den * 2n };
  const components: ReadonlyArray<{
    readonly name: string;
    readonly num: bigint;
    readonly den: bigint;
  }> =
    !registered || args.customerAccounts !== undefined
      ? []
      : exported
        ? args.exportUnderLut
          ? []
          : [{ name: "IGST", ...rate }]
        : supplier === client
          ? [
              { name: "CGST", ...half },
              { name: UT_WITHOUT_LEGISLATURE.has(client!) ? "UTGST" : "SGST", ...half },
            ]
          : [{ name: "IGST", ...rate }];
  // oxlint-disable-next-line t3code/kin-one-format -- GST is charged in rupees (finding 16 owns tax regimes).
  const currency = args.taxable?.currency ?? args.total?.currency ?? "INR";
  for (const one of [args.taxable, args.total, args.recordedTax])
    if (one !== null && one.currency !== currency) fail(`every amount must be in ${currency}`);
  let taxable: bigint;
  let amounts: ReadonlyArray<bigint>;
  if (args.notRegistered !== undefined) refuseRecordedTax(args.recordedTax, "GST");
  if (args.taxable !== null) {
    taxable = BigInt(args.taxable.minor);
    amounts = components.map((one) => divide(taxable * one.num, one.den * 100n));
    const grand = taxable + amounts.reduce((sum, one) => sum + one, 0n);
    if (args.total !== null && BigInt(args.total.minor) !== grand)
      fail(
        `the lines come to ${formatMoney(money(grand, currency))} with tax, but the entry is recorded at ${formatMoney(args.total)}: correct the lines or the entry's amount`,
      );
  } else {
    if (args.total === null) return fail("there is no amount and no lines");
    const whole = BigInt(args.total.minor);
    if (args.recordedTax !== null && components.length === 0 && args.recordedTax.minor !== 0)
      fail(
        `the entry records tax, but this invoice carries none (${registered ? "an export" : "no GSTIN"})`,
      );
    // Sum of the component rates as one fraction over a common denominator.
    const den = components.reduce((d, one) => (one.den > d ? one.den : d), 1n);
    const rates = components.reduce((sum, one) => sum + one.num * (den / one.den), 0n);
    taxable =
      args.recordedTax !== null && components.length > 0
        ? whole - BigInt(args.recordedTax.minor)
        : divide(whole * 100n * den, 100n * den + rates);
    const tax = whole - taxable;
    // Split so the parts add up to the tax exactly.
    amounts = components.map((_, index) =>
      components.length === 2 ? (index === 0 ? tax / 2n : tax - tax / 2n) : tax,
    );
  }
  const tax = amounts.reduce((sum, one) => sum + one, 0n);
  return {
    registered,
    exported,
    exportUnderLut: exported && args.exportUnderLut && args.customerAccounts === undefined,
    supplierState: supplier === null || supplier === undefined ? null : stateName(supplier),
    placeOfSupply:
      exported || client === null || args.notRegistered !== undefined ? null : stateName(client),
    country: exported ? args.clientPlace : null,
    taxable: money(taxable, currency),
    taxes: components.map((one, index) => ({
      name: one.name,
      rate: decimalText(one.num, one.den),
      amount: money(amounts[index]!, currency),
    })),
    tax: money(tax, currency),
    total: money(taxable + tax, currency),
    ...(args.notRegistered === undefined ? {} : { notCharged: args.notRegistered }),
  };
};

/** A company not registered for its tax charges none: tax recorded on the entry can't be printed. */
const refuseRecordedTax = (recorded: Money | null, name: string) => {
  if (recorded !== null && recorded.minor !== 0)
    fail(
      `the entry records tax, but the company isn't registered for ${name}, so its invoices charge none`,
    );
};

/**
 * Which tax a `gst` field charges, by the company's country: India's GST from the GSTINs and
 * states, else the company's one tax at its rate (none without one), so a recipe that names `gst`
 * is right in any country.
 */
type CustomerAccounts = {
  readonly line: string;
  readonly taxIdLabel: string;
  readonly taxNumber: string | null;
};
export type TaxRegime = (
  | { readonly _tag: "gst"; readonly notRegistered?: string }
  | {
      readonly _tag: "flat";
      readonly name: string;
      readonly rate: string | null;
      readonly pricesInclude: boolean;
      /** The line its documents print instead: the company said it isn't registered for it. */
      readonly notRegistered?: string;
    }
) & { readonly customerAccounts?: CustomerAccounts };
export const GST_REGIME: TaxRegime = { _tag: "gst" };
let regime: TaxRegime = GST_REGIME;

/**
 * One tax line at the company's rate, on the lines' value or, when their prices include it, out
 * of them; with no lines, out of the entry's total. No rate is no line.
 */
const flatTax = (
  tax: Extract<TaxRegime, { readonly _tag: "flat" }>,
  args: {
    readonly taxable: Money | null;
    readonly total: Money | null;
    readonly recordedTax: Money | null;
  },
) => {
  const currency =
    args.taxable?.currency ?? args.total?.currency ?? fail("there is no amount and no lines");
  for (const one of [args.taxable, args.total, args.recordedTax])
    if (one !== null && one.currency !== currency) fail(`every amount must be in ${currency}`);
  if (tax.notRegistered !== undefined) refuseRecordedTax(args.recordedTax, tax.name);
  const charged = tax.rate !== null && tax.notRegistered === undefined;
  const rate = !charged || tax.rate === null ? { num: 0n, den: 1n } : fraction(tax.rate);
  const outOf = (gross: bigint) =>
    args.recordedTax !== null && charged
      ? gross - BigInt(args.recordedTax.minor)
      : divide(gross * 100n * rate.den, 100n * rate.den + rate.num);
  let taxable: bigint;
  let amount: bigint;
  if (args.taxable !== null && !tax.pricesInclude) {
    taxable = BigInt(args.taxable.minor);
    amount = divide(taxable * rate.num, rate.den * 100n);
  } else {
    const gross = args.taxable ?? args.total ?? fail("there is no amount and no lines");
    if (args.recordedTax !== null && !charged && args.recordedTax.minor !== 0)
      fail(`the entry records tax, but the company has no ${tax.name} rate set`);
    taxable = outOf(BigInt(gross.minor));
    amount = BigInt(gross.minor) - taxable;
  }
  if (args.total !== null && args.taxable !== null && BigInt(args.total.minor) !== taxable + amount)
    fail(
      `the lines come to ${formatMoney(money(taxable + amount, currency))} with tax, but the entry is recorded at ${formatMoney(args.total)}: correct the lines or the entry's amount`,
    );
  return {
    registered: false,
    exported: false,
    exportUnderLut: false,
    supplierState: null,
    placeOfSupply: null,
    country: null,
    taxable: money(taxable, currency),
    taxes: charged
      ? [{ name: tax.name, rate: decimalText(rate.num, rate.den), amount: money(amount, currency) }]
      : [],
    tax: money(amount, currency),
    total: money(taxable + amount, currency),
    ...(tax.notRegistered === undefined ? {} : { notCharged: tax.notRegistered }),
  };
};

const isLineTaxRate = Schema.is(KinDocumentLine.fields.taxRate);

const taxGroups = (lines: unknown, rate: string | null) => {
  if (lines === null || lines === undefined) return null;
  if (!Array.isArray(lines)) return fail("gst lines isn't a table");
  const rows: readonly unknown[] = lines;
  const cell = (row: unknown, column: string): unknown =>
    typeof row === "object" && row !== null ? Reflect.get(row, column) : undefined;
  if (!rows.some((row) => cell(row, "taxRate") != null)) return null;

  const groups = new Map<string, Money>();
  let explicitTax = false;
  for (const row of rows) {
    const explicit = cell(row, "taxRate");
    const one = explicit == null ? (rate ?? "0") : String(explicit);
    if (explicit != null && !isLineTaxRate(one)) fail("a line's tax rate must be from 0 to 100");
    const { num, den } = fraction(one);
    explicitTax ||= explicit != null && num > 0n;
    const key = decimalText(num, den);
    const amount = asMoney(cell(row, "amount"), "gst line amount");
    if (amount === null) return fail("a gst line needs an amount");
    const prior = groups.get(key);
    if (prior !== undefined && prior.currency !== amount.currency)
      fail(`every amount must be in ${prior.currency}`);
    groups.set(key, money(BigInt(prior?.minor ?? 0) + BigInt(amount.minor), amount.currency));
  }
  return { groups, explicitTax };
};

type TaxAmounts = Parameters<typeof flatTax>[1];
type TaxResult = ReturnType<typeof gst>;

const groupedTax = (
  groups: ReadonlyMap<string, Money>,
  args: TaxAmounts,
  usualRate: string,
  pricesInclude: boolean,
  compute: (taxable: Money, rate: string) => TaxResult,
) => {
  const parts = [...groups].map(([rate, amount]) => ({ rate, result: compute(amount, rate) }));
  const first = parts[0]!.result;
  const { currency } = first.total;
  for (const amount of [args.total, args.taxable, args.recordedTax, ...groups.values()])
    if (amount !== null && amount.currency !== currency)
      fail(`every amount must be in ${currency}`);
  const sum = (key: "tax" | "taxable" | "total") =>
    money(
      parts.reduce((total, { result }) => total + BigInt(result[key].minor), 0n),
      currency,
    );
  const total = sum("total");
  if (args.total !== null && args.total.minor !== total.minor)
    fail(
      `the lines come to ${formatMoney(total)} with tax, but the entry is recorded at ${formatMoney(args.total)}: correct the lines or the entry's amount`,
    );
  const tax = sum("tax");
  if (pricesInclude && args.recordedTax !== null && args.recordedTax.minor !== tax.minor)
    fail(
      `the lines come to ${formatMoney(tax)} in tax, but the entry records ${formatMoney(args.recordedTax)} in tax: correct the lines or the entry's tax`,
    );
  return {
    ...first,
    taxable: sum("taxable"),
    tax,
    total,
    usualRate,
    taxes: parts.flatMap(({ rate, result }) => (rate === "0" ? [] : result.taxes)),
  };
};

const refuseLineTax = (explicitTax: boolean | undefined, name: string) => {
  if (explicitTax === true)
    fail(
      `a line specifies tax, but the company isn't registered for ${name}, so its invoices charge none`,
    );
};

export type Block =
  | { readonly kind: "heading"; readonly level: number; readonly spans: ReadonlyArray<Span> }
  | { readonly kind: "paragraph" | "quote"; readonly spans: ReadonlyArray<Span> }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly items: ReadonlyArray<ReadonlyArray<Span>>;
    }
  | {
      readonly kind: "table";
      readonly header: ReadonlyArray<string>;
      readonly numeric: ReadonlyArray<boolean>;
      readonly rows: ReadonlyArray<ReadonlyArray<ReadonlyArray<Span>>>;
    }
  | { readonly kind: "chart"; readonly name: string };
export type Span = {
  readonly text: string;
  readonly style: "plain" | "strong" | "emph" | "code" | "link";
  readonly url?: string;
};

// Each class stops at the next delimiter, so no match attempt scans past it: linear in the text.
const INLINE =
  /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\s][^*]*\*|_[^_\s][^_]*_|`[^`]+`|\[[^[\]]+\]\([^()\s]+\))/g;
const spansOf = (text: string): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) spans.push({ text: text.slice(last, match.index), style: "plain" });
    const token = match[0];
    const link = /^\[([^[\]]+)\]\(([^()\s]+)\)$/.exec(token);
    if (token.startsWith("**") || token.startsWith("__"))
      spans.push({ text: token.slice(2, -2), style: "strong" });
    else if (token.startsWith("`")) spans.push({ text: token.slice(1, -1), style: "code" });
    else if (link !== null)
      spans.push(
        /^https?:\/\//.test(link[2]!)
          ? { text: link[1]!, style: "link", url: link[2]! }
          : { text: link[1]!, style: "plain" },
      );
    else spans.push({ text: token.slice(1, -1), style: "emph" });
    last = match.index + token.length;
  }
  if (last < text.length) spans.push({ text: text.slice(last), style: "plain" });
  return spans;
};
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
const ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

/** A Markdown subset as data: headings, paragraphs, lists, quotes, tables and chart lines. */
const markdownBlocks = (markdown: string): ReadonlyArray<Block> => {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const blocks: Array<Block> = [];
  let paragraph: Array<string> = [];
  const flush = () => {
    if (paragraph.length > 0)
      blocks.push({ kind: "paragraph", spans: spansOf(paragraph.join(" ")) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const chart = /^\s*\[chart:\s*([a-z0-9-]+)\s*\]\s*$/i.exec(line);
    const item = ITEM.exec(line);
    if (line.trim() === "") flush();
    else if (heading !== null) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]!.length, spans: spansOf(heading[2]!) });
    } else if (chart !== null) {
      flush();
      blocks.push({ kind: "chart", name: chart[1]!.toLowerCase() });
    } else if (line.startsWith("|") && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "")) {
      flush();
      const header = cells(line);
      const rows: Array<ReadonlyArray<string>> = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().startsWith("|")) rows.push(cells(lines[i++]!));
      i -= 1;
      blocks.push({
        kind: "table",
        header,
        numeric: header.map(
          (_, c) =>
            rows.length > 0 &&
            rows.every((row) => /^[-+]?[₹$€£]?[\d,]+(\.\d+)?%?$/.test(row[c] ?? "")),
        ),
        rows: rows.map((row) => header.map((_, c) => spansOf(row[c] ?? ""))),
      });
    } else if (item !== null) {
      flush();
      const items = [spansOf(item[2]!)];
      while (i + 1 < lines.length && ITEM.test(lines[i + 1]!))
        items.push(spansOf(ITEM.exec(lines[++i]!)![2]!));
      blocks.push({ kind: "list", ordered: /\d/.test(item[1]!), items });
    } else if (line.startsWith(">")) {
      flush();
      blocks.push({ kind: "quote", spans: spansOf(line.replace(/^>\s?/, "")) });
    } else paragraph.push(line.trim());
  }
  flush();
  return blocks;
};

const REF = /^[a-z][A-Za-z0-9_]*(?:\.[a-z][A-Za-z0-9_]*)?$/;

/** `name` or `table.column` (that column of every row); anything else is a literal. */
const resolve = (scope: Scope, arg: unknown): unknown => {
  if (typeof arg !== "string" || !REF.test(arg)) return arg;
  const [head, tail] = arg.split(".") as [string, string | undefined];
  if (!Object.hasOwn(scope, head)) return fail(`${arg} isn't an input or an earlier field`);
  const value = scope[head];
  if (tail === undefined) return value;
  if (Array.isArray(value)) spend(value.length);
  if (Array.isArray(value))
    return value.map((row: unknown) =>
      typeof row === "object" && row !== null ? Reflect.get(row, tail) : null,
    );
  return typeof value === "object" && value !== null ? (Reflect.get(value, tail) ?? null) : null;
};
const asMoney = (value: unknown, what: string): Money | null =>
  value === null || value === undefined
    ? null
    : isMoney(value)
      ? value
      : fail(`${what} isn't an amount`);
const argsOf = (spec: unknown, count: number, name: string): ReadonlyArray<unknown> =>
  Array.isArray(spec) && spec.length === count
    ? spec
    : fail(`${name} takes ${count} arguments in a list`);

const sumOf = (values: ReadonlyArray<unknown>, what: string): Money | null => {
  const amounts = values.flatMap((value) => (Array.isArray(value) ? value : [value]));
  spend(amounts.length);
  let total: bigint | null = null;
  let currency: string | null = null;
  for (const value of amounts) {
    const one = asMoney(value, what);
    if (one === null) continue;
    if (currency !== null && one.currency !== currency)
      fail(`${what} adds ${currency} and ${one.currency}`);
    currency = one.currency;
    total = (total ?? 0n) + BigInt(one.minor);
  }
  return total === null || currency === null ? null : money(total, currency);
};

/** One field's value from its spec, `{ <function>: <arguments> }`. */
const evaluate = (scope: Scope, name: string, spec: Spec): unknown => {
  const [fn, raw, ...extra] = Object.keys(spec);
  if (fn === undefined) return fail(`${name} names no function`);
  const options = new Set(fn === "percent" ? ["round"] : []);
  if ([raw, ...extra].some((key) => key !== undefined && !options.has(key)))
    return fail(`${name}: ${fn} takes no option ${[raw, ...extra].join(", ")}`);
  const arg = spec[fn];
  switch (fn) {
    case "times": {
      const [amount, factor] = argsOf(arg, 2, "times").map((one) => resolve(scope, one));
      const value = asMoney(amount, `${name}'s amount`);
      if (value === null || factor === null || factor === undefined) return null;
      const f = fraction(factor);
      return money(divide(BigInt(value.minor) * f.num, f.den), value.currency);
    }
    case "percent": {
      const [amount, rate] = argsOf(arg, 2, "percent").map((one) => resolve(scope, one));
      const rounding = spec.round ?? "half-up";
      if (!ROUNDINGS.includes(rounding as Rounding))
        return fail(`${name}: round is one of ${ROUNDINGS.join(", ")}`);
      const value = asMoney(amount, `${name}'s amount`);
      if (value === null || rate === null || rate === undefined) return null;
      const f = fraction(rate);
      return money(
        divide(BigInt(value.minor) * f.num, f.den * 100n, rounding as Rounding),
        value.currency,
      );
    }
    case "sum":
      return sumOf(
        (Array.isArray(arg) ? arg : [arg]).map((one) => resolve(scope, one)),
        name,
      );
    case "minus": {
      const [a, b] = argsOf(arg, 2, "minus").map((one) =>
        asMoney(resolve(scope, one), `${name}'s amounts`),
      );
      if (a === null || a === undefined) return null;
      if (b === null || b === undefined) return a;
      if (a.currency !== b.currency) fail(`${name} takes ${b.currency} from ${a.currency}`);
      return money(BigInt(a.minor) - BigInt(b.minor), a.currency);
    }
    case "first":
      return (
        (Array.isArray(arg) ? arg : [arg])
          .map((one) => resolve(scope, one))
          .find((value) => value !== null && value !== undefined && value !== "") ?? null
      );
    case "each": {
      if (typeof arg !== "object" || arg === null || Array.isArray(arg))
        return fail(`${name}: each takes { rows: <table>, set: { <column>: <field> } }`);
      const rows = resolve(scope, Reflect.get(arg, "rows"));
      const set: unknown = Reflect.get(arg, "set");
      if (rows === null || rows === undefined) return null;
      if (!Array.isArray(rows)) return fail(`${name}: rows isn't a table`);
      if (typeof set !== "object" || set === null) return fail(`${name}: each needs set`);
      // A row holds single values only, so no field can nest tables in tables and multiply them.
      const width = Object.keys(scope).length;
      return rows.map((row: unknown, index) => {
        const own = typeof row === "object" && row !== null ? { ...row } : {};
        spend(width + Object.keys(own).length + 1);
        if (!Object.values(own).every(isSingle))
          fail(`${name}: each runs over a table whose cells are single values`);
        const out: Record<string, unknown> = { ...own, n: index + 1 };
        const local: Record<string, unknown> = { ...scope, ...out };
        for (const [column, inner] of Object.entries(set)) {
          const value = field(local, `${name}.${column}`, inner);
          if (!isSingle(value))
            fail(
              `${name}.${column}: each sets one value per row, such as text, a number or an amount`,
            );
          out[column] = value ?? null;
          local[column] = out[column];
        }
        return out;
      });
    }
    case "words": {
      const value = asMoney(resolve(scope, arg), `${name}'s amount`);
      return value === null ? null : charged(amountInWords(value));
    }
    case "date": {
      const [day, format] = argsOf(arg, 2, "date");
      const value = resolve(scope, day);
      if (value === null || value === undefined || value === "") return null;
      if (typeof value !== "string" || typeof format !== "string")
        return fail(`${name}: date takes a day and a format`);
      spend(value.length);
      return charged(formatDate(value, format));
    }
    case "gst": {
      if (typeof arg !== "object" || arg === null || Array.isArray(arg))
        return fail(`${name}: gst takes named arguments`);
      const get = (key: string) => resolve(scope, Reflect.get(arg, key) ?? null);
      const args = {
        taxable: asMoney(get("taxable"), "taxable"),
        total: asMoney(get("total"), "total"),
        recordedTax: asMoney(get("recordedTax"), "recordedTax"),
      };
      const tax = regime;
      const rate = tax._tag === "flat" ? tax.rate : get("rate");
      if (tax._tag === "gst" && rate == null) return fail(`${name}: gst needs a rate`);
      const usual = rate == null ? null : String(rate);
      const grouped = taxGroups(get("lines"), usual);
      const supplierGstin = tax._tag === "gst" ? get("supplierGstin") : null;
      if (tax.notRegistered !== undefined) {
        const label = tax._tag === "flat" ? tax.name : "GST";
        refuseRecordedTax(args.recordedTax, label);
        refuseLineTax(grouped?.explicitTax, label);
      }
      const customerAccounts = tax.notRegistered === undefined ? tax.customerAccounts : undefined;
      if (
        customerAccounts !== undefined &&
        args.recordedTax !== null &&
        args.recordedTax.minor !== 0
      )
        return fail(
          "the entry records tax, but its client accounts for the tax, so its invoices charge none",
        );

      const indian = {
        ...args,
        rate: usual ?? "0",
        supplierGstin,
        supplierPlace: tax._tag === "gst" ? get("supplierPlace") : null,
        clientGstin: tax._tag === "gst" ? get("clientGstin") : null,
        clientPlace: tax._tag === "gst" ? get("clientPlace") : null,
        exportUnderLut: tax._tag === "gst" && get("exportUnderLut") !== false,
        notRegistered: tax.notRegistered,
      };
      if (customerAccounts !== undefined) {
        const result =
          tax._tag === "flat"
            ? flatTax({ ...tax, rate: null }, args)
            : gst({ ...indian, customerAccounts });
        return { ...result, customerAccounts };
      }
      if (grouped === null || tax.notRegistered !== undefined)
        return tax._tag === "flat" ? flatTax(tax, args) : gst(indian);
      if (tax._tag === "gst" && (typeof supplierGstin !== "string" || supplierGstin === ""))
        refuseLineTax(grouped.explicitTax, "GST");
      return groupedTax(
        grouped.groups,
        args,
        usual ?? "0",
        tax._tag === "flat" && tax.pricesInclude,
        (taxable, groupRate) => {
          const group = { taxable, total: null, recordedTax: null };
          return tax._tag === "flat"
            ? flatTax({ ...tax, rate: groupRate }, group)
            : gst({ ...indian, ...group, rate: groupRate });
        },
      );
    }
    case "markdown": {
      const text = resolve(scope, arg);
      if (typeof text !== "string") return null;
      spend(text.length);
      const blocks = markdownBlocks(text);
      spend(sizeOf(blocks).bytes);
      return blocks;
    }
    default:
      return fail(`${name}: ${fn} isn't one of ${FUNCTIONS.join(", ")}`);
  }
};
const isSingle = (value: unknown) =>
  value === null ||
  value === undefined ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean" ||
  isMoney(value);
const field = (scope: Scope, name: string, spec: unknown): unknown => {
  spend(1);
  return typeof spec === "object" && spec !== null && !Array.isArray(spec)
    ? evaluate(scope, name, spec as Spec)
    : resolve(scope, spec);
};

type Size = { readonly values: number; readonly bytes: number };
// What JSON.stringify writes for a string: quotes, two-character escapes, and \u00XX for the rest
// of the controls and for lone surrogates.
const NEEDS_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/;
const jsonLength = (text: string) => {
  if (!NEEDS_ESCAPE.test(text)) return text.length + 2;
  let length = text.length + 2;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || (code >= 8 && code <= 13 && code !== 11)) length += 1;
    else if (code < 0x20) length += 5;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else length += 5;
    } else if (code >= 0xdc00 && code <= 0xdfff) length += 5;
  }
  return length;
};
// A money value gains its `text` before the template reads it.
const MONEY_TEXT = 40;
/**
 * How much `value` is once written out whole, as JSON writes it, each shared table counted every
 * place it appears; measured once per object per computation, so naming a table again is cheap here.
 */
const sizeOf = (value: unknown): Size => {
  if (typeof value === "string") return { values: 1, bytes: jsonLength(value) };
  if (typeof value === "number") return { values: 1, bytes: String(value).length };
  if (typeof value !== "object" || value === null) return { values: 1, bytes: 5 };
  const known = measured.get(value);
  if (known !== undefined) return known;
  spend(1);
  let values = 1;
  let bytes = isMoney(value) ? 2 + MONEY_TEXT : 2;
  for (const [key, inner] of Object.entries(value)) {
    const size = sizeOf(inner);
    values += size.values;
    bytes += size.bytes + (Array.isArray(value) ? 1 : jsonLength(key) + 1);
    if (made.values + values > COMPUTE_BUDGET.values || made.bytes + bytes > COMPUTE_BUDGET.bytes)
      tooLarge();
  }
  const size = { values, bytes };
  measured.set(value, size);
  return size;
};
/** Adds one more value of what the template reads to the running total, stopping past the budget. */
const keep = (key: string, value: unknown) => {
  const size = sizeOf(value);
  made = {
    values: made.values + size.values,
    bytes: made.bytes + size.bytes + jsonLength(key) + 1,
  };
  if (made.values > COMPUTE_BUDGET.values || made.bytes > COMPUTE_BUDGET.bytes) tooLarge();
};
const charged = (text: string) => {
  spend(text.length);
  return text;
};

/** Every money value with its text as the document shows it, everywhere in `value`, once per object. */
const withText = (value: unknown, done: WeakMap<object, unknown>): unknown => {
  if (typeof value !== "object" || value === null) return value;
  const known = done.get(value);
  if (known !== undefined) return known;
  spend(1);
  const out = isMoney(value)
    ? { minor: value.minor, currency: value.currency, text: formatMoney(value) }
    : Array.isArray(value)
      ? value.map((inner) => withText(inner, done))
      : Object.fromEntries(
          Object.entries(value).map(([key, inner]) => [key, withText(inner, done)]),
        );
  done.set(value, out);
  return out;
};

const withoutEmptyLineRates = (rows: unknown) =>
  Array.isArray(rows)
    ? rows.map((row: unknown) => {
        if (typeof row !== "object" || row === null || !Object.hasOwn(row, "taxRate")) return row;
        const { taxRate, ...rest } = row as Record<string, unknown>;
        return taxRate == null ? rest : row;
      })
    : rows;

/**
 * What a template reads: the inputs and each computed field in order, money with its `text`.
 * A field that can't be worked out fails with a reason the agent and the owner can read.
 */
export const computeData = (
  inputs: Readonly<Record<string, Value>>,
  computed: ReadonlyArray<readonly [string, unknown]>,
  tax: TaxRegime = GST_REGIME,
): { readonly data: Computed } | { readonly error: string } => {
  const scope: Record<string, unknown> = { ...inputs };
  regime = tax;
  operations = 0;
  made = { values: 0, bytes: 0 };
  measured = new WeakMap();
  try {
    for (const [name, value] of Object.entries(scope)) keep(name, value);
    for (const [name, spec] of computed) {
      scope[name] = field(scope, name, spec);
      keep(name, scope[name]);
    }
    // The new optional column must not add a null cell to historical renderer inputs.
    if (
      computed.some(([, spec]) => {
        const gst = typeof spec === "object" && spec !== null ? Reflect.get(spec, "gst") : null;
        return typeof gst === "object" && gst !== null && Reflect.get(gst, "lines") === "items";
      })
    ) {
      for (const key of ["lines", "items"])
        if (Object.hasOwn(scope, key)) scope[key] = withoutEmptyLineRates(scope[key]);
    }
    return { data: withText(scope, new WeakMap()) as Computed };
  } catch (error) {
    if (error instanceof ComputeError) return { error: error.message };
    throw error;
  }
};
