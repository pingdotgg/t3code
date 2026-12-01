// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure, synchronous row hash; Digest would add a service.
import * as NodeCrypto from "node:crypto";
import type { KinOrgId, KinRecordState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { KinRefreshObserver } from "../../chat/KinRefreshHub.ts";
import { mentionsMoney } from "../../memory/sensitivity.ts";
import { type FieldValue, parseFields } from "../lists.ts";
import { homeCurrency } from "../companyProfile.ts";
import { dayIn } from "../money.ts";
import { ownerZone } from "../recordRows.ts";
import {
  defineList,
  type FieldDef,
  type ListDef,
  listDef,
  type StoredDefinition,
} from "../registers.ts";
import type { Statement, StatementRow } from "./statementTable.ts";

/**
 * Bank transactions: every statement row Kin has saved, one entry each, in a list Kin makes
 * itself or adopts when the owner already keeps one by that name (an import's, say). A row is
 * the same row however often it is sent: by account, day, amount, reference or narration, and
 * its place among identical rows that day. Its amount is never spend or income in Money.
 */

const BANK_LIST_ID = "bank_transactions";
const field = (
  key: string,
  label: string,
  type: FieldDef["type"],
  more: Partial<FieldDef> = {},
): FieldDef => ({
  key,
  label,
  type,
  sensitive: type === "money",
  ...more,
});
const FIELDS: ReadonlyArray<FieldDef> = [
  field("direction", "Direction", "choice", { choices: ["debit", "credit"] }),
  field("reference", "Reference", "text"),
  field("account", "Account", "text"),
  field("balance", "Balance", "money"),
];
const CATEGORIES = [
  "payment received",
  "expense",
  "transfer",
  "salary",
  "tax",
  "charges",
  "interest",
  "other",
];
const STATE_LABELS = { open: "Unexplained", done: "Explained", dropped: "Ignored" } as const;
const definition = (currency: string): StoredDefinition => ({
  noun: "bank transaction",
  states: ["open", "done", "dropped"],
  stateLabels: STATE_LABELS,
  defaultState: "open",
  categories: CATEGORIES,
  fields: FIELDS,
  sensitive: true,
  amount: true,
  currency,
  dateLabel: "Date",
});
const PREFIXES = ["BNK", "BTX", "BANK", "BKTX"];

/**
 * A list Kin may take as the bank: the company's own, never a team list, which is the team's.
 * K251 repeats this in its own SQL; a migration test runs the same lists through both.
 */
const bankCandidate = (sql: SqlClient.SqlClient) =>
  sql`built_in = 0 AND json_type(definition_json, '$.team') IS NOT 'true'`;

/**
 * The company's bank register: the list Kin marked as it (`ensureBankList`), else Kin's own id
 * when Kin may take it. Read only, so there may be none yet. Renamed, it is still the bank.
 */
export const findBankList = Effect.fn("KinBankList.find")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ id: string }>`SELECT register_id AS id FROM kin_registers
    WHERE org_id = ${orgId} AND built_in = 0
      AND (bank_register = 1 OR (register_id = ${BANK_LIST_ID} AND ${bankCandidate(sql)}))
    ORDER BY bank_register DESC LIMIT 1`;
  return row === undefined ? undefined : yield* listDef(orgId, row.id);
});

/**
 * With nothing marked yet, the owner's own list by the bank's name that Kin takes as it: live
 * before archived, then id order. Only `ensureBankList` asks, and marks what it takes.
 */
const adoptable = Effect.fn("KinBankList.adoptable")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ id: string }>`SELECT register_id AS id FROM kin_registers
    WHERE org_id = ${orgId} AND lower(trim(name)) = 'bank transactions' AND ${bankCandidate(sql)}
    ORDER BY archived_at IS NOT NULL, register_id LIMIT 1`;
  return row === undefined ? undefined : yield* listDef(orgId, row.id);
});

/**
 * The list Kin's next bank row goes to: the bank register, else the one `ensureBankList` would
 * adopt. Read only, for spotting rows an import already holds before Kin writes any.
 */
export const bankListToBe = Effect.fn("KinBankList.toBe")(function* (orgId: KinOrgId) {
  return (yield* findBankList(orgId)) ?? (yield* adoptable(orgId));
});

/**
 * Kin takes `id` as the bank register; a company has one, and nothing takes the mark back. The
 * owner's list definitions carry the mark, so they read again.
 */
const markBank = Effect.fn("KinBankList.mark")(function* (orgId: KinOrgId, id: string) {
  const sql = yield* SqlClient.SqlClient;
  const marked = yield* sql`UPDATE kin_registers SET bank_register = 1
    WHERE org_id = ${orgId} AND register_id = ${id} AND bank_register = 0 AND ${bankCandidate(sql)}
      AND NOT EXISTS (SELECT 1 FROM kin_registers m
        WHERE m.org_id = ${orgId} AND m.bank_register = 1)
    RETURNING register_id`;
  if (marked.length > 0) yield* (yield* KinRefreshObserver).touch(orgId, "workLists");
});

const DEBIT = /^(debit|dr|out|withdrawal|paid|spent|money out)/i;
const CREDIT = /^(credit|cr|in|deposit|received|money in)/i;
/** Which way an entry's money went, from its direction field in the list's own words. */
export const directionOf = (fields: Record<string, FieldValue>) => {
  const said = typeof fields.direction === "string" ? fields.direction : "";
  return DEBIT.test(said) ? ("debit" as const) : CREDIT.test(said) ? ("credit" as const) : null;
};

/**
 * The list, made or adopted, holding every field and state a row needs. Adopting only adds:
 * fields, choices, categories and names for states that have none, never what the owner set.
 */
export const ensureBankList = Effect.fn("KinBankList.ensure")(function* (
  orgId: KinOrgId,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* bankListToBe(orgId);
  if (found !== undefined) yield* markBank(orgId, found.id);
  if (found === undefined) {
    const taken = yield* sql<{ prefix: string }>`SELECT key_prefix AS prefix FROM kin_registers
      WHERE org_id = ${orgId} ORDER BY key_prefix`;
    const prefix = PREFIXES.find((one) => !taken.some((row) => row.prefix === one)) ?? "BK9";
    yield* defineList(
      orgId,
      {
        _tag: "new",
        id: BANK_LIST_ID,
        name: "Bank transactions",
        prefix,
        definition: definition(yield* homeCurrency(orgId)),
      },
      now,
    );
    yield* markBank(orgId, BANK_LIST_ID);
    return (yield* listDef(orgId, BANK_LIST_ID))!;
  }
  const fields = FIELDS.filter((one) => !found.fields.some((existing) => existing.key === one.key));
  const direction = found.fields.find((one) => one.key === "direction");
  const choices =
    direction?.type === "choice"
      ? [
          ...(direction.choices?.some((one) => DEBIT.test(one)) === true ? [] : ["debit"]),
          ...(direction.choices?.some((one) => CREDIT.test(one)) === true ? [] : ["credit"]),
        ]
      : [];
  const categories = CATEGORIES.filter((one) => !found.categories.includes(one));
  const stateLabels = Object.fromEntries(
    Object.entries(STATE_LABELS).filter(
      ([state]) =>
        found.states.includes(state as KinRecordState) &&
        found.stateLabels[state as keyof typeof STATE_LABELS] === undefined,
    ),
  );
  if (
    fields.length === 0 &&
    choices.length === 0 &&
    categories.length === 0 &&
    Object.keys(stateLabels).length === 0
  )
    return found;
  yield* defineList(
    orgId,
    {
      _tag: "extend",
      id: found.id,
      fields,
      categories,
      choices: choices.length === 0 ? {} : { direction: choices },
      stateLabels,
    },
    now,
  );
  return (yield* listDef(orgId, found.id))!;
});

/** The states a row moves between, in whatever states the adopted list has. */
export const bankStates = (def: ListDef) => {
  const explained: KinRecordState = def.states.includes("done") ? "done" : def.defaultState;
  return {
    open: def.states.includes("open") ? ("open" as const) : def.defaultState,
    explained,
    ignored: def.states.includes("dropped") ? ("dropped" as const) : explained,
  };
};

export const last4 = (text: string | null) =>
  text === null ? null : (/(\d{4})\D*$/.exec(text)?.[1] ?? null);
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
/** A reference as one bank or reader prints it and another drops its leading zeros or spaces. */
export const referenceKey = (text: string) => squash(text).replace(/^0+/, "");
/** How a statement names its account on each row: "HDFC Bank ••4821". */
export const accountLabel = (statement: Pick<Statement, "bank" | "account" | "kind">) =>
  statement.account === null
    ? (statement.bank ?? (statement.kind === "card" ? "Card" : "Bank account"))
    : `${statement.bank ?? (statement.kind === "card" ? "Card" : "Account")} ••${statement.account}`;

/**
 * The account a row's identity names: its keyed id and currency, so only the same account's rows
 * are one; an unidentified account's only within its own statement. A statement first read before
 * identities keeps its last four digits, so its rows stay the rows it saved.
 */
const identityOf = (statement: Statement, statementId: string) =>
  statement.accountId === undefined
    ? (statement.account ?? "")
    : `${statement.accountId ?? `st:${statementId}`}|${statement.currency}`;

/**
 * A row's identity: the same row from any statement of the account has the same one, however a
 * reader spaced its narration or printed its reference. `legacy` is the key rows saved before
 * references dropped their leading zeros have.
 */
export const rowFingerprints = (
  statement: Statement,
  statementId: string,
  legacy = false,
): ReadonlyArray<string> => {
  const account = identityOf(statement, statementId);
  const seen = new Map<string, number>();
  return statement.rows.map((row) => {
    const narration = `d:${squash(row.description).slice(0, 60)}`;
    const said = legacy
      ? row.reference === null || row.reference === ""
        ? narration
        : `r:${squash(row.reference)}`
      : referenceKey(row.reference ?? "") === ""
        ? narration
        : `r:${referenceKey(row.reference ?? "")}`;
    const base = [account, row.date, row.amountMinor, row.direction, said].join("|");
    const position = seen.get(base) ?? 0;
    seen.set(base, position + 1);
    return NodeCrypto.createHash("sha256").update(`${base}|${position}`).digest("hex").slice(0, 32);
  });
};
export const originKeyOf = (fingerprint: string) => `bank:${fingerprint}`;

/** What a row's entry holds: its direction in the list's own words, reference, account, balance. */
export const rowFields = (def: ListDef, statement: Statement, row: StatementRow) => {
  const fields: Record<string, FieldValue> = {};
  const has = (key: string) => def.fields.find((one) => one.key === key && one.retired !== true);
  const direction = has("direction");
  if (direction !== undefined) {
    const value =
      direction.type === "choice"
        ? direction.choices?.find((one) => (row.direction === "debit" ? DEBIT : CREDIT).test(one))
        : row.direction;
    if (value !== undefined) fields.direction = value;
  }
  if (has("reference")?.type === "text" && row.reference !== null)
    fields.reference = row.reference.slice(0, 500);
  if (has("account")?.type === "text") fields.account = accountLabel(statement);
  if (has("balance")?.type === "money" && row.balanceMinor !== null && row.balanceMinor >= 0)
    fields.balance = { minor: row.balanceMinor, currency: statement.currency };
  return fields;
};

/** A row's title: its narration without amounts, which titles never hold. */
export const rowTitle = (row: StatementRow) => {
  const cleaned = row.description
    .replace(/\b(USD|EUR|GBP|SGD|AED|AUD|CAD|JPY|CHF|INR|Rs\.?)\s?[\d,.]+/gi, "")
    .replace(/[₹$€£]\s?[\d,.]+/g, "")
    .replace(/\b\d[\d,]*\.\d{2}\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
  return cleaned === "" || mentionsMoney(cleaned)
    ? `${row.direction === "credit" ? "Money in" : "Money out"} on ${row.date}`
    : cleaned;
};

/** A card's payment from a Bank transactions credit: `bank-credit:<credit id>:<card>:<part>`. */
export const BANK_CREDIT_ORIGIN = "bank-credit:";

/** An entry Kin made from a bank alert mail (`bankAlerts.ts`). */
const isAlertEntry = (entry: { readonly originKey: string }) =>
  entry.originKey.startsWith("alert:");

export type KnownRow = {
  readonly recordId: string;
  readonly key: string;
  readonly state: KinRecordState;
};

/**
 * Rows of this statement already in the list: by their own key when Kin saved them, else by what
 * an entry says (day, amount, currency, direction, account, reference or narration), one entry
 * per row. Found that way for an unidentified account, or as a row Kin saved under another
 * identity, it is only a possible duplicate, for the owner to judge.
 */
export const knownRows = Effect.fn("KinBankList.known")(function* (
  orgId: KinOrgId,
  def: ListDef | undefined,
  statement: Statement,
  statementId: string,
) {
  const known = new Map<number, KnownRow>();
  const possible = new Map<number, KnownRow>();
  if (def === undefined || statement.rows.length === 0) return { known, possible };
  const sql = yield* SqlClient.SqlClient;
  const zone = yield* ownerZone(orgId);
  const keyed = new Map(
    [
      ...rowFingerprints(statement, statementId, true),
      ...rowFingerprints(statement, statementId),
    ].map((one, at) => [originKeyOf(one), at % statement.rows.length]),
  );
  const origins = [...keyed.keys()];
  for (let at = 0; at < origins.length; at += 500) {
    const rows = yield* sql<{
      recordId: string;
      key: string;
      state: KinRecordState;
      originKey: string;
    }>`
      SELECT record_id AS "recordId", key, state, origin_key AS "originKey" FROM kin_records
      WHERE org_id = ${orgId} AND register_id = ${def.id} AND origin_key IN ${sql.in(origins.slice(at, at + 500))}
      ORDER BY record_id`;
    for (const row of rows) known.set(keyed.get(row.originKey)!, row);
  }
  const days = statement.rows.map((row) => row.date).toSorted();
  // A day either side, since an import may have stored a day in another zone.
  const from = Date.parse(`${days[0]}T00:00:00Z`) - 2 * 86_400_000;
  const to = Date.parse(`${days.at(-1)}T00:00:00Z`) + 2 * 86_400_000;
  const others = yield* sql<{
    recordId: string;
    key: string;
    state: KinRecordState;
    title: string;
    notes: string;
    amountMinor: number | null;
    currency: string | null;
    dateAt: number | null;
    fieldsJson: string;
    originKey: string;
  }>`SELECT record_id AS "recordId", key, state, title, notes, amount_minor AS "amountMinor",
      currency, date_at AS "dateAt", fields_json AS "fieldsJson", origin_key AS "originKey"
    FROM kin_records WHERE org_id = ${orgId} AND register_id = ${def.id}
      AND date_at >= ${from} AND date_at <= ${to}
    ORDER BY date_at, key`;
  const claimed = new Set([...known.values()].map((one) => one.recordId));
  for (const [index, row] of statement.rows.entries()) {
    if (known.has(index)) continue;
    /** The same day, amount, currency, way and account, as far as an entry says them. */
    const alike = (other: (typeof others)[number]) => {
      if (
        claimed.has(other.recordId) ||
        other.amountMinor !== row.amountMinor ||
        (other.currency ?? def?.currency) !== statement.currency ||
        other.dateAt === null
      )
        return false;
      if (dayIn(other.dateAt, zone) !== row.date) return false;
      const fields = parseFields(other.fieldsJson);
      const direction = typeof fields.direction === "string" ? fields.direction : null;
      if (direction !== null && !(row.direction === "debit" ? DEBIT : CREDIT).test(direction))
        return false;
      const account = last4(typeof fields.account === "string" ? fields.account : null);
      return account === null || statement.account === null || account === statement.account;
    };
    const referenceOf = (other: (typeof others)[number]) => {
      const fields = parseFields(other.fieldsJson);
      return typeof fields.reference === "string" ? referenceKey(fields.reference) : "";
    };
    const said = row.reference === null ? "" : referenceKey(row.reference);
    const found = others.find((other) => {
      if (!alike(other)) return false;
      const reference = referenceOf(other);
      if (reference !== "" && said !== "") return reference === said;
      const words = squash(`${other.title} ${other.notes}`);
      const narration = squash(row.description);
      return (
        words.includes(narration.slice(0, 24)) ||
        narration.includes(squash(other.title).slice(0, 24))
      );
    });
    // A bank alert's entry is the row it is by reference, else by day and amount when it is the
    // only alert like it; one whose reference reads otherwise is only possibly that row.
    const alerts =
      found === undefined ? others.filter((other) => isAlertEntry(other) && alike(other)) : [];
    const match = found ?? (alerts.length === 1 ? alerts[0] : undefined);
    if (match === undefined) continue;
    claimed.add(match.recordId);
    // Kin's own row with another identity may be another account's that ends the same way.
    const sure = isAlertEntry(match)
      ? statement.account !== null &&
        (found !== undefined || referenceOf(match) === "" || said === "")
      : statement.accountId === undefined ||
        (statement.accountId !== null && !match.originKey.startsWith("bank:"));
    (sure ? known : possible).set(index, {
      recordId: match.recordId,
      key: match.key,
      state: match.state,
    });
  }
  return { known, possible };
});
