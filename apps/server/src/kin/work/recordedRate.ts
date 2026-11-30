import type { KinCurrencyRate, KinMoney, KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { aboutTotal, dayIn } from "./money.ts";
import { countedPayment, keyWithheld, ownerZone } from "./recordRows.ts";
import { effectiveRates } from "./referenceRates.ts";

export type RecordedRate = {
  readonly receivedCurrency: string;
  readonly invoiceCurrency: string;
  readonly rate: string;
  readonly day: string;
};

const RATE_DAYS = 90;

/**
 * The rate of the newest payment on an invoice in `from` that the company was paid in `to`,
 * within 90 days up to `asOf`'s day in the owner's zone. Only a stated settled rate counts, never
 * a rate the owner typed or one worked out from two sums. `keyed` leaves out what a key can't see.
 */
export const recordedRate = Effect.fn("KinRecordedRate.read")(function* (
  orgId: KinOrgId,
  from: string,
  to: string,
  asOf: number,
  keyed = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const zone = yield* ownerZone(orgId);
  const [row] = yield* sql<{ rate: string; day: string }>`SELECT p.rate, p.paid_on AS day
    FROM kin_record_payments p
    JOIN kin_records r ON r.org_id = p.org_id AND r.record_id = p.record_id
    WHERE p.org_id = ${orgId} AND ${countedPayment(sql)} AND p.withheld = 0
      AND r.register_id = 'invoices' AND p.currency = ${from}
      AND p.received_currency = ${to} AND p.rate IS NOT NULL
      AND p.paid_on >= ${dayIn(asOf - RATE_DAYS * 86_400_000, zone)}
      AND p.paid_on <= ${dayIn(asOf, zone)}
      ${keyed ? sql`AND NOT ${keyWithheld(sql)}` : sql``}
    ORDER BY p.paid_on DESC, p.created_at DESC, p.payment_id DESC
    LIMIT 1`;
  return row === undefined
    ? undefined
    : ({
        receivedCurrency: to,
        invoiceCurrency: from,
        rate: row.rate,
        day: row.day,
      } satisfies RecordedRate);
});

const andList = new Intl.ListFormat("en");
const plural = (days: ReadonlyArray<string>, one: string, many: string) =>
  `${days.length === 1 ? one : many} ${andList.format(days)}`;

/** The rates an estimate used, each source with its days, as an agent says them. */
export const ratesWords = (about: {
  readonly rateDays: ReadonlyArray<string>;
  readonly typedDays?: ReadonlyArray<string> | undefined;
  readonly referenceDays?: ReadonlyArray<string> | undefined;
}) =>
  andList.format([
    ...(about.rateDays.length === 0
      ? []
      : [`rates the company was paid at on ${andList.format(about.rateDays)}`]),
    ...(about.typedDays === undefined
      ? []
      : [plural(about.typedDays, "a rate the owner typed as of", "rates the owner typed as of")]),
    ...(about.referenceDays === undefined
      ? []
      : [plural(about.referenceDays, "a reference rate of", "reference rates of")]),
  ]);

/**
 * Totals in `home` at the newest settled rate for each currency. While the company has reference
 * rates on and the host holds them, a currency with none settled takes a rate a person typed, else
 * the day's reference rate; otherwise only settled rates count, as before reference rates.
 */
export const aboutInHome = Effect.fn("KinRecordedRate.about")(function* (
  orgId: KinOrgId,
  totals: ReadonlyArray<KinMoney>,
  home: string,
  asOf: number,
  read: typeof recordedRate = recordedRate,
  /** A month that has ended: its last day and when it ended, so no later reference rate reaches it. */
  closed?: { readonly day: string; readonly ended: number },
) {
  const currencies = new Set(totals.map((money) => money.currency));
  if (currencies.size < 2) return undefined;
  const rates: Array<KinCurrencyRate> = [];
  const rateDays = new Set<string>();
  const unsettled: Array<string> = [];
  for (const currency of currencies) {
    if (currency === home) continue;
    const found = yield* read(orgId, currency, home, asOf);
    if (
      found === undefined ||
      found.invoiceCurrency !== currency ||
      found.receivedCurrency !== home
    ) {
      unsettled.push(currency);
      continue;
    }
    rates.push({ currency, rate: found.rate, asOf: found.day });
    rateDays.add(found.day);
  }
  const typedDays = new Set<string>();
  const referenceDays = new Set<string>();
  if (unsettled.length > 0) {
    const day = closed?.day ?? dayIn(asOf, yield* ownerZone(orgId));
    const effective = yield* effectiveRates(orgId, home, unsettled, day, closed?.ended);
    if (!effective.held) return undefined;
    for (const currency of unsettled) {
      const found = effective.rates.find((one) => one.currency === currency);
      if (found === undefined) return undefined;
      rates.push(found);
      (found.basis === "mine" ? typedDays : referenceDays).add(found.asOf);
    }
  }
  const estimate = aboutTotal(totals, home, rates);
  if (estimate === undefined || estimate.missing.length > 0) return undefined;
  // `rateDays` are only days the company was paid at; a typed or reference day is never one.
  return {
    total: estimate.total,
    rateDays: [...rateDays].sort(),
    ...(typedDays.size === 0 ? {} : { typedDays: [...typedDays].sort() }),
    ...(referenceDays.size === 0 ? {} : { referenceDays: [...referenceDays].sort() }),
  };
});
