import { isCalendarDay, type KinCurrencyRate, type KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as SqlClient from "effect/sql/SqlClient";

import { EgressRefused } from "../connections/EgressGuard.ts";
import { DAY_MS, HOUR_MS } from "../durations.ts";
import { typedRates } from "./companyProfile.ts";
import { iso } from "./recordRows.ts";

/**
 * The host's daily reference rates: the euro rates the ECB publishes each working day, fetched by
 * this module's own timer, stored by the day they are for and never changed, and used for an
 * estimate in a currency no one typed a rate for. Only the timer fetches: no person, agent, card
 * or task can ask for it. Exact figures, invoices, payments and exports never convert.
 */

const SOURCE = "ECB";
const ADDRESS = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
/** The source's base: one euro is one euro, on every day it published. */
const BASE = "EUR";
const MAX_BYTES = 64 * 1024;
/** The whole fetch, headers and body together: the file is about 1.5 KB. */
const FETCH_TIMEOUT = Duration.seconds(30);
/** The ECB publishes around 16:00 CET; a run after 15:00 UTC looks for that day's file. */
const PUBLISHED_AT_UTC = 15 * HOUR_MS;

class RateFetchError extends Schema.TaggedError<RateFetchError>()("RateFetchError", {
  failure: Schema.Literals(["refused", "http", "too_big", "unreadable", "timeout"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Avalon Flow couldn't fetch the reference rates (${this.failure}).`;
  }
}

const CODE = /^[A-Z]{3}$/;
const RATE = /^\d{1,7}(?:\.\d{1,10})?$/;
/** The day's list has had about thirty currencies for years: fewer is not the whole file. */
const MIN_CURRENCIES = 20;

type XmlNode = {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: Array<XmlNode>;
  text: string;
};
const PROLOG = /﻿?(?:<\?xml[^<>?]*\?>)?/y;
const TAG =
  /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:'[^'<]*'|"[^"<]*"))*)\s*(\/?)>/y;
const TEXT = /[^<]+/y;
const ATTRIBUTE = /([A-Za-z_][\w.:-]*)\s*=\s*(?:'([^']*)'|"([^"]*)")/g;

/**
 * The document's one root element, or nothing unless every tag closes in order with only space
 * around the root. No entity, doctype, comment or processing instruction is read or expanded.
 */
const xmlRoot = (text: string) => {
  const stack: Array<XmlNode> = [];
  let root: XmlNode | undefined;
  PROLOG.lastIndex = 0;
  PROLOG.exec(text);
  let at = PROLOG.lastIndex;
  while (at < text.length) {
    TAG.lastIndex = at;
    const tag = TAG.exec(text);
    if (tag === null) {
      TEXT.lastIndex = at;
      const words = TEXT.exec(text);
      const parent = stack.at(-1);
      if (words === null || (parent === undefined && words[0].trim() !== "")) return undefined;
      if (parent !== undefined) parent.text += words[0];
      at = TEXT.lastIndex;
      continue;
    }
    at = TAG.lastIndex;
    const [, closing, name = "", attributeText = "", selfClosing] = tag;
    if (closing === "/") {
      if (attributeText !== "" || selfClosing === "/" || stack.pop()?.name !== name)
        return undefined;
      continue;
    }
    if (root !== undefined && stack.length === 0) return undefined;
    const attributes = new Map<string, string>();
    for (const [, key = "", single, double] of attributeText.matchAll(ATTRIBUTE)) {
      if (attributes.has(key)) return undefined;
      attributes.set(key, single ?? double ?? "");
    }
    const node: XmlNode = { name, attributes, children: [], text: "" };
    stack.at(-1)?.children.push(node);
    root ??= node;
    if (selfClosing !== "/") stack.push(node);
  }
  return stack.length === 0 ? root : undefined;
};

const only = (node: XmlNode, ...names: ReadonlyArray<string>) =>
  node.attributes.size === names.length && names.every((name) => node.attributes.has(name));

/**
 * The file's day and its rates, only from the whole document: its envelope, one euro rates node
 * holding one dated node, and in that every currency node with its code and rate, and at least
 * `MIN_CURRENCIES` usable ones. A pair whose code or rate is unusable is left out, as before;
 * whatever else it lists is kept. Anything cut short or otherwise shaped is unreadable.
 */
const parse = (text: string) => {
  const root = xmlRoot(text);
  if (root?.name !== "gesmes:Envelope") return undefined;
  const [outer, ...more] = root.children.filter((node) => node.name === "Cube");
  if (outer === undefined || more.length > 0 || outer.attributes.size > 0) return undefined;
  const [dated, ...others] = outer.children;
  if (dated === undefined || others.length > 0 || outer.text.trim() !== "") return undefined;
  const day = dated.attributes.get("time");
  if (dated.name !== "Cube" || !only(dated, "time") || dated.text.trim() !== "") return undefined;
  if (day === undefined || !isCalendarDay(day)) return undefined;
  const rates = new Map<string, string>();
  for (const node of dated.children) {
    const currency = node.attributes.get("currency");
    const rate = node.attributes.get("rate");
    if (node.name !== "Cube" || !only(node, "currency", "rate") || currency === undefined)
      return undefined;
    if (node.children.length > 0 || node.text.trim() !== "" || rate === undefined) return undefined;
    if (rates.has(currency)) return undefined;
    if (CODE.test(currency) && currency !== BASE && RATE.test(rate) && /[1-9]/.test(rate))
      rates.set(currency, rate);
  }
  return rates.size < MIN_CURRENCIES ? undefined : { day, rates: [...rates] };
};

/** The guard's own refusals carry no cause; its lookup can leave `EgressRefused` in the cause chain. */
const refused = (error: HttpClientError.HttpClientError) => {
  if (error.reason._tag !== "TransportError") return false;
  let cause: unknown = error.reason.cause;
  if (cause === undefined) return true;
  while (cause instanceof Error) {
    if (cause instanceof EgressRefused) return true;
    cause = cause.cause;
  }
  return false;
};

/** One plain GET of the fixed address: nothing about any company goes with it. */
const fetchRates = Effect.fn("ReferenceRates.fetch")(function* () {
  const client = yield* HttpClient.HttpClient;
  const failed = (failure: RateFetchError["failure"]) => (cause: unknown) =>
    new RateFetchError({ failure, cause });
  const response = yield* client.get(ADDRESS).pipe(
    // Nor the host's trace ids, which the client would otherwise add as headers.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.catchTags({
      HttpClientError: (error) => Effect.fail(failed(refused(error) ? "refused" : "http")(error)),
    }),
  );
  if (response.status < 200 || response.status >= 300)
    return yield* new RateFetchError({ failure: "http" });
  if (Number(response.headers["content-length"] ?? 0) > MAX_BYTES)
    return yield* new RateFetchError({ failure: "too_big" });
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) return Effect.fail(new RateFetchError({ failure: "too_big" }));
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.catchTags({ HttpClientError: (error) => Effect.fail(failed("http")(error)) }),
  );
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  const parsed = parse(new TextDecoder().decode(bytes));
  if (parsed === undefined) return yield* new RateFetchError({ failure: "unreadable" });
  return parsed;
});

/** The newest 15:00 UTC at or before `now`. */
const lastPublication = (now: number) => {
  const today = Math.floor(now / DAY_MS) * DAY_MS + PUBLISHED_AT_UTC;
  return today <= now ? today : today - DAY_MS;
};

/**
 * One run of the timer: fetches only while some company wants reference rates and none was
 * fetched since the newest publication time passed. Stored days are never changed.
 */
const tick = Effect.fn("ReferenceRates.tick")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A company with no profile saved reads as on, as its profile does.
  const wanted = yield* sql`SELECT 1 FROM kin_orgs o
    LEFT JOIN kin_company_profile p ON p.org_id = o.org_id
    WHERE COALESCE(json_extract(p.profile_json, '$.autoRates'), 1) <> 0 LIMIT 1`;
  if (wanted.length === 0) return;
  const now = yield* Clock.currentTimeMillis;
  const [status] = yield* sql<{ lastSuccessAt: number | null }>`
    SELECT last_success_at AS "lastSuccessAt" FROM kin_reference_rate_status
    WHERE source = ${SOURCE}`;
  if (status?.lastSuccessAt != null && status.lastSuccessAt >= lastPublication(now)) return;
  yield* fetchRates().pipe(
    // Interrupting the fetch aborts the request and cancels the body, so a stall frees the timer.
    Effect.timeoutOrElse({
      duration: FETCH_TIMEOUT,
      orElse: () => Effect.fail(new RateFetchError({ failure: "timeout" })),
    }),
    Effect.flatMap(({ day, rates }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const row = (currency: string, perEur: string) => ({
            source: SOURCE,
            day,
            currency,
            per_eur: perEur,
            fetched_at: at,
          });
          yield* sql`INSERT INTO kin_reference_rates ${sql.insert([
            row(BASE, "1"),
            ...rates.map(([currency, perEur]) => row(currency, perEur)),
          ])} ON CONFLICT (source, day, currency) DO NOTHING`;
          yield* sql`INSERT INTO kin_reference_rate_status (source, last_attempt_at,
              last_success_at, last_day, failing_since, last_error)
            VALUES (${SOURCE}, ${now}, ${at}, ${day}, NULL, NULL)
            ON CONFLICT (source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
              last_success_at = excluded.last_success_at, last_day = excluded.last_day,
              failing_since = NULL, last_error = NULL`;
          yield* Effect.logInfo("Kin stored the day's reference rates", {
            day,
            currencies: rates.length,
          });
        }),
      ),
    ),
    Effect.catchTags({
      RateFetchError: Effect.fn("ReferenceRates.failed")(function* (error) {
        yield* sql`INSERT INTO kin_reference_rate_status (source, last_attempt_at,
            failing_since, last_error)
          VALUES (${SOURCE}, ${now}, ${now}, ${error.failure})
          ON CONFLICT (source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
            failing_since = COALESCE(kin_reference_rate_status.failing_since,
              excluded.failing_since),
            last_error = excluded.last_error`;
        // The last good day stays in use; the next hourly run tries again.
        yield* Effect.logWarning("Kin couldn't fetch the reference rates", {
          failure: error.failure,
          cause: error.cause,
        });
      }),
    }),
  );
});

/**
 * Whether this Kin fetches at all: only the running server's does (`server.ts`), so a test that
 * builds Kin's layers never reaches the network.
 */
export const HostFetches = Context.Reference<boolean>("t3/kin/work/referenceRates/HostFetches", {
  defaultValue: () => false,
});

/** The host's own timer, at start and hourly; a failed run is logged and the next one runs. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    if (!(yield* HostFetches)) return Layer.empty;
    return Layer.effectDiscard(
      tick().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin reference rates run failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
        Effect.forkScoped,
      ),
    );
  }),
);

/** Fixed-point decimal strings as integers of ten-billionths. */
const SCALE = 10n ** 10n;
const scaled = (decimal: string) => {
  const [whole = "0", part = ""] = decimal.split(".");
  return BigInt(whole) * SCALE + BigInt(part.padEnd(10, "0").slice(0, 10));
};

/**
 * Home units for one unit of the other currency, from each one's units per euro: at most six
 * places, rounded half up, without floats. `undefined` when it rounds to zero or won't fit a
 * typed rate's seven whole digits.
 */
export const crossRate = (perEurHome: string, perEurOther: string) => {
  const home = scaled(perEurHome);
  const other = scaled(perEurOther);
  if (home <= 0n || other <= 0n) return undefined;
  const micros = (home * 2_000_000n + other) / (other * 2n);
  if (micros === 0n || micros >= 10_000_000n * 1_000_000n) return undefined;
  const part = (micros % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${micros / 1_000_000n}${part === "" ? "" : `.${part}`}`;
};

/** A rate an estimate can use, and whose it is. */
export type EffectiveRate = KinCurrencyRate & { readonly basis: "mine" | "reference" };

/**
 * The rate for each currency an estimate dated `day` uses: the one a person typed, else, while the
 * company has reference rates on, the newest stored day up to `day` holding both currencies. For an
 * ended month, `monthEnded` (when it ended) keeps out any day fetched after, so it never changes.
 * `held` says the host holds a reference day for `home` that the estimate could have used.
 */
export const effectiveRates = Effect.fn("ReferenceRates.effectiveRates")(function* (
  orgId: KinOrgId,
  home: string,
  currencies: Iterable<string>,
  day: string,
  monthEnded?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const company = yield* typedRates(orgId);
  const before = (alias: string) =>
    monthEnded === undefined ? sql`` : sql`AND ${sql(alias)}.fetched_at < ${monthEnded}`;
  const held =
    company.autoRates &&
    (yield* sql`SELECT 1 FROM kin_reference_rates h
      WHERE h.source = ${SOURCE} AND h.currency = ${home} AND h.day <= ${day} ${before("h")}
      LIMIT 1`).length > 0;
  const rates: Array<EffectiveRate> = [];
  for (const currency of new Set(currencies)) {
    if (currency === home) continue;
    const mine = company.rates.find((one) => one.currency === currency);
    if (mine !== undefined) {
      rates.push({ ...mine, basis: "mine" });
      continue;
    }
    if (!held) continue;
    const [row] = yield* sql<{ day: string; other: string; home: string }>`
      SELECT o.day, o.per_eur AS other, h.per_eur AS home FROM kin_reference_rates o
      JOIN kin_reference_rates h ON h.source = o.source AND h.day = o.day
        AND h.currency = ${home} ${before("h")}
      WHERE o.source = ${SOURCE} AND o.currency = ${currency} AND o.day <= ${day} ${before("o")}
      ORDER BY o.day DESC LIMIT 1`;
    const rate = row === undefined ? undefined : crossRate(row.home, row.other);
    if (row !== undefined && rate !== undefined)
      rates.push({ currency, rate, asOf: row.day, basis: "reference" });
  }
  return { rates, held };
});

/** The rate an estimate dated `day` uses for one currency, or none (`effectiveRates`). */
export const effectiveRate = Effect.fn("ReferenceRates.effectiveRate")(function* (
  orgId: KinOrgId,
  currency: string,
  home: string,
  day: string,
  monthEnded?: number,
) {
  const [found] = (yield* effectiveRates(orgId, home, [currency], day, monthEnded)).rates;
  return found;
});

/**
 * What a company's profile shows of the reference rates: the newest day's rate into `home` for
 * every other currency held, and how the host's fetch went. Nothing before the first try.
 */
export const referenceView = Effect.fn("ReferenceRates.view")(function* (home: string) {
  const sql = yield* SqlClient.SqlClient;
  const [status] = yield* sql<{
    lastDay: string | null;
    lastSuccessAt: number | null;
    failingSince: number | null;
  }>`SELECT last_day AS "lastDay", last_success_at AS "lastSuccessAt",
      failing_since AS "failingSince"
    FROM kin_reference_rate_status WHERE source = ${SOURCE}`;
  if (status === undefined) return {};
  const rows = yield* sql<{ currency: string; day: string; other: string; home: string }>`
    SELECT o.currency, o.day, o.per_eur AS other, h.per_eur AS home FROM kin_reference_rates o
    JOIN kin_reference_rates h ON h.source = o.source AND h.day = o.day AND h.currency = ${home}
    WHERE o.source = ${SOURCE} AND o.currency <> ${home} AND o.day = (
      SELECT MAX(day) FROM kin_reference_rates WHERE source = ${SOURCE} AND currency = ${home})
    ORDER BY o.currency`;
  const referenceRates = rows.flatMap((row) => {
    const rate = crossRate(row.home, row.other);
    return rate === undefined
      ? []
      : [{ currency: row.currency, rate, day: row.day, source: SOURCE } as const];
  });
  return {
    ...(referenceRates.length === 0 ? {} : { referenceRates }),
    rateFetch: {
      lastDay: status.lastDay,
      lastSuccessAt: status.lastSuccessAt === null ? null : iso(status.lastSuccessAt),
      failingSince: status.failingSince === null ? null : iso(status.failingSince),
    },
  };
});
