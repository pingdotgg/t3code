import "../chat/KinChatService.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as KinRecords from "./KinRecords.ts";
import { sheetCells } from "../gendocs/tables.ts";
import { recentMoney } from "./moneyAnswers.ts";
import * as OwnerClients from "./ownerClients.ts";
import * as OwnerMoney from "./ownerMoney.ts";
import * as OwnerWork from "./ownerWork.ts";
import { iso, owedInvoices } from "./recordRows.ts";
import { presetList } from "./registers.ts";
import { ensureBankList } from "./statements/bankList.ts";

// Money's lists as the phone reads them: their counts, clients and days agree with Money's own.
// Invented company, people and amounts only.
const orgId = KinOrgId.make("fixture");
const ownerId = KinPersonId.make("owner");
const owner = { _tag: "person" as const, orgId, personId: ownerId };
const layer = Layer.mergeAll(
  KinRecords.layer,
  Layer.mock(KinIdentity)({
    owner,
    isAgentThread: () => true,
    isLeadThread: () => true,
  }),
).pipe(
  Layer.provideMerge(KinEventQueue.layer),
  Layer.provideMerge(KinPersistence.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "kin-money-lists-" })),
  Layer.provideMerge(NodeServices.layer),
);
const now = Date.parse("2026-11-12T06:00:00Z");
const DAY = 86_400_000;

const seed = (zone: string, at = now) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(at);
    yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Invented', '2026-11-01T00:00:00Z')`;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, sees_money)
      VALUES (${ownerId}, ${orgId}, 'owner', 'Owner', '', 1)`;
    yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, ${zone}, '08:00', '18:00', '02:00',
      0, 1, '09:00', '{}') ON CONFLICT (org_id) DO UPDATE SET time_zone = ${zone}`;
    return sql;
  });
const clients = (sql: SqlClient.SqlClient) =>
  sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in, created_at)
    VALUES (${orgId}, 'clients', 'Clients', 'C', 1, 0) ON CONFLICT DO NOTHING`;

describe("Money's lists", () => {
  it.effect("each client's owed and overdue come from the same clients, the rest counted", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* clients(sql);
      yield* sql`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<51)
        INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
          created_by_kind,origin_key,created_at,updated_at,confirmed)
        SELECT ${orgId}, printf('c%03d',x), 'clients', 'C-'||x, 'Invented client '||x, 'person',
          ${ownerId}, 'system', 'client-'||x, 0, 0, 1 FROM n`;
      // One overdue invoice each; the 51st client also has two not yet due, so it leads by count
      // while its overdue one sorts last among 51 equal overdue groups.
      yield* sql`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<53)
        INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
          created_by_kind,origin_key,created_at,updated_at,confirmed,state,party_id,amount_minor,
          currency,due_at)
        SELECT ${orgId}, 'i'||x, 'invoices', 'INV-'||x, 'Invented invoice '||x, 'person', ${ownerId},
          'system', 'invoice-'||x, 0, 0, 1, 'waiting', printf('c%03d', min(x,51)), 10000, 'INR',
          CASE WHEN x <= 51 THEN 1000 ELSE ${now + DAY} END FROM n`;
      const page = yield* OwnerWork.list([owner], {
        orgId,
        list: "invoices",
        partyTotals: true,
      });
      const shown = page.parties ?? [];
      for (const one of shown) {
        const id = `c${one.party!.key.slice(2).padStart(3, "0")}`;
        const overdue = (yield* owedInvoices({ orgId, now, partyId: id })).filter(
          (row) => row.overdue,
        );
        assert.deepStrictEqual(
          one.overdue,
          overdue.map((row) => row.balance),
          one.party!.key,
        );
      }
      assert.deepStrictEqual(
        [shown.length, shown[0]?.party?.key, page.partiesOmitted],
        [50, "C-51", 1],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the Overdue tab counts what Money's overdue lists: issued invoices only", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,due_at)
        VALUES (${orgId},'issued','invoices','INV-1','Invented issued invoice','person',${ownerId},
          'system','issued',0,0,1,'waiting',10000,'INR',1000),
        (${orgId},'draft','invoices','INV-2','Invented draft invoice','person',${ownerId},'system',
          'draft',0,0,1,'open',10000,'INR',1000)`;
      const page = yield* OwnerWork.list([owner], {
        orgId,
        list: "invoices",
        states: ["waiting"],
        late: true,
        kept: true,
        stateCounts: true,
      });
      const overdue = (yield* owedInvoices({ orgId, now })).filter((row) => row.overdue);
      assert.deepStrictEqual([overdue.length, page.total, page.stateCounts?.late], [1, 1, 1]);
      // The draft's row isn't late either: a draft is owed by nobody.
      const all = yield* OwnerWork.list([owner], { orgId, list: "invoices" });
      assert.deepStrictEqual(
        all.records.map((row) => [row.key, row.late]),
        [
          ["INV-1", true],
          ["INV-2", false],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an invoice due by its client's terms is late in its row, which gives that day", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* clients(sql);
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,fields_json)
        VALUES (${orgId}, 'client-a', 'clients', 'C-1', 'Invented client', 'person', ${ownerId},
          'system', 'client-a', 0, 0, 1, '{"terms":"Net 15"}')`;
      const issued = now - 20 * DAY;
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,
        party_id,date_at)
        VALUES (${orgId},'terms','invoices','INV-1','Invented invoice','person',${ownerId},'system',
          'terms',${issued},${issued},1,'waiting',10000,'INR','client-a',${issued})`;
      const canon = (yield* owedInvoices({ orgId, now })).find((row) => row.key === "INV-1");
      const page = yield* OwnerWork.list([owner], {
        orgId,
        list: "invoices",
        states: ["waiting"],
        late: true,
        kept: true,
        invoiceDays: true,
      });
      assert.deepStrictEqual(
        [page.total, page.records[0]?.late, page.records[0]?.dueAt, page.days],
        [1, true, null, [{ key: "INV-1", dueAt: iso(canon!.dueAt!) }]],
      );
      // Asked nothing, the page carries no days: what an agent reads doesn't grow.
      const plain = yield* OwnerWork.list([owner], { orgId, list: "invoices" });
      assert.strictEqual(plain.days, undefined);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a paid invoice's day is when it was paid, not when that was recorded", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency)
        VALUES (${orgId},'paid','invoices','INV-1','Invented billed work','person',${ownerId},'system',
          'paid',${now},${now},1,'waiting',10000,'INR')`;
      const records = yield* KinRecords.KinRecords;
      yield* records.pay(
        orgId,
        { actor: { _tag: "person", personId: ownerId }, via: "owner" },
        "INV-1",
        {
          amount: { minor: 10000, currency: "INR" },
          paidOn: "2026-11-03",
          originKey: "invented-paid",
        },
      );
      const page = yield* OwnerWork.list([owner], { orgId, list: "invoices", invoiceDays: true });
      assert.deepStrictEqual(
        [page.records[0]?.state, page.records[0]?.closedAt, page.days],
        ["done", "2026-11-12T06:00:00.000Z", [{ key: "INV-1", paidOn: "2026-11-03" }]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the expense month is the company's, from its own midnight on a 25-hour day", () =>
    Effect.gen(function* () {
      // New York's November 1, 2026 has 25 hours; at 00:30 it is already November there.
      const sql = yield* seed("America/New_York", Date.parse("2026-11-03T06:00:00Z"));
      yield* presetList(orgId, "expenses", now);
      const early = Date.parse("2026-11-01T04:30:00Z");
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,date_at)
        VALUES (${orgId},'early','expenses','EXP-1','Invented midnight expense','person',${ownerId},
          'system','early',${early},${early},1,'done',10000,'INR',${early})`;
      const page = yield* OwnerWork.list([owner], {
        orgId,
        list: "expenses",
        states: ["done"],
        kept: true,
        spentFrom: "2026-11-01",
        spentTo: "2026-11-30",
        stateCounts: true,
      });
      const home = yield* OwnerMoney.money([owner], { orgId });
      assert.deepStrictEqual(
        [home.thisMonth, home.spent.thisMonth.total, page.stateCounts?.month],
        ["2026-11", [{ minor: 10000, currency: "INR" }], "2026-11"],
      );
      assert.deepStrictEqual([page.stateCounts?.thisMonth, page.total], [1, 1]);
    }).pipe(Effect.provide(layer)),
  );
});

// The re-check's probes (recheck-money-lists.md), one per finding.
describe("Money's lists, second review", () => {
  it.effect("invoices with no client are their own bucket, never an omitted client", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* clients(sql);
      yield* sql`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<50)
        INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
          created_by_kind,origin_key,created_at,updated_at,confirmed)
        SELECT ${orgId}, printf('c%03d',x), 'clients', 'C-'||x, 'Invented client '||x, 'person',
          ${ownerId}, 'system', 'client-'||x, 0, 0, 1 FROM n`;
      yield* sql`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<101)
        INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
          created_by_kind,origin_key,created_at,updated_at,confirmed,state,party_id,amount_minor,
          currency,due_at)
        SELECT ${orgId}, 'i'||x, 'invoices', 'INV-'||x, 'Invented invoice '||x, 'person', ${ownerId},
          'system', 'invoice-'||x, 0, 0, 1, 'waiting',
          CASE WHEN x=101 THEN NULL ELSE printf('c%03d',((x-1)%50)+1) END, 10000, 'INR', 1000 FROM n`;
      const page = yield* OwnerWork.list([owner], { orgId, list: "invoices", partyTotals: true });
      assert.deepStrictEqual(
        [page.parties?.filter((group) => group.party !== null).length, page.partiesOmitted ?? 0],
        [50, 0],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("late false is the complement of late true for invoices", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* clients(sql);
      const issued = now - 20 * DAY;
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,fields_json)
        VALUES (${orgId},'client','clients','C-1','Invented client','person',${ownerId},
          'system','client',0,0,1,'{"terms":"Net 15"}')`;
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
         created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,party_id,date_at,due_at)
        VALUES (${orgId},'issued','invoices','INV-1','Invented issued','person',${ownerId},
          'system','issued',0,0,1,'waiting',10000,'INR','client',${issued},NULL),
          (${orgId},'draft','invoices','INV-2','Invented draft','person',${ownerId},
          'system','draft',0,0,1,'open',10000,'INR','client',NULL,1000)`;
      const records = yield* KinRecords.KinRecords;
      const query = (late: boolean) =>
        records.query(orgId, { list: "invoices", late, at: now, invoiceDue: "terms" });
      const yes = yield* query(true);
      const no = yield* query(false);
      assert.deepStrictEqual(
        [yes.rows.map((row) => row.key), no.rows.map((row) => row.key)],
        [["INV-1"], ["INV-2"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a teammate does not get the due day derived from owner-level client terms", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* clients(sql);
      const member = { _tag: "person" as const, orgId, personId: KinPersonId.make("member") };
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, sees_money, sees_clients)
        VALUES (${member.personId}, ${orgId}, 'member', 'Member', '', 1, 1)`;
      const issued = now - 20 * DAY;
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,fields_json)
        VALUES (${orgId},'client','clients','C-1','Invented client','person',${ownerId},
          'system','client',0,0,1,'{"terms":"Net 15"}')`;
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
         created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,party_id,date_at,team_shared)
        VALUES (${orgId},'issued','invoices','INV-1','Invented issued','person',${ownerId},
          'system','issued',${issued},${issued},1,'waiting',10000,'INR','client',${issued},1)`;
      const client = yield* OwnerClients.party([member], { orgId, key: "C-1" });
      const page = yield* OwnerWork.list([member], { orgId, list: "invoices", invoiceDays: true });
      assert.deepStrictEqual(
        [
          client.party.terms,
          page.records.map((row) => [row.key, row.dateAt, row.late ?? false]),
          page.days,
        ],
        [null, [["INV-1", iso(issued), false]], undefined],
      );
      // The owner, who reads the terms, keeps the day they give.
      const owners = yield* OwnerWork.list([owner], { orgId, list: "invoices", invoiceDays: true });
      assert.deepStrictEqual(
        owners.days?.map((one) => one.dueAt),
        [iso(issued + 15 * DAY)],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an invoice settled only by a credit note is credited, with no payment day", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      yield* presetList(orgId, "invoices", now);
      yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
        created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency)
        VALUES (${orgId},'invoice','invoices','INV-1','Invented invoice','person',${ownerId},'system',
        'invoice',${now},${now},1,'waiting',10000,'INR')`;
      const records = yield* KinRecords.KinRecords;
      yield* records.pay(
        orgId,
        { actor: { _tag: "person", personId: ownerId }, via: "owner", creditNote: true },
        "INV-1",
        {
          amount: { minor: 10000, currency: "INR" },
          paidOn: "2026-11-03",
          originKey: "credit_note:invented",
          withheld: true,
        },
      );
      const page = yield* OwnerWork.list([owner], { orgId, list: "invoices", invoiceDays: true });
      assert.deepStrictEqual(
        [page.records[0]?.state, page.days],
        ["done", [{ key: "INV-1", credited: true }]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a bank row's way is one rule in Recent and in the list's totals", () =>
    Effect.gen(function* () {
      const sql = yield* seed("Asia/Kolkata");
      const bank = yield* ensureBankList(orgId, now);
      const fixtures = [
        ["debit", "Money out", 10000],
        ["credit", "Money in", 20000],
        ["unknown", "Unlisted", 30000],
        ["reversal", "credit", 10000],
      ] as const;
      for (const [name, direction, amount] of fixtures)
        yield* sql`INSERT INTO kin_records (org_id,record_id,register_id,key,title,owner_kind,owner_id,
          created_by_kind,origin_key,created_at,updated_at,confirmed,state,amount_minor,currency,fields_json)
          VALUES (${orgId},${name},${bank.id},${"BNK-" + name},${name},'person',${ownerId},'system',
          ${name},${now},${now},1,'done',${amount},'INR',${JSON.stringify({ direction })})`;
      const recent = yield* recentMoney(orgId, bank, now);
      assert.deepStrictEqual(
        fixtures.map(([name]) => {
          const row = recent.find((one) => one.title === name);
          return [row?.money.minor, row !== undefined && "direction" in row ? row.direction : null];
        }),
        [
          [-10000, "debit"],
          [20000, "credit"],
          [30000, "unknown"],
          [10000, "credit"],
        ],
      );
      const records = yield* KinRecords.KinRecords;
      const sums = yield* records.totals(orgId, { list: bank.id, at: now });
      assert.deepStrictEqual(
        [sums.moneyIn, sums.moneyOut, sums.net].map((total) => total?.[0]?.minor),
        [30000, 10000, 20000],
      );
    }).pipe(Effect.provide(layer)),
  );

  it("the accountant's bank sheet totals each way once, and leaves the unknown out", () => {
    const rows = ["Money out", "debit", "Unlisted", "credit"].map((field_direction) => ({
      field_direction,
      amount: { minor: 10000, currency: "INR" },
    }));
    const cells = sheetCells(
      rows,
      {
        name: "Bank transactions",
        input: "bank",
        file: "bank.csv",
        columns: [
          { header: "Direction", field: "field_direction" },
          { header: "Amount", field: "amount" },
        ],
        totalsBy: "field_direction",
      },
      true,
    );
    assert.deepStrictEqual(cells.slice(5), [
      [{ text: "Total credit" }, { number: "100.00", currency: "INR" }],
      [{ text: "Total debit" }, { number: "200.00", currency: "INR" }],
    ]);
  });
});
