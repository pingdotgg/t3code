/**
 * What PGlite cannot show, because its one connection never waits for a lock. Needs a server of
 * its own, which TRD.md says how to start, and is skipped without one.
 */
import { type CloudUser, type Machine, makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as EnvironmentGrants from "../../apps/cloud/src/environments/EnvironmentGrants.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const TEAMS_MIGRATION = "20261229142538";
/** More than the 20 connections of the server, so that some wait for one as well. */
const WORKERS = 24;
const OPERATIONS_EACH = 51;

type Database = Awaited<ReturnType<typeof createDatabase>>;
const rowsOf =
  ({ db }: Pick<Database, "db">) =>
  async (query: string) =>
    ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use to the same schema", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, TEAMS_MIGRATION),
    ]);
    const rows = rowsOf(used);
    expect(await rows("select to_regclass('cabricode_teams') as teams")).toEqual([{ teams: null }]);
    await used.db.execute(`
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into member (id, organization_id, user_id, role, created_at) values ('m1', 'o1', 'u1', 'owner', now());
      insert into cabricode_environment_grants (org_id, environment_id, subject_type, subject_id, access_level)
        values ('o1', 'e1', 'user', 'u1', 'operate'), ('o1', 'e1', 'role', 'member', 'connect');
      insert into cabricode_environment_links (org_id, owner_user_id, environment_id, environment_label,
          environment_public_key, endpoint_key, http_base_url, ws_base_url, provider_kind, managed_tunnels_enabled)
        values ('o1', 'u1', 'e1', 'Box', 'pem', 'key', 'https://key.test/', 'wss://key.test/ws', 'cabricode_tunnel', true);
    `);
    const grants = "select * from cabricode_environment_grants order by id";
    const before = await rows(grants);
    expect(before).toHaveLength(2);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    // The server does this each time it starts.
    await used.upgrade();
    expect(await rows(grants)).toEqual(before);
    expect(
      await rows(
        "select ownership_mode, host_subject_user_id, last_heartbeat_at from cabricode_environment_links",
      ),
    ).toEqual([
      { ownership_mode: "personal", host_subject_user_id: null, last_heartbeat_at: null },
    ]);
    await expect(
      used.db.execute("update cabricode_environment_links set ownership_mode = 'shared'"),
    ).rejects.toThrow();

    const schemaOf = async (database: Database) => ({
      columns: await rowsOf(database)(
        `select table_name, column_name, data_type, is_nullable, column_default
         from information_schema.columns where table_schema = 'public' order by 1, 2`,
      ),
      constraints: await rowsOf(database)(
        `select conrelid::regclass::text as table, conname, pg_get_constraintdef(oid) as definition
         from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2`,
      ),
      indexes: await rowsOf(database)(
        "select indexname, indexdef from pg_indexes where schemaname = 'public' order by 1",
      ),
    });
    const upgraded = await schemaOf(used);
    expect(upgraded).toEqual(await schemaOf(fresh));
    expect(upgraded.indexes.map(({ indexname }) => indexname)).toContain(
      "cabricode_teams_org_slug_uidx",
    );
    // Teams go with their org, and members with their team.
    await used.db.execute(`
      insert into cabricode_teams (id, org_id, name, slug)
        values ('00000000-0000-4000-8000-000000000001', 'o1', 'Web', 'web');
      insert into cabricode_team_members (team_id, user_id)
        values ('00000000-0000-4000-8000-000000000001', 'u1');
      delete from cabricode_teams;
    `);
    expect(await rows("select * from cabricode_team_members")).toEqual([]);
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("never deadlocks while teams, grants, memberships and owners change at once", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const instance = await startInstance({}, database.db);
    const { cloud, root, rows } = instance;
    const owner = await cloud.signUp("Olive");
    const { orgId } = owner;
    const newMember = async (name: string, role: string) => {
      const who = await cloud.signUp(name);
      await cloud.join(owner, who, role);
      await done(who.api("PUT", "/v1/account/active-org", { organizationId: orgId }));
      return who;
    };
    const admins = [await newMember("Adam", "admin"), await newMember("Abby", "admin")];
    const people: Array<CloudUser> = [];
    for (const name of ["Mia", "Max", "Moe", "Meg", "Mac"]) {
      people.push(await newMember(name, "member"));
    }
    const lenders: ReadonlyArray<readonly [CloudUser, Machine]> = [
      [owner, makeMachine()],
      [admins[0]!, makeMachine()],
      [admins[1]!, makeMachine()],
    ];
    for (const [who, machine] of lenders) await cloud.link(who, machine);

    const org = `/v1/admin/orgs/${orgId}`;
    let seed = 14;
    /** The same choices each time; how they interleave is up to the database. */
    const pick = <A>(items: ReadonlyArray<A>): A => {
      seed = (seed * 48_271) % 2_147_483_647;
      return items[seed % items.length]!;
    };
    /** Skips what leaves the others nothing to work on, most of the time. */
    const mostly = () => pick([true, true, true, true, true, false]);
    const managers = [owner, ...admins, root];
    const someId = async (query: string): Promise<string> =>
      pick(await rows(query))?.id ?? "00000000-0000-4000-8000-000000000000";
    const someTeam = () => someId(`select id from cabricode_teams where org_id = '${orgId}'`);
    const someTeamMember = async () => {
      const row = pick(await rows("select team_id, user_id from cabricode_team_members"));
      return `${org}/teams/${row?.team_id ?? (await someTeam())}/members/${row?.user_id ?? "none"}`;
    };
    const someGrant = async () =>
      pick(
        await rows(
          "select id, environment_id from cabricode_environment_grants where revoked_at is null",
        ),
      ) ?? { id: "none", environment_id: lenders[0]![1].environmentId };
    const membership = async (who: CloudUser) =>
      `${org}/members/${await someId(`select id from member where organization_id = '${orgId}' and user_id = '${who.id}'`)}`;
    const grantTo = async (subjectType: string, subjectId: string) =>
      pick(managers).api("POST", `${org}/environments/${pick(lenders)[1].environmentId}/grants`, {
        subjectType,
        subjectId,
        accessLevel: pick(["connect", "operate", "admin"]),
      });
    let guests = 0;

    type Reply = { readonly status: number; readonly text: string };
    const operations: Record<string, () => Promise<Reply | void>> = {
      createTeam: () =>
        pick(managers).api("POST", `${org}/teams`, { name: `Team ${pick([1, 2, 3, 4])}` }),
      renameTeam: async () =>
        pick(managers).api("PATCH", `${org}/teams/${await someTeam()}`, {
          slug: `team-${pick([1, 2, 3, 4])}`,
        }),
      deleteTeam: async () => {
        if (mostly()) return;
        return pick(managers).api("DELETE", `${org}/teams/${await someTeam()}`);
      },
      addToTeam: async () =>
        pick(managers).api("POST", `${org}/teams/${await someTeam()}/members`, {
          userId: pick([...people, ...admins]).id,
        }),
      changeTeamRole: async () =>
        pick(managers).api("PATCH", await someTeamMember(), { role: pick(["lead", "member"]) }),
      removeFromTeam: async () => pick(managers).api("DELETE", await someTeamMember()),
      grantToTeam: async () => grantTo("team", await someTeam()),
      grantToUser: () => grantTo("user", pick(people).id),
      grantToRole: () => grantTo("role", pick(["member", "viewer"])),
      revokeGrant: async () => {
        const { id, environment_id } = await someGrant();
        return pick(managers).api("DELETE", `${org}/environments/${environment_id}/grants/${id}`);
      },
      expireGrants: async () => {
        await cloud.db.execute(
          `update cabricode_environment_grants set expires_at = now() where id::text = '${(await someGrant()).id}'`,
        );
        await cloud.run(
          EnvironmentGrants.EnvironmentGrants.pipe(
            Effect.flatMap(({ sweepExpiredGrants }) => sweepExpiredGrants),
          ),
        );
      },
      changeOrgRole: async () =>
        pick(managers).api("PATCH", `${await membership(pick(people))}/role`, {
          role: pick(["member", "viewer"]),
        }),
      leaveAndReturn: async () => {
        const who = pick(people);
        const removed = await pick(managers).api("DELETE", await membership(who));
        // A ban ended their session. Refused while the org is suspended, or if they are back already.
        await instance
          .signIn(who.email)
          .then((again) => cloud.join(owner, again, "member"))
          .catch(() => undefined);
        return removed;
      },
      banAndUnban: async () => {
        const path = `/v1/admin/users/${pick(people).id}`;
        const banned = await root.api("POST", `${path}/ban`, {});
        await root.api("POST", `${path}/unban`);
        return banned;
      },
      deleteAccount: async () => {
        const email = `guest-${++guests}@example.com`;
        const created = await root.api("POST", "/v1/admin/users", {
          email,
          name: "Guest",
          password: "correct horse battery",
          orgId,
        });
        if (created.status !== 200) return created;
        const { id } = created.json;
        await root.api("POST", `${org}/teams/${await someTeam()}/members`, { userId: id });
        return root.api("DELETE", `/v1/admin/users/${id}`);
      },
      relink: async () => {
        if (mostly()) return;
        const [who, machine] = pick(lenders);
        const unlinked = await root.api(
          "DELETE",
          `/v1/admin/environments/${machine.environmentId}`,
        );
        // Suspending the org made another one active, and machines are linked to the active one.
        await who.api("PUT", "/v1/account/active-org", { organizationId: orgId });
        await cloud.link(who, machine).catch(() => undefined);
        return unlinked;
      },
      changeOwnership: async () =>
        pick(managers).api(
          "PATCH",
          `${org}/environments/${pick(lenders)[1].environmentId}/ownership`,
          {
            ownershipMode: pick(["org", "org", "personal"]),
            ...(pick([true, false]) && { ownerUserId: pick([owner, ...admins]).id }),
          },
        ),
      adminLeavesAndReturns: async () => {
        const who = pick(admins);
        const removed = await owner.api("DELETE", await membership(who));
        await cloud.join(owner, who, "admin").catch(() => undefined);
        return removed;
      },
      deleteCustodian: async () => {
        const email = `custodian-${++guests}@example.com`;
        const created = await root.api("POST", "/v1/admin/users", {
          email,
          name: "Custodian",
          password: "correct horse battery",
          orgId,
        });
        if (created.status !== 200) return created;
        const { id } = created.json;
        const [row] = await rows(
          `select id from member where organization_id = '${orgId}' and user_id = '${id}'`,
        );
        await root.api("PATCH", `${org}/members/${row?.id}/role`, { role: "admin" });
        await root.api("PATCH", `${org}/environments/${pick(lenders)[1].environmentId}/ownership`, {
          ownershipMode: "org",
          ownerUserId: id,
        });
        return pick([true, false])
          ? root.api("DELETE", `/v1/admin/users/${id}`)
          : root.api("POST", `/v1/admin/users/${id}/ban`, {});
      },
      changeSettings: () =>
        pick(managers).api("PATCH", `${org}/settings`, {
          defaultGrantMaxHours: null,
          allowMemberApiKeys: pick([true, false]),
        }),
      suspendAndUnsuspend: async () => {
        if (mostly()) return;
        const suspended = await root.api("POST", `${org}/suspend`, {});
        await root.api("POST", `${org}/unsuspend`);
        return suspended;
      },
    };
    const counts: Record<string, Record<number, number>> = {};
    const failures: Array<string> = [];
    const kinds = Object.entries(operations);
    await Promise.all(
      Array.from({ length: WORKERS }, async (_, worker) => {
        for (let index = 0; index < OPERATIONS_EACH; index++) {
          const [name, run] = kinds[(worker * 7 + index) % kinds.length]!;
          const reply = await run();
          if (!reply) continue;
          (counts[name] ??= {})[reply.status] = (counts[name]![reply.status] ?? 0) + 1;
          if (reply.status >= 500 || reply.status === 400) {
            failures.push(`${name}: ${reply.status} ${reply.text}`);
          }
        }
      }),
    );
    expect(failures).toEqual([]);
    // Refusals alone would take few locks.
    for (const [name, statuses] of Object.entries(counts)) {
      expect(
        Object.keys(statuses).some((status) => Number(status) < 300),
        `${name} never worked: ${JSON.stringify(statuses)}`,
      ).toBe(true);
    }

    // Whatever the order was, nobody kept a place or access they should not have.
    expect(
      await rows(
        `select * from cabricode_team_members m join cabricode_teams t on t.id = m.team_id
         where not exists (select 1 from member where user_id = m.user_id and organization_id = t.org_id)`,
      ),
    ).toEqual([]);
    expect(
      await rows(
        `select g.id from cabricode_environment_grants g where g.subject_type = 'team' and g.revoked_at is null
         and not exists (select 1 from cabricode_teams t where t.id::text = g.subject_id)`,
      ),
    ).toEqual([]);
    expect(
      await rows(
        `select l.id from cabricode_environment_links l join "user" u on u.id = l.owner_user_id
         where l.revoked_at is null and l.ownership_mode = 'org'
         and (u.banned or not exists (select 1 from member where user_id = u.id and organization_id = l.org_id))`,
      ),
    ).toEqual([]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
