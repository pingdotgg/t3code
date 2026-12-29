// oxlint-disable effecttsgo/node-builtin-import -- writes what an agent leaves on the disk of a real machine.
/**
 * Who may report usage, for whom, and that nothing is kept without the org's opt-in. The last
 * part needs a PostgreSQL of its own, as TRD.md says under "Lock order", and is skipped without.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type CloudUser,
  epochSeconds,
  isoTime,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { startHost, startSecureCloud } from "../../apps/server/testkit/CabriCodeHost.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const USAGE_MIGRATION = "20261229160612";
/** Starting the production server and linking it takes seconds. */
const SLOW = 60_000;
const REPORT = "/v1/usage/report";

const today = () => isoTime(epochSeconds()).slice(0, 10);
const bucket = (overrides: object = {}) => ({
  bucketDate: today(),
  provider: "claude",
  model: "claude-opus-5-6",
  turnCount: 1,
  inputTokens: 10,
  outputTokens: 10,
  cacheReadTokens: 10,
  cacheWriteTokens: 10,
  estimatedCostUsdMicros: 10,
  ...overrides,
});
const optIn = (owner: CloudUser, usageReportingEnabled = true) =>
  done(owner.api("PATCH", `/v1/admin/orgs/${owner.orgId}/settings`, { usageReportingEnabled }));
/** A machine's own client, with the credential that linking gave it. */
const linkMachine = async ({ cloud }: Instance, who: CloudUser) => {
  const machine = makeMachine();
  const { environmentCredential } = await cloud.link(who, machine);
  const api = cloud.client({ authorization: `Bearer ${environmentCredential}` });
  return {
    environmentId: machine.environmentId,
    report: (input: object = {}) => api("POST", REPORT, { buckets: [bucket()], ...input }),
  };
};

describe("reporting usage", () => {
  let instance: Instance;
  let owner: CloudUser;
  let member: CloudUser;
  let outsider: CloudUser;
  let machine: Awaited<ReturnType<typeof linkMachine>>;
  const kept = () =>
    instance.rows("select org_id, user_id, environment_id from cabricode_usage_rollups");

  beforeAll(async () => {
    instance = await startInstance();
    const { cloud } = instance;
    owner = await cloud.signUp("Olive");
    member = await cloud.signUp("Mia");
    outsider = await cloud.signUp("Oscar");
    await cloud.join(owner, member, "member");
    machine = await linkMachine(instance, owner);
    for (const who of [owner, outsider]) await optIn(who);
  });
  afterAll(() => instance.cloud.stop());

  it("takes a machine's word for itself and its org's members, and for nobody else", async () => {
    const { cloud, root } = instance;
    const { orgId } = owner;
    const refused: Record<string, object> = {
      "another org": { orgId: outsider.orgId },
      "another machine": { environmentId: "another" },
      "an outsider": { buckets: [bucket(), bucket({ actorUserId: outsider.id })] },
      "nobody known": { buckets: [bucket({ actorUserId: "nobody" })] },
    };
    for (const [what, input] of Object.entries(refused)) {
      expect((await machine.report(input)).status, what).toBe(403);
    }
    await done(root.api("POST", `/v1/admin/users/${member.id}/ban`, {}));
    const byMember = { buckets: [bucket({ actorUserId: member.id })] };
    expect((await machine.report(byMember)).status, "a banned member").toBe(403);
    expect(await kept()).toEqual([]);

    await done(root.api("POST", `/v1/admin/users/${member.id}/unban`));
    member = await instance.signIn(member.email);
    const both = { orgId, environmentId: machine.environmentId };
    await done(machine.report({ ...both, buckets: [bucket(), ...byMember.buckets] }));
    const row = { org_id: orgId, environment_id: machine.environmentId };
    expect(await kept()).toHaveLength(2);
    expect(await kept()).toEqual(
      expect.arrayContaining([
        { ...row, user_id: owner.id },
        { ...row, user_id: member.id },
      ]),
    );
    expect((await cloud.client()("POST", REPORT, { buckets: [bucket()] })).status).toBe(401);
  });

  it("takes a member's session for their own usage alone, and no API key", async () => {
    const { cloud } = instance;
    const input = { orgId: owner.orgId, environmentId: "laptop", buckets: [bucket()] };
    expect((await done(member.api("POST", REPORT, input))).json).toEqual({
      accepted: 1,
      reportingEnabled: true,
    });
    expect(await kept()).toContainEqual({
      org_id: owner.orgId,
      user_id: member.id,
      environment_id: "laptop",
    });
    const before = await kept();
    expect((await outsider.api("POST", REPORT, input)).status).toBe(404);
    const forOwner = { ...input, buckets: [bucket({ actorUserId: owner.id })] };
    expect((await member.api("POST", REPORT, forOwner)).status).toBe(403);
    for (const missing of ["orgId", "environmentId"]) {
      const reply = await member.api("POST", REPORT, { ...input, [missing]: undefined });
      expect(reply.status, missing).toBe(400);
    }
    const { key } = (await done(member.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    const viaKey = cloud.client({ authorization: `Bearer ${key}` });
    expect((await viaKey("POST", REPORT, input)).status).toBe(403);
    expect(await kept()).toEqual(before);
  });

  it("is refused while the org is suspended, and once the machine is unlinked", async () => {
    const { root } = instance;
    const input = { orgId: owner.orgId, environmentId: "laptop", buckets: [bucket()] };
    const before = await kept();
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    expect((await machine.report()).status).toBe(401);
    expect((await member.api("POST", REPORT, input)).status).toBe(404);
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    await done(machine.report());
    await done(owner.api("DELETE", `/v1/admin/environments/${machine.environmentId}`));
    expect((await machine.report()).status).toBe(401);
    // What it used stays on record.
    expect(await kept()).toEqual(before);
  });

  it("keeps nothing of an org that did not opt in, or no longer does", async () => {
    const other = await linkMachine(instance, outsider);
    await optIn(outsider, false);
    const own = { orgId: outsider.orgId, environmentId: "laptop", buckets: [bucket()] };
    for (const reply of [other.report(), outsider.api("POST", REPORT, own)]) {
      expect((await done(reply)).json).toEqual({ accepted: 0, reportingEnabled: false });
    }
    expect((await kept()).filter(({ org_id }) => org_id === outsider.orgId)).toEqual([]);
  });
});

describe("the seats of an org, a page at a time", () => {
  const PEOPLE = 65;
  const SEATS = "/v1/admin/analytics/seats";
  interface Seat {
    readonly email: string;
    readonly name: string;
    readonly active: boolean;
    readonly estimatedCostUsdMicros: number;
    readonly lastActiveDate: string | null;
  }
  let instance: Instance;
  let owner: CloudUser;
  const page = async (query: string) =>
    (await done(owner.api("GET", `${SEATS}?${query}`))).json as {
      readonly items: ReadonlyArray<Seat>;
      readonly nextCursor: string | null;
    };
  /** Follows the cursors to the end. */
  const pages = async (query: string) => {
    const read = [await page(query)];
    for (let next = read[0]!.nextCursor; next !== null; next = read.at(-1)!.nextCursor) {
      expect(read.length).toBeLessThan(20);
      read.push(await page(`${query}&cursor=${encodeURIComponent(next)}`));
    }
    return read.map(({ items }) => items);
  };

  beforeAll(async () => {
    instance = await startInstance();
    const { cloud } = instance;
    owner = await cloud.signUp("Olive");
    await cloud.signUp("Oscar");
    // Ten at a time spend the same, so that pages end in the middle of a tie; the last 25 nothing.
    await cloud.db.execute(`
      insert into "user" (id, name, email, email_verified)
      select 'seat-' || n, 'Person ' || n, 'p' || lpad(n::text, 3, '0') || '@example.com', true
      from generate_series(1, ${PEOPLE}) n`);
    await cloud.db.execute(`
      insert into member (id, organization_id, user_id, role, created_at)
      select 'seat-' || n, '${owner.orgId}', 'seat-' || n, 'member', now()
      from generate_series(1, ${PEOPLE}) n`);
    await cloud.db.execute(`
      insert into cabricode_usage_rollups
        (org_id, environment_id, user_id, bucket_date, provider, model, turn_count, estimated_cost_usd_micros)
      select '${owner.orgId}', 'laptop', 'seat-' || n, '${today()}', 'claude', 'm', 1, (n / 10 + 1) * 100
      from generate_series(1, 40) n`);
  });
  afterAll(() => instance.cloud.stop());

  it("shows everyone once, in the order of the summary, whatever the size of a page", async () => {
    const { members } = (await done(owner.api("GET", "/v1/admin/analytics/summary?days=7"))).json;
    expect(members).toHaveLength(PEOPLE + 1);
    for (const [query, sizes] of [
      ["days=7", [50, 16]],
      ["days=7&limit=7", [7, 7, 7, 7, 7, 7, 7, 7, 7, 3]],
      ["days=7&limit=66", [66]],
      ["days=7&limit=200", [66]],
    ] as const) {
      const read = await pages(`${query}&orgId=${owner.orgId}`);
      expect(
        read.map((items) => items.length),
        query,
      ).toEqual(sizes);
      expect(read.flat(), query).toEqual(members);
    }
  });

  it("finds people by a part of their name or email address, on every page", async () => {
    const found = (await pages("query=PERSON%201&limit=4")).flat();
    expect(found.map(({ name }) => name).toSorted()).toEqual(
      [1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((n) => `Person ${n}`),
    );
    expect((await page("query=p065%40example")).items).toMatchObject([
      { name: "Person 65", active: false, estimatedCostUsdMicros: 0, lastActiveDate: null },
    ]);
    // Neither is a pattern, and someone of another org is not there to be found.
    for (const query of ["%", "_", "Oscar"]) {
      expect((await page(`query=${encodeURIComponent(query)}`)).items).toEqual([]);
    }
    const dormant = (await pages("status=dormant&limit=10")).flat();
    expect(dormant).toHaveLength(PEOPLE - 40 + 1);
    expect((await pages("status=active&limit=10")).flat()).toHaveLength(40);
    expect(dormant.some(({ active }) => active)).toBe(false);
  });

  it("refuses what is no page", async () => {
    for (const query of ["limit=0", "limit=201", "cursor=nonsense", "days=8", "status=other"]) {
      expect((await owner.api("GET", `${SEATS}?${query}`)).status, query).toBe(400);
    }
  });
});

it(
  "is what a real machine counted in its transcripts, without a word of them",
  async () => {
    const secure = await startSecureCloud();
    try {
      const { cloud } = secure;
      const owner = await cloud.signUp("Olive");
      await optIn(owner);
      const host = await startHost(secure);
      const home = NodePath.dirname(host.workspace);
      const project = NodePath.join(home, ".claude/projects/-secret-app");
      await NodeFSP.mkdir(project, { recursive: true });
      const answer = {
        type: "assistant",
        timestamp: isoTime(epochSeconds()),
        requestId: "req_1",
        sessionId: "secret-session",
        cwd: "/secret/app",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          content: [{ type: "text", text: "secret answer" }],
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 30,
            output_tokens: 40,
          },
        },
      };
      await NodeFSP.writeFile(
        NodePath.join(project, "secret.jsonl"),
        `${JSON.stringify(answer)}\n`,
      );
      // Whoever sits at the machine lets it read an agent's history, or there is nothing to report.
      const claudeAgent = { driver: "claudeAgent", usageAccess: "allowed" };
      await host.goOffline();
      await NodeFSP.writeFile(
        NodePath.join(home, "data/userdata/settings.json"),
        JSON.stringify({ providerInstances: { claudeAgent } }),
      );
      await host.start();
      await host.link(owner);
      const kept = async () =>
        (
          (await cloud.db.execute("select * from cabricode_usage_rollups")) as {
            rows: Array<Record<string, unknown>>;
          }
        ).rows;
      await expect.poll(kept, { timeout: 10_000, interval: 100 }).toHaveLength(1);
      const [row] = await kept();
      expect(row).toMatchObject({
        org_id: owner.orgId,
        user_id: owner.id,
        environment_id: host.environmentId,
        provider: "claude",
        model: "claude-opus-5-6",
        turn_count: 1,
      });
      expect(
        ["input", "cache_write", "cache_read", "output"].map((name) =>
          Number(row![`${name}_tokens`]),
        ),
      ).toEqual([10, 20, 30, 40]);
      expect(JSON.stringify(row)).not.toContain("secret");
      await host.goOffline();
    } finally {
      await secure.stop();
    }
  },
  SLOW,
);

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, USAGE_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_org_settings (org_id, usage_reporting_enabled) values ('o1', true);
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (changes: Record<string, string> = {}) => {
      const row = {
        org_id: "'o1'",
        user_id: "'u1'",
        environment_id: "'gone'",
        bucket_date: "'2026-12-29'",
        provider: "'claude'",
        model: "'opus'",
        input_tokens: "9007199254740991",
        ...changes,
      };
      return `insert into cabricode_usage_rollups (${Object.keys(row).join()}) values (${Object.values(row).join()})`;
    };
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      expect(await rows("select usage_reporting_enabled from cabricode_org_settings")).toEqual([
        { usage_reporting_enabled: true },
      ]);
      await db.execute(insert());
      for (const bad of [
        {},
        { bucket_date: "'yesterday'" },
        { model: "'other'", input_tokens: "-1" },
        { model: "'other'", turn_count: "-1" },
        { model: "'other'", estimated_cost_usd_micros: "-1" },
        { org_id: "'o2'" },
      ]) {
        await expect(db.execute(insert(bad)), JSON.stringify(bad)).rejects.toThrow();
      }
      await db.execute(`delete from "user" where id = 'u1'`);
      expect(await rows("select * from cabricode_usage_rollups")).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("adds up to the largest of many reports at once, while people join and leave", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const instance = await startInstance({}, database.db);
    const { cloud, root, rows } = instance;
    const owner = await cloud.signUp("Olive");
    await optIn(owner);
    const people: Array<CloudUser> = [];
    for (const name of ["Mia", "Max", "Moe"]) {
      const who = await cloud.signUp(name);
      await cloud.join(owner, who, "member");
      people.push(who);
    }
    const leaver = people[2]!;
    const machine = await linkMachine(instance, owner);
    const models = Array.from({ length: 20 }, (_, index) => `model-${index}`);
    const statuses = await Promise.all([
      ...Array.from({ length: 50 }, async (_, sent) => {
        const buckets = models.flatMap((model) =>
          people.slice(0, 2).map((who) =>
            bucket({
              model,
              actorUserId: who.id,
              turnCount: sent + 1,
              inputTokens: 1_000 - sent,
            }),
          ),
        );
        // Each in an order of its own, as two scans of one machine may have.
        return (await machine.report({ buckets: sent % 2 ? buckets : buckets.toReversed() }))
          .status;
      }),
      ...people.map(async (who) => {
        const input = { orgId: owner.orgId, environmentId: "laptop", buckets: [bucket()] };
        return (await who.api("POST", REPORT, input)).status;
      }),
      root.api("DELETE", `/v1/admin/users/${leaver.id}`).then(({ status }) => status),
      optIn(owner).then(({ status }) => status),
      root.api("GET", "/v1/admin/analytics/summary").then(({ status }) => status),
    ]);
    // The one who is being deleted may be too late.
    expect(statuses.filter((status) => status >= 300 && status !== 404 && status !== 401)).toEqual(
      [],
    );
    expect(
      await rows(
        `select count(*)::int as rows, min(turn_count) as fewest, max(turn_count) as most,
           min(input_tokens)::int as tokens
         from cabricode_usage_rollups where environment_id = '${machine.environmentId}'`,
      ),
    ).toEqual([{ rows: 40, fewest: 50, most: 50, tokens: 1_000 }]);
    expect(
      await rows(`select * from cabricode_usage_rollups where user_id = '${leaver.id}'`),
    ).toEqual([]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
