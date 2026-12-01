import type { KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type CompanyMoney,
  printsClientTaxNumber,
  readProfile,
  recordingCurrency,
} from "../work/companyProfile.ts";
import { customerAccountsLine, regionOf, unregisteredTax } from "../work/region.ts";
import { GST_REGIME, type TaxRegime } from "./compute.ts";
import { logoFile, logoPath } from "./brand.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { billToAddress, billedParty, billingClientId, hasBillTo } from "../work/billTo.ts";
import { accountsForTax, type FieldValues, parseFields } from "../work/lists.ts";
import { dayIn } from "../work/money.ts";
import {
  countedEntry,
  countedPayment,
  isSuggestion,
  fromImport,
  moneyDay,
  notedReceiptNumbers,
  ownerZone,
  type RecordRow,
  sensitiveNow,
} from "../work/recordRows.ts";
import { type ListDef, listDef, sensitiveKeys, stateLabel } from "../work/registers.ts";
import { fundingOf, partnerFunded } from "../work/reimbursement.ts";
import { findBankList } from "../work/statements/bankList.ts";
import { issuedDetails, issuedNumber } from "./numbering.ts";
import {
  type Facts,
  givesMoney,
  type InputDecl,
  MAX_ROWS,
  type Money,
  type Recipe,
  type Source,
  sourceOf,
  type Value,
} from "./recipe.ts";
import { DAY_MS } from "../durations.ts";

/**
 * What a recipe's inputs read from stored rows, gathered before the job starts. Every value is
 * one Kin keeps; only the columns a recipe declares reach the worker (`assembleInputs`).
 */

type Cell = string | number | boolean | Money | null;

const isMoney = (value: unknown): value is Money =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "minor") === "number" &&
  typeof Reflect.get(value, "currency") === "string";
/** A field's value as one cell: text, a number, a boolean or an amount; lists and files aren't. */
const cellOf = (fields: FieldValues, key: string): Cell => {
  const value: unknown = fields[key];
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return value;
  return isMoney(value) ? { minor: value.minor, currency: value.currency } : null;
};
const amountOf = (minor: number | null, currency: string | null): Money | null =>
  minor === null || currency === null ? null : { minor, currency };

/**
 * The tax a document charges, by the company's country: GST in India, else its own one tax; none,
 * with the line its documents say instead, for a company not registered for it.
 */
export const taxRegimeOf = (
  money: Pick<CompanyMoney, "country" | "tax"> & {
    readonly taxRegistered?: false | null | undefined;
  },
): TaxRegime => {
  const unregistered =
    money.taxRegistered === false
      ? { notRegistered: unregisteredTax(money.country, money.tax?.name).line }
      : {};
  return money.country === "IN"
    ? { ...GST_REGIME, ...unregistered }
    : {
        _tag: "flat",
        name: money.tax?.name ?? "Tax",
        rate: money.tax?.rate ?? null,
        pricesInclude: money.tax?.pricesInclude === true,
        ...unregistered,
      };
};

export type Gathered = {
  readonly facts: Facts;
  readonly tax: TaxRegime;
  readonly currency: string;
  /** Whether what this input reads is confidential, by where it comes from (`jobSensitive`). */
  readonly sensitive: (input: InputDecl) => boolean;
  readonly number: string | null;
  /** The logo's file, for a recipe that reads `company.logo`; `null` when there is none. */
  readonly logo: {
    readonly bytes: Uint8Array;
    readonly extension: string;
    readonly sha256: string;
  } | null;
  /** The inputs whose rows are the bank register's, as `findBankList` resolves it. */
  readonly bankInputs: ReadonlyArray<string>;
};

// Bank details and tax ids; a company's name, address and place of supply print on every invoice.
const SENSITIVE_COMPANY = /^(?:bank\.|gstin$|pan$)/;
const SENSITIVE_CLIENT = new Set(["gstin", "terms"]);
const AMOUNT_COLUMNS = new Set(["amount", "tax", "taxable"]);
const BANK_LIST = "bank_transactions";
const MATCHED_AS: Readonly<Record<string, string>> = {
  payment: "payment on",
  expense_paid: "paid",
  expense_linked: "paid",
  expense_new: "new expense",
  transfer: "transfer between own accounts",
  ignore: "ignored",
};

/**
 * Paid expenses a partner funded that the company still owed them at `month`'s end, or paid them
 * back in it: bought by then, not given, and not repaid before the month began.
 */
const reimbursementsIn = Effect.fn("KinDocFacts.reimbursements")(function* (
  orgId: KinOrgId,
  month: string,
  zone: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const after = Date.parse(`${month}-01T00:00:00Z`) + 32 * DAY_MS;
  const rows = yield* sql<{
    key: string;
    title: string;
    minor: number | null;
    currency: string | null;
    dateAt: number;
    fieldsJson: string;
  }>`SELECT r.key, r.title, r.amount_minor AS minor, r.currency, ${moneyDay(sql)} AS "dateAt",
      r.fields_json AS "fieldsJson"
    FROM kin_records r
    WHERE r.org_id = ${orgId} AND r.register_id = 'expenses' AND r.state = 'done'
      AND ${countedEntry(sql)} AND ${partnerFunded(sql)} AND ${moneyDay(sql)} < ${after}
    ORDER BY "dateAt", r.key LIMIT ${MAX_ROWS}`;
  const names = new Map(
    (yield* sql<{ id: string; name: string }>`SELECT person_id AS id, display_name AS name
      FROM kin_people WHERE org_id = ${orgId} ORDER BY person_id`).map((one) => [one.id, one.name]),
  );
  return rows.flatMap((row) => {
    const day = dayIn(row.dateAt, zone);
    const funding = fundingOf(parseFields(row.fieldsJson));
    if (day.slice(0, 7) > month || funding.by !== "partner") return [];
    if (funding.state === "not reimbursable") return [];
    const repaid = funding.state === "repaid" ? (funding.repaidOn ?? day) : null;
    if (repaid !== null && repaid.slice(0, 7) < month) return [];
    const inMonth = repaid !== null && repaid.slice(0, 7) === month;
    return [
      {
        key: row.key,
        title: row.title,
        date: day,
        partner:
          funding.personId === null
            ? (funding.unmatched ?? "unmatched partner")
            : (names.get(funding.personId) ?? "a former teammate"),
        state: inMonth ? "repaid" : "owed",
        // Only a day someone recorded: the accountant gets a blank, never the purchase day.
        repaidOn: inMonth ? funding.repaidOn : null,
        amount: amountOf(row.minor, row.currency),
      },
    ];
  });
});

/** An entry's own label, one it inherits, or its list's. */
export const entrySensitive = (entry: RecordRow, def: ListDef | undefined) =>
  entry.sensitive === 1 || entry.inheritedSensitive === 1 || def?.sensitive === true;

export const gatherFacts = Effect.fn("KinDocFacts.gather")(function* (
  orgId: KinOrgId,
  recipe: Recipe,
  entry: RecordRow | undefined,
  given: Readonly<Record<string, unknown>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const records = yield* KinRecords;
  const zone = yield* ownerZone(orgId);
  const now = yield* Clock.currentTimeMillis;
  const profile = yield* readProfile(orgId);
  const withheldTax = regionOf(profile.country)?.withheldTax;
  // The client keeps its number; a company not registered for the tax never prints it.
  const clientTaxNumber = printsClientTaxNumber(profile);
  const wantsLogo = recipe.inputs.some((input) => sourceOf(input.from)?._tag === "logo");
  const logoBytes = wantsLogo && profile.logo !== null ? yield* logoFile(profile.logo) : null;
  const logo =
    logoBytes === null || profile.logo === null
      ? null
      : { ...logoBytes, sha256: profile.logo.sha256 };
  const def = entry === undefined ? undefined : yield* listDef(orgId, entry.registerId);
  const fields = entry === undefined ? {} : parseFields(entry.fieldsJson);
  // A receipt for a payment prints what was paid, whatever its own row says.
  const [paid] =
    entry?.registerId === "receipts" && typeof fields.payment === "string"
      ? yield* sql<Money>`SELECT amount_minor AS minor, currency FROM kin_record_payments
          WHERE org_id = ${orgId} AND payment_id = ${fields.payment}`
      : [];
  const noteInvoice =
    entry?.registerId === "credit_notes" && typeof fields.invoice === "string"
      ? yield* records.get(orgId, fields.invoice)
      : undefined;
  const invoiceNumber =
    noteInvoice === undefined
      ? undefined
      : ((yield* issuedNumber(orgId, noteInvoice.recordId)) ?? noteInvoice.key);
  const partyId = billingClientId(entry);
  const client = partyId === null ? undefined : yield* records.getById(orgId, partyId);
  const billed = billedParty(entry, client);
  const addressOverride =
    billed?.fromClient === true && entry !== undefined && hasBillTo(entry.registerId)
      ? billToAddress(fields)
      : null;
  const clientFields = client === undefined ? {} : parseFields(client.fieldsJson);
  const issued = entry === undefined ? undefined : yield* issuedDetails(orgId, entry.recordId);
  const number =
    entry === undefined
      ? null
      : (issued?.number ?? (recipe.numbered ? null : (cellOf(fields, "number") as string | null)));
  const tax = taxRegimeOf(profile);
  const customerAccounts =
    entry !== undefined &&
    hasBillTo(entry.registerId) &&
    (issued === undefined ? accountsForTax(clientFields) : issued.taxByCustomer === 1)
      ? {
          line: customerAccountsLine(profile.country),
          taxIdLabel: regionOf(profile.country)?.taxIdLabel ?? "Tax number",
          taxNumber: billed?.taxNumber ?? null,
        }
      : undefined;
  // An amount the requester gives is read in the company's currency, which waits on its country.
  const home = givesMoney(recipe, given)
    ? yield* recordingCurrency(orgId, { saved: entry !== undefined })
    : profile.homeCurrency;
  const currency = entry?.currency ?? def?.currency ?? home;
  const day = (ms: number | null) => (ms === null ? null : dayIn(ms, zone));
  const clientDef = client === undefined ? undefined : yield* listDef(orgId, client.registerId);
  const entryLabelled = entry !== undefined && entrySensitive(entry, def);
  const entryKeys = new Set(def === undefined ? [] : sensitiveKeys(def));
  const clientKeys = new Set(clientDef === undefined ? [] : sensitiveKeys(clientDef));

  const tables = new Map<string, Value>();
  /** Tables whose rows are confidential: a sensitive list, row, field or amount. */
  const sensitiveTables = new Set<string>();
  const bankInputs: Array<string> = [];
  for (const input of recipe.inputs) {
    const source = sourceOf(input.from);
    if (source?._tag === "entryPayments") {
      if (entry === undefined) continue;
      sensitiveTables.add(input.name);
      // A suggestion's old payments are history, never money a document says was paid.
      const paid = isSuggestion(entry)
        ? []
        : yield* entryPayments(orgId, entry, dayIn(entry.dateAt ?? now, zone));
      tables.set(
        input.name,
        paid
          .filter((row) => !source.advancesOnly || row.kind === "advance")
          .map((row) => pick(input, row)),
      );
      continue;
    }
    if (source?._tag !== "rows" && source?._tag !== "payments" && source?._tag !== "reimbursements")
      continue;
    const month = input.period === undefined ? undefined : given[input.period];
    if (typeof month !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) continue;
    const start = Date.parse(`${month}-01T00:00:00Z`) - 2 * DAY_MS;
    const end = start + 35 * DAY_MS;
    if (source._tag === "reimbursements") {
      sensitiveTables.add(input.name);
      tables.set(
        input.name,
        (yield* reimbursementsIn(orgId, month, zone)).map((row) => pick(input, row)),
      );
      continue;
    }
    if (source._tag === "payments") {
      sensitiveTables.add(input.name);
      const rows = yield* sql<{
        invoice: string | null;
        client: string | null;
        registerId: string;
        fieldsJson: string;
        minor: number;
        currency: string;
        paidOn: string;
        receipt: string | null;
      }>`SELECT CASE WHEN r.register_id = 'invoices' THEN COALESCE(n.number, r.key) END AS invoice,
          p2.title AS client, r.register_id AS "registerId", r.fields_json AS "fieldsJson",
          p.amount_minor AS minor, p.currency, p.paid_on AS "paidOn",
          CASE WHEN r.register_id = 'receipts' THEN COALESCE(n.number, r.key) ELSE
          (SELECT COALESCE(rn.number, rc.key) FROM kin_records rc
            LEFT JOIN kin_issued_numbers rn ON rn.org_id = rc.org_id AND rn.record_id = rc.record_id
            WHERE rc.org_id = p.org_id AND rc.register_id = 'receipts' AND rc.state <> 'dropped'
              AND json_extract(rc.fields_json, '$.payment') = p.payment_id
            ORDER BY rc.created_at DESC, rc.record_id DESC LIMIT 1) END AS receipt
        FROM kin_record_payments p
        JOIN kin_records r ON r.org_id = p.org_id AND r.record_id = p.record_id
        LEFT JOIN kin_records p2 ON p2.org_id = r.org_id AND p2.record_id = r.party_id
        LEFT JOIN kin_issued_numbers n ON n.org_id = r.org_id AND n.record_id = r.record_id
        WHERE p.org_id = ${orgId} AND ${countedPayment(sql)}
          AND r.register_id IN ('invoices', 'receipts')
          AND p.withheld = ${source.tds ? 1 : 0} AND p.origin_key NOT LIKE 'credit_note:%' AND substr(p.paid_on, 1, 7) = ${month}
        ORDER BY p.paid_on, p.payment_id LIMIT ${MAX_ROWS}`;
      tables.set(
        input.name,
        rows.map((row) =>
          pick(input, {
            invoice: row.invoice,
            client:
              billedParty(row, row.client === null ? undefined : { title: row.client })?.name ??
              null,
            amount: { minor: row.minor, currency: row.currency },
            paidOn: row.paidOn,
            receipt: row.receipt,
          }),
        ),
      );
      continue;
    }
    // Bank transactions may live in a list the owner kept before Kin made its own.
    const list =
      (yield* listDef(orgId, source.list)) ??
      (source.list === BANK_LIST ? yield* findBankList(orgId) : undefined);
    // A list the org doesn't keep has no entries that month: an empty table, not a missing one.
    if (list === undefined) {
      tables.set(input.name, []);
      continue;
    }
    if (list.id === (yield* findBankList(orgId))?.id) bankInputs.push(input.name);
    const listKeys = new Set(sensitiveKeys(list));
    if (
      list.sensitive ||
      Object.keys(input.columns).some(
        (column) =>
          AMOUNT_COLUMNS.has(column) ||
          (column.startsWith("field_") && listKeys.has(column.slice("field_".length))),
      )
    )
      sensitiveTables.add(input.name);
    const rows = yield* sql<{
      recordId: string;
      key: string;
      title: string;
      state: string;
      minor: number | null;
      currency: string | null;
      dateAt: number;
      dueAt: number | null;
      category: string | null;
      fieldsJson: string;
      client: string | null;
      clientFields: string | null;
      number: string | null;
      sensitive: number;
    }>`SELECT r.record_id AS "recordId", r.key, r.title, r.state, r.amount_minor AS minor,
        r.currency, ${moneyDay(sql)} AS "dateAt", r.due_at AS "dueAt", r.category,
        r.fields_json AS "fieldsJson", p.title AS client, p.fields_json AS "clientFields",
        n.number, ${sensitiveNow(sql)} AS sensitive
      FROM kin_records r
      LEFT JOIN kin_records p ON p.org_id = r.org_id AND p.record_id = r.party_id
      LEFT JOIN kin_issued_numbers n ON n.org_id = r.org_id AND n.record_id = r.record_id
      WHERE r.org_id = ${orgId} AND r.register_id = ${list.id} AND ${countedEntry(sql)}
        AND ${moneyDay(sql)} >= ${start} AND ${moneyDay(sql)} < ${end}
        ${input.states === undefined ? sql`` : sql`AND r.state IN ${sql.in([...input.states])}`}
      ORDER BY "dateAt", r.key LIMIT ${MAX_ROWS * 2}`;
    const inMonth = rows
      .filter((row) => dayIn(row.dateAt, zone).startsWith(month))
      .slice(0, MAX_ROWS);
    if (inMonth.some((row) => row.sensitive === 1)) sensitiveTables.add(input.name);
    if ("clientGstin" in input.columns) sensitiveTables.add(input.name);
    const matched =
      "matched" in input.columns
        ? yield* matchesOf(
            orgId,
            inMonth.map((row) => row.recordId),
            withheldTax === undefined ? "tax withheld on" : `${withheldTax} on`,
          )
        : new Map<string, string>();
    tables.set(
      input.name,
      inMonth.map((row) => {
        const own = parseFields(row.fieldsJson);
        const party = billedParty(
          { registerId: list.id, fieldsJson: row.fieldsJson },
          row.client === null
            ? undefined
            : { title: row.client, fieldsJson: row.clientFields ?? "{}" },
        );
        const amount = amountOf(row.minor, row.currency);
        const tax = cellOf(own, "tax");
        return pick(input, {
          clientGstin: clientTaxNumber ? (party?.taxNumber ?? null) : null,
          placeOfSupply: cellOf(own, "placeOfSupply") ?? party?.place ?? null,
          // Only what the entry holds: no tax, or another currency's, leaves it blank.
          taxable:
            amount !== null && isMoney(tax) && tax.currency === amount.currency
              ? { minor: amount.minor - tax.minor, currency: amount.currency }
              : null,
          matched: matched.get(row.recordId) ?? null,
          key: row.key,
          title: row.title,
          state: stateLabel(list, row.state),
          stateKey: row.state,
          amount,
          tax,
          date: dayIn(row.dateAt, zone),
          due: day(row.dueAt),
          client: party?.name ?? null,
          category: row.category,
          number: row.number ?? (cellOf(own, "number") as string | null),
          ...Object.fromEntries(
            Object.keys(input.columns)
              .filter((column) => column.startsWith("field_"))
              .map((column) => [column, cellOf(own, column.slice("field_".length))]),
          ),
        });
      }),
    );
  }

  const facts: Facts = (source, input) => {
    switch (source._tag) {
      case "entry": {
        if (entry === undefined) return undefined;
        switch (source.key) {
          case "key":
            return entry.key;
          case "title":
            return withoutOwnNumber(entry.title, [number, cellOf(fields, "number")]);
          case "state":
            return def === undefined ? entry.state : stateLabel(def, entry.state);
          case "amount":
            return paid ?? amountOf(entry.amountMinor, entry.currency);
          case "tax":
            return cellOf(fields, "tax");
          case "date":
            return day(entry.dateAt);
          case "due":
            return day(entry.dueAt);
          case "notes":
            return entry.notes === "" ? null : entry.notes;
          case "number":
            return number;
          default:
            return undefined;
        }
      }
      case "entryField":
        return source.field === "invoice" && invoiceNumber !== undefined
          ? invoiceNumber
          : entry === undefined
            ? undefined
            : cellOf(fields, source.field);
      case "client":
        if (billed === undefined) return undefined;
        switch (source.key) {
          case "name":
            return billed.name;
          case "address":
            return addressOverride ?? billed.address;
          case "gstin":
            return clientTaxNumber && (profile.country === "IN" || customerAccounts !== undefined)
              ? billed.taxNumber
              : null;
          case "placeOfSupply":
            return billed.place;
          default:
            return client === undefined ? undefined : cellOf(clientFields, source.key);
        }
      case "company": {
        if (source.key === "withheldTaxLabel")
          return withheldTax === undefined ? "Less tax withheld" : `Less ${withheldTax} deducted`;
        const [head, tail] = source.key.split(".");
        const value: unknown =
          head === "bank" && tail !== undefined
            ? Reflect.get(profile.bank ?? {}, tail)
            : head === "brand" && tail !== undefined
              ? Reflect.get(profile.brand, tail)
              : Reflect.get(profile, head!);
        return typeof value === "string" && value.length > 0 ? value : null;
      }
      case "logo":
        return logo === null ? null : logoPath(logo.extension);
      case "system":
        return source.key === "today"
          ? dayIn(now, zone)
          : source.key === "number"
            ? number
            : recipe.numbered && number === null;
      case "rows":
      case "payments":
      case "reimbursements":
      case "entryPayments":
        return tables.get(input.name);
    }
  };
  const fromSource = (source: Source | undefined, input: InputDecl): boolean => {
    switch (source?._tag) {
      case undefined:
      case "agent":
      case "system":
      case "logo":
        return false;
      case "entry":
        return entryLabelled || AMOUNT_COLUMNS.has(source.key);
      case "entryField":
        return entryLabelled || entryKeys.has(source.field);
      case "client":
        return (
          (client !== undefined && entrySensitive(client, clientDef)) ||
          (entryLabelled &&
            (billed?.fromClient === false ||
              (source.key === "address" && addressOverride !== null))) ||
          SENSITIVE_CLIENT.has(source.key) ||
          clientKeys.has(source.key)
        );
      case "company":
        return SENSITIVE_COMPANY.test(source.key);
      case "rows":
      case "payments":
      case "reimbursements":
      case "entryPayments":
        return sensitiveTables.has(input.name);
    }
  };
  const sensitive = (input: InputDecl) =>
    input.type === "money" ||
    Object.values(input.columns).includes("money") ||
    fromSource(sourceOf(input.from), input);
  return {
    facts,
    currency,
    sensitive,
    number,
    logo,
    tax: customerAccounts === undefined ? tax : { ...tax, customerAccounts },
    bankInputs,
  } satisfies Gathered;
});

/**
 * A title without the entry's own number at its start, as an import writes "QST/2026-27/008
 * Website build": the document shows the number on its own. The stored title stays as it is.
 */
const withoutOwnNumber = (title: string, numbers: ReadonlyArray<unknown>) => {
  for (const number of numbers) {
    if (typeof number !== "string" || number === "" || !title.startsWith(number)) continue;
    const rest = /^(?:\s*[·•|:–—-]\s*|\s+)(.*)$/s.exec(title.slice(number.length))?.[1]?.trim();
    if (rest !== undefined && rest !== "") return rest;
  }
  return title;
};

/**
 * An entry's live payments, oldest first, each with its receipt's number and how it settles the
 * entry: TDS the client deducted, an advance (received before `before`, its issue day, or set
 * against it from an advance's receipt), or money received.
 */
const entryPayments = Effect.fn("KinDocFacts.entryPayments")(function* (
  orgId: KinOrgId,
  entry: RecordRow,
  before: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    minor: number;
    currency: string;
    paidOn: string;
    note: string;
    originKey: string;
    withheld: number;
    receipt: string | null;
  }>`SELECT p.amount_minor AS minor, p.currency, p.paid_on AS "paidOn", p.note,
      p.origin_key AS "originKey", p.withheld,
      (SELECT n.number FROM kin_records r
        JOIN kin_issued_numbers n ON n.org_id = r.org_id AND n.record_id = r.record_id
        WHERE r.org_id = p.org_id AND r.register_id = 'receipts' AND r.state <> 'dropped'
          AND (r.origin_key LIKE 'receipt:%' OR r.origin_key LIKE 'bank-credit:%:left')
          AND json_extract(r.fields_json, '$.payment') = p.payment_id
        ORDER BY r.created_at DESC, r.record_id DESC LIMIT 1) AS receipt
    FROM kin_record_payments p
    WHERE p.org_id = ${orgId} AND p.record_id = ${entry.recordId} AND p.voided_at IS NULL
    ORDER BY p.paid_on, p.payment_id LIMIT 200`;
  const noted = yield* notedReceiptNumbers(
    orgId,
    rows.filter(fromImport).map((row) => row.note),
  );
  return rows.map((row) => ({
    receipt: row.receipt ?? (fromImport(row) ? noted.get(row.note) : undefined) ?? null,
    amount: { minor: row.minor, currency: row.currency },
    paidOn: row.paidOn,
    kind: row.originKey.startsWith("credit_note:")
      ? "credit_note"
      : row.withheld === 1
        ? "tds"
        : row.paidOn < before || row.originKey.startsWith("receipt:")
          ? "advance"
          : "received",
  }));
});

/** What each bank row became when the owner confirmed its statement, by the statement's entries. */
const matchesOf = Effect.fn("KinDocFacts.matches")(function* (
  orgId: KinOrgId,
  recordIds: ReadonlyArray<string>,
  withheldMatch: string,
) {
  if (recordIds.length === 0) return new Map<string, string>();
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string; action: string; target: string | null }>`
    SELECT e.bank_record_id AS id, e.action, t.key AS target
    FROM kin_bank_statement_entries e
    JOIN kin_bank_statements s ON s.org_id = e.org_id AND s.statement_id = e.statement_id
    LEFT JOIN kin_records t ON t.org_id = e.org_id AND t.record_id = e.target_record_id
    WHERE e.org_id = ${orgId} AND s.undone_at IS NULL AND e.action <> 'row'
      AND e.bank_record_id IN ${sql.in([...new Set(recordIds)])}
    ORDER BY e.bank_record_id, e.statement_id, e.seq`;
  const matched = new Map<string, Array<string>>();
  for (const row of rows) {
    const label = row.action === "tds" ? withheldMatch : (MATCHED_AS[row.action] ?? row.action);
    const said = [label, row.target].filter(Boolean).join(" ");
    matched.set(row.id, [...(matched.get(row.id) ?? []), said]);
  }
  return new Map([...matched].map(([id, said]) => [id, [...new Set(said)].join("; ")]));
});

/** Only the columns the input declares, so a row carries nothing else Kin stores. */
const pick = (input: InputDecl, row: Readonly<Record<string, Cell>>) =>
  Object.fromEntries(Object.keys(input.columns).map((column) => [column, row[column] ?? null]));

/**
 * Whether a job is confidential: any value it was given is, by where it came from. The recipe's
 * own `sensitive` can only raise it.
 */
export const jobSensitive = (
  recipe: Recipe,
  inputs: Readonly<Record<string, Value>>,
  gathered: Gathered,
) =>
  recipe.sensitive ||
  recipe.inputs.some((input) => {
    const value = inputs[input.name];
    return value !== null && value !== undefined && gathered.sensitive(input);
  });
