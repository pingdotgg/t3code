// oxlint-disable effecttsgo/node-builtin-import -- looks at a machine's disk without the code under test.
/**
 * An org's skills, prompts and agent profiles, from the dashboard's API to the disk of a machine:
 * who may change them, and that those of a team reach that team alone.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type CloudUser, makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as CabriCodeSkillSync from "../../apps/server/src/cloud/CabriCodeSkillSync.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const SKILLS_MIGRATION = "20261230060234";
const NOBODY = "00000000-0000-4000-8000-000000000000";

type Api = CloudUser["api"];
const pathOf = ({ orgId }: { readonly orgId: string }) => `/v1/admin/orgs/${orgId}/skills`;
const skill = (slug: string, change: object = {}) => ({
  slug,
  name: slug,
  kind: "skill",
  content: `# ${slug}`,
  ...change,
});
const add = async (who: CloudUser, slug: string, change: object = {}) =>
  (await done(who.api("POST", pathOf(who), skill(slug, change)))).json;
const slugsOf = (list: { skills: ReadonlyArray<{ slug: string }> }) =>
  list.skills.map(({ slug }) => slug);
/** What a member, a key or a machine gets. */
const visible = async (by: Api, orgId: string) =>
  (await done(by("GET", `/v1/orgs/${orgId}/skills`))).json;

let instance: Instance;
let owner: CloudUser;
beforeAll(async () => {
  instance = await startInstance();
  owner = await instance.cloud.signUp("Olive");
});
afterAll(() => instance.cloud.stop());

const activate = (who: CloudUser, organizationId: string) =>
  done(who.api("PUT", "/v1/account/active-org", { organizationId }));
const newMember = async (org: CloudUser, name: string, role = "member") => {
  const who = await instance.cloud.signUp(name);
  await instance.cloud.join(org, who, role);
  await activate(who, org.orgId);
  return who;
};
const newTeam = async (org: CloudUser, name: string, ...members: ReadonlyArray<CloudUser>) => {
  const path = `/v1/admin/orgs/${org.orgId}/teams`;
  const { id } = (await done(org.api("POST", path, { name }))).json as { id: string };
  for (const { id: userId } of members) {
    await done(org.api("POST", `${path}/${id}/members`, { userId }));
  }
  return id;
};

describe("the library", () => {
  it("keeps what an org's managers put in it, and the audit log says who did but not what", async () => {
    const { root, rows } = instance;
    const admin = await newMember(owner, "Adam", "admin");
    const content = "# Review\n\nthe-content-itself";
    const made = await add(owner, "review", { content });
    expect(made).toEqual({
      ...skill("review", { content }),
      id: expect.any(String),
      orgId: owner.orgId,
      teamId: null,
      description: "",
      modelPolicy: null,
      version: 1,
      enabled: true,
      createdByUserId: owner.id,
      updatedByUserId: owner.id,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const at = `${pathOf(owner)}/${made.id}`;
    const patch = async (change: object, by = owner) =>
      (await done(by.api("PATCH", at, change))).json;
    const team = await newTeam(owner, "Reviewers");
    const modelPolicy = { allowedModels: ["a", "b"], preferredProvider: "codex" };

    // Every change to what it says is a version. Who gets it is not, and the same again is nothing.
    let version = 1;
    for (const change of [
      { content: `${content}, changed` },
      { name: "Code review" },
      { description: "Before merging" },
      { kind: "prompt" },
      { slug: "code-review" },
      { modelPolicy },
    ]) {
      expect(await patch(change, admin)).toMatchObject({ ...change, version: ++version });
      expect(await patch(change)).toMatchObject({ version, updatedByUserId: admin.id });
    }
    for (const change of [{ enabled: false }, { teamId: team }, { teamId: null }]) {
      expect(await patch(change, root)).toMatchObject({ ...change, version });
    }
    // A policy without a rule is none.
    expect(await patch({ modelPolicy: {} })).toMatchObject({ modelPolicy: null, version: 8 });

    expect((await owner.api("DELETE", at)).status).toBe(204);
    expect((await owner.api("DELETE", at)).status).toBe(404);
    for (const id of ["nope", NOBODY]) {
      expect((await owner.api("PATCH", `${pathOf(owner)}/${id}`, {})).status).toBe(404);
    }

    const logged = await rows(
      `select action, actor_user_id, metadata_json from cabricode_audit_logs
       where target_id = '${made.id}' order by created_at`,
    );
    expect(logged).toHaveLength(12);
    const entry = { skillId: made.id, teamId: null, version: 1, enabled: true };
    expect(logged[0]).toEqual({
      action: "org_skill.created",
      actor_user_id: owner.id,
      metadata_json: { ...entry, slug: "review", kind: "skill" },
    });
    expect(logged[1]).toEqual({
      action: "org_skill.updated",
      actor_user_id: admin.id,
      metadata_json: {
        ...entry,
        slug: "review",
        kind: "skill",
        version: 2,
        changed: ["content"],
      },
    });
    expect(logged.at(-1)).toEqual({
      action: "org_skill.deleted",
      actor_user_id: owner.id,
      metadata_json: {
        ...entry,
        slug: "code-review",
        kind: "prompt",
        version: 8,
        enabled: false,
      },
    });
    expect(JSON.stringify(logged)).not.toContain("the-content-itself");
  });

  it("has each slug once in an org, and any slug in another", async () => {
    const [who, other] = [await instance.cloud.signUp("Nina"), await instance.cloud.signUp("Otto")];
    await add(who, "review");
    const { id } = await add(who, "deploy");
    expect(await who.api("POST", pathOf(who), skill("review"))).toMatchObject({
      status: 409,
      json: { detail: 'Another entry has the slug "review". Choose a different one.' },
    });
    expect((await who.api("PATCH", `${pathOf(who)}/${id}`, { slug: "review" })).status).toBe(409);
    await add(other, "review");
    // Nor can a skill be given to a team of another org.
    const theirs = await newTeam(other, "Theirs");
    for (const teamId of [theirs, NOBODY, "nope"]) {
      const input = skill("lent", { teamId });
      expect((await who.api("POST", pathOf(who), input)).status).toBe(404);
      expect((await who.api("PATCH", `${pathOf(who)}/${id}`, { teamId })).status).toBe(404);
    }
    expect((await done(who.api("GET", pathOf(who)))).json.skills).toMatchObject([
      { slug: "deploy", teamId: null, version: 1 },
      { slug: "review" },
    ]);
  });

  it("is searched by kind, team, state and words", async () => {
    const who = await instance.cloud.signUp("Fay");
    const team = await newTeam(who, "Web");
    await add(who, "alpha", { teamId: team, description: "Ships 100% of it" });
    await add(who, "beta", { kind: "prompt", enabled: false });
    await add(who, "gamma", { kind: "agent_profile", name: "Backend Engineer" });
    const found = async (query: string) =>
      slugsOf((await done(who.api("GET", `${pathOf(who)}?${query}`))).json);
    for (const [query, slugs] of Object.entries({
      "": ["alpha", "beta", "gamma"],
      "kind=prompt": ["beta"],
      [`teamId=${team}`]: ["alpha"],
      "teamId=nope": [],
      "enabled=false": ["beta"],
      "enabled=true&kind=agent_profile": ["gamma"],
      "query=engineer": ["gamma"],
      "query=100%25": ["alpha"],
      "query=%25": ["alpha"],
    })) {
      expect(await found(query), query).toEqual(slugs);
    }
    expect((await who.api("GET", `${pathOf(who)}?kind=other`)).status).toBe(400);
  });

  it.each(
    Object.entries({
      "a path as its slug": { slug: "../../etc" },
      "the folder above": { slug: ".." },
      "the folder itself": { slug: "." },
      "a slash": { slug: "a/b" },
      "a backslash": { slug: "a\\b" },
      "a line break": { slug: "a\n" },
      "an uppercase slug": { slug: "Review" },
      "a slug that starts with a dash": { slug: "-rf" },
      "no slug": { slug: "" },
      "a slug that is too long": { slug: "a".repeat(64) },
      "an unknown kind": { kind: "script" },
      "no name": { name: " " },
      "a name that is too long": { name: "a".repeat(121) },
      "a description that is too long": { description: "a".repeat(501) },
      "no content": { content: " \n" },
      // Fewer characters than the limit, and more bytes.
      "content that is too long": { content: "é".repeat(64 * 1024 + 1) },
      "a character PostgreSQL cannot store": { content: "a\u0000b" },
      "an unknown field": { orgId: "other" },
      "a model without a name": { modelPolicy: { allowedModels: [""] } },
    }),
  )("refuses %s", async (_what, change) => {
    const { id } = await add(owner, "good");
    const before = (await done(owner.api("GET", pathOf(owner)))).json;
    expect((await owner.api("POST", pathOf(owner), { ...skill("bad"), ...change })).status).toBe(
      400,
    );
    expect((await owner.api("PATCH", `${pathOf(owner)}/${id}`, change)).status).toBe(400);
    expect((await done(owner.api("GET", pathOf(owner)))).json).toEqual(before);
    await done(owner.api("DELETE", `${pathOf(owner)}/${id}`));
  });

  it("takes content up to the limit", async () => {
    const { id } = await add(owner, "long", { content: "é".repeat(64 * 1024) });
    await done(owner.api("DELETE", `${pathOf(owner)}/${id}`));
  });
});

describe("who gets a skill", () => {
  it("is everyone in the org, or the team it is for", async () => {
    const { cloud, root } = instance;
    const boss = await cloud.signUp("Bea");
    const inTeam = await newMember(boss, "Ina");
    const viewer = await newMember(boss, "Vic", "viewer");
    const outsider = await cloud.signUp("Oscar");
    const web = await newTeam(boss, "Web", inTeam);
    await add(boss, "everyone");
    await add(boss, "off", { enabled: false });
    await add(boss, "web-off", { teamId: web, enabled: false });
    const { id } = await add(boss, "web-only", {
      teamId: web,
      modelPolicy: { preferredModel: "m" },
    });

    const list = await visible(inTeam.api, boss.orgId);
    expect(slugsOf(list)).toEqual(["everyone", "web-only"]);
    expect(list).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      skills: [
        expect.objectContaining({ slug: "everyone", teamId: null }),
        {
          ...skill("web-only"),
          id,
          teamId: web,
          description: "",
          modelPolicy: { preferredModel: "m" },
          version: 1,
          updatedAt: expect.any(String),
        },
      ],
    });
    // Managing the org is not being in the team.
    for (const who of [boss, viewer]) {
      expect(slugsOf(await visible(who.api, boss.orgId)), who.email).toEqual(["everyone"]);
    }
    for (const who of [outsider, root]) {
      expect((await who.api("GET", `/v1/orgs/${boss.orgId}/skills`)).status, who.email).toBe(404);
    }
    expect((await cloud.client()("GET", `/v1/orgs/${boss.orgId}/skills`)).status).toBe(401);

    // An API key reads what its owner does, until the org refuses those.
    const { key } = (await done(inTeam.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    const withKey = cloud.client({ authorization: `Bearer ${key}` });
    expect(await visible(withKey, boss.orgId)).toEqual(list);
    const settings = `/v1/admin/orgs/${boss.orgId}/settings`;
    await done(boss.api("PATCH", settings, { allowMemberApiKeys: false }));
    expect((await withKey("GET", `/v1/orgs/${boss.orgId}/skills`)).status).toBe(403);

    // Someone who leaves the team loses it, and one who joins has the same list as they had.
    const members = `/v1/admin/orgs/${boss.orgId}/teams/${web}/members`;
    await done(boss.api("DELETE", `${members}/${inTeam.id}`));
    expect(slugsOf(await visible(inTeam.api, boss.orgId))).toEqual(["everyone"]);
    await done(boss.api("POST", members, { userId: viewer.id }));
    expect(await visible(viewer.api, boss.orgId)).toEqual(list);
  });

  it("changes its digest with every version, and with a skill made again", async () => {
    const who = await instance.cloud.signUp("Dee");
    const digests = [(await visible(who.api, who.orgId)).digest];
    const step = async (change: Promise<unknown>) => {
      await change;
      digests.push((await visible(who.api, who.orgId)).digest);
    };
    const first = await add(who, "a");
    await step(Promise.resolve());
    await step(done(who.api("PATCH", `${pathOf(who)}/${first.id}`, { content: "other" })));
    await done(who.api("DELETE", `${pathOf(who)}/${first.id}`));
    await step(add(who, "a", { content: "made again, version 1" }));
    expect(new Set(digests).size).toBe(4);
    await step(Promise.resolve());
    expect(digests.at(-1)).toBe(digests.at(-2));
  });

  it("goes away with its team, and is never left to the whole org", async () => {
    const who = await instance.cloud.signUp("Tess");
    const member = await newMember(who, "Mel");
    const [doomed, kept] = [await newTeam(who, "Doomed", member), await newTeam(who, "Kept")];
    await add(who, "secret-a", { teamId: doomed });
    await add(who, "secret-b", { teamId: doomed, enabled: false });
    await add(who, "kept", { teamId: kept });
    await add(who, "all");
    await done(who.api("DELETE", `/v1/admin/orgs/${who.orgId}/teams/${doomed}`));
    expect(slugsOf((await done(who.api("GET", pathOf(who)))).json)).toEqual(["all", "kept"]);
    expect(slugsOf(await visible(member.api, who.orgId))).toEqual(["all"]);
    const [entry] = await instance.audit("team.deleted");
    expect(entry).toMatchObject({ targetId: doomed, metadata: { deletedSkills: 2 } });
  });

  it("outlives the account that wrote it", async () => {
    const who = await instance.cloud.signUp("Ann");
    const writer = await newMember(who, "Will", "admin");
    const input = skill("kept");
    await done(writer.api("POST", pathOf(who), input));
    await done(instance.root.api("DELETE", `/v1/admin/users/${writer.id}`));
    expect((await done(who.api("GET", pathOf(who)))).json.skills).toMatchObject([
      { ...input, createdByUserId: null, updatedByUserId: null },
    ]);
  });
});

describe("on a linked machine", () => {
  const directories: Array<string> = [];
  afterAll(() => {
    for (const directory of directories) NodeFS.rmSync(directory, { recursive: true });
  });
  /** A machine that `who` linked, with a disk of its own and the server's own sync. */
  const newMachine = async (who: CloudUser) => {
    const { cloud } = instance;
    const machine = makeMachine();
    const { environmentCredential: token } = await cloud.link(who, machine);
    const api = cloud.client({ authorization: `Bearer ${token}` });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-org-skills-"));
    directories.push(stateDir);
    const link = { url: "https://cloud.test", token };
    const httpClient = HttpClient.make((request, url) =>
      Effect.promise(async () => {
        expect(request.headers.authorization).toBe(`Bearer ${token}`);
        const { status, text } = await api(request.method, url.pathname);
        const headers = { "content-type": "application/json" };
        return HttpClientResponse.fromWeb(request, new Response(text, { status, headers }));
      }),
    );
    const root = NodePath.join(stateDir, "org-skills");
    return {
      ...machine,
      api,
      root,
      /** Syncs once, and gives the folders that are there. */
      sync: async (): Promise<ReadonlyArray<string>> => {
        await cloud.run(
          CabriCodeSkillSync.make({ stateDir, linkedCloud: Effect.succeed(link) }).pipe(
            Effect.flatMap(({ sync }) => sync(link)),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
        );
        if (!NodeFS.existsSync(root)) return [];
        const [orgSlug] = NodeFS.readdirSync(root);
        return NodeFS.readdirSync(NodePath.join(root, orgSlug!), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => name)
          .toSorted();
      },
    };
  };

  it("is what its owner's teams get, and once the org owns it, the teams it was lent to", async () => {
    const boss = await instance.cloud.signUp("Bo");
    const linker = await newMember(boss, "Lin");
    const [mine, lent, other] = [
      await newTeam(boss, "Mine", linker),
      await newTeam(boss, "Lent"),
      await newTeam(boss, "Other"),
    ];
    await add(boss, "all");
    await add(boss, "mine", { teamId: mine });
    await add(boss, "lent", { teamId: lent });
    await add(boss, "other", { teamId: other });
    const [machine, second] = [await newMachine(linker), await newMachine(linker)];
    const environment = `/v1/admin/orgs/${boss.orgId}/environments/${machine.environmentId}`;
    const grant = (
      await done(
        boss.api("POST", `${environment}/grants`, {
          subjectType: "team",
          subjectId: lent,
          accessLevel: "connect",
        }),
      )
    ).json;
    // A personal machine is its owner's alone, whoever may connect to it.
    expect(await machine.sync()).toEqual(["all", "mine"]);
    await done(boss.api("PATCH", `${environment}/ownership`, { ownershipMode: "org" }));
    expect(await machine.sync()).toEqual(["all", "lent", "mine"]);
    expect(await second.sync()).toEqual(["all", "mine"]);
    // Not even its owner sees that team's while signed in as themselves.
    expect(slugsOf(await visible(linker.api, boss.orgId))).toEqual(["all", "mine"]);

    await instance.rows(
      `update cabricode_environment_grants set expires_at = now() - interval '1 second' where id = '${grant.id}'`,
    );
    expect(await machine.sync()).toEqual(["all", "mine"]);
    await instance.rows(
      `update cabricode_environment_grants set expires_at = null where id = '${grant.id}'`,
    );
    expect(await machine.sync()).toEqual(["all", "lent", "mine"]);
    await done(boss.api("DELETE", `${environment}/grants/${grant.id}`));
    expect(await machine.sync()).toEqual(["all", "mine"]);
    await done(boss.api("DELETE", `/v1/admin/orgs/${boss.orgId}/teams/${mine}`));
    expect(await machine.sync()).toEqual(["all"]);
  });

  it("follows the dashboard, and goes when the org is suspended or the machine unlinked", async () => {
    const { cloud, root } = instance;
    const boss = await cloud.signUp("Suki");
    const [{ slug }] = (await done(boss.api("GET", "/v1/orgs"))).json.orgs;
    const machine = await newMachine(boss);
    expect(await machine.sync()).toEqual([]);
    const { id } = await add(boss, "review", { description: "Before merging" });
    const { id: prompt } = await add(boss, "notes", { kind: "prompt" });
    expect(await machine.sync()).toEqual(["notes", "review"]);
    const read = (...path: ReadonlyArray<string>) =>
      NodeFS.readFileSync(NodePath.join(machine.root, slug, ...path), "utf8");
    expect(read("review", "SKILL.md")).toBe(
      '---\nname: "review"\ndescription: "Before merging"\n---\n\n# review',
    );
    const { digest } = await visible(machine.api, boss.orgId);
    expect(JSON.parse(read("manifest.json"))).toMatchObject({ digest });
    const { syncedAt } = JSON.parse(read("manifest.json"));
    await machine.sync();
    expect(JSON.parse(read("manifest.json"))).toMatchObject({ syncedAt });

    await done(boss.api("PATCH", `${pathOf(boss)}/${id}`, { content: "# Changed" }));
    await done(boss.api("PATCH", `${pathOf(boss)}/${prompt}`, { enabled: false }));
    expect(await machine.sync()).toEqual(["review"]);
    expect(read("review", "SKILL.md")).toContain("# Changed");
    expect(JSON.parse(read("review", "metadata.json"))).toMatchObject({ id, version: 2 });

    // Its credential is for its own org, and it changes nothing.
    expect((await machine.api("GET", `/v1/orgs/${owner.orgId}/skills`)).status).toBe(404);
    expect((await machine.api("POST", pathOf(boss), skill("own"))).status).toBe(401);

    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}));
    for (const [method, path, body] of [
      ["POST", pathOf(boss), skill("more")],
      ["PATCH", `${pathOf(boss)}/${id}`, { enabled: false }],
      ["DELETE", `${pathOf(boss)}/${id}`],
    ] as const) {
      expect((await root.api(method, path, body)).status, method).toBe(409);
    }
    expect((await boss.api("GET", `/v1/orgs/${boss.orgId}/skills`)).status).toBeGreaterThan(400);
    expect((await machine.api("GET", `/v1/orgs/${boss.orgId}/skills`)).status).toBe(401);
    expect(await machine.sync()).toEqual([]);
    expect(NodeFS.existsSync(machine.root)).toBe(false);
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/unsuspend`));
    expect(await machine.sync()).toEqual(["review"]);
    await done(root.api("DELETE", `/v1/admin/environments/${machine.environmentId}`));
    expect(await machine.sync()).toEqual([]);
    expect(NodeFS.existsSync(machine.root)).toBe(false);
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, SKILLS_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_teams (id, org_id, name, slug) values ('${NOBODY}', 'o1', 'Web', 'web');
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (changes: Record<string, string> = {}) => {
      const row = {
        org_id: "'o1'",
        slug: "'review'",
        name: "'Review'",
        kind: "'skill'",
        content: "'# Review'",
        created_by_user_id: "'u1'",
        updated_by_user_id: "'u1'",
        ...changes,
      };
      return `insert into cabricode_org_skills (${Object.keys(row).join()}) values (${Object.values(row).join()})`;
    };
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      await db.execute(insert());
      await db.execute(insert({ slug: "'web'", team_id: `'${NOBODY}'` }));
      for (const bad of [
        {},
        { slug: "'..'" },
        { slug: "'a/b'" },
        { slug: "E'a\\n'" },
        { slug: `'${"a".repeat(64)}'` },
        { slug: "'other'", kind: "'script'" },
        { slug: "'other'", content: "repeat('a', 131073)" },
        { slug: "'other'", org_id: "'o2'" },
        { slug: "'other'", team_id: "'00000000-0000-4000-8000-000000000001'" },
      ]) {
        await expect(db.execute(insert(bad)), JSON.stringify(bad)).rejects.toThrow();
      }
      await db.execute(`delete from "user" where id = 'u1'`);
      await db.execute(`delete from cabricode_teams where id = '${NOBODY}'`);
      expect(
        await rows(
          `select slug, team_id, version, enabled, model_policy_json, created_by_user_id, updated_by_user_id
           from cabricode_org_skills`,
        ),
      ).toEqual([
        {
          slug: "review",
          team_id: null,
          version: 1,
          enabled: true,
          model_policy_json: null,
          created_by_user_id: null,
          updated_by_user_id: null,
        },
      ]);
      await db.execute("delete from organization where id = 'o1'");
      expect(await rows("select * from cabricode_org_skills")).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("gives a slug to one of many and counts each change, while teams and accounts go, without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const { cloud, root, rows } = await startInstance({}, database.db);
    const boss = await cloud.signUp("Olive");
    const admin = await cloud.signUp("Adam");
    await cloud.join(boss, admin, "admin");
    const org = `/v1/admin/orgs/${boss.orgId}`;
    const managers = [boss, admin, root];
    const statusesOf = (count: number, call: (by: CloudUser, index: number) => Promise<number>) =>
      Promise.all(Array.from({ length: count }, (_, index) => call(managers[index % 3]!, index)));
    const send = async (by: CloudUser, method: string, path: string, body?: object) =>
      (await by.api(method, `${org}${path}`, body)).status;

    const created = await statusesOf(24, (by) => send(by, "POST", "/skills", skill("wanted")));
    expect(created.toSorted()).toEqual([200, ...Array.from({ length: 23 }, () => 409)]);
    const [wanted] = (await done(boss.api("GET", `${org}/skills`))).json.skills;
    expect(
      new Set(
        await statusesOf(30, (by, index) =>
          send(by, "PATCH", `/skills/${wanted.id}`, { content: `Change ${index}` }),
        ),
      ),
    ).toEqual(new Set([200]));
    expect(await rows("select version from cabricode_org_skills")).toEqual([{ version: 31 }]);

    for (let round = 0; round < 2; round += 1) {
      const teams: Array<string> = [];
      for (const name of ["A", "B", "C"]) {
        const made = await done(boss.api("POST", `${org}/teams`, { name: `${name} ${round}` }));
        teams.push(made.json.id);
      }
      const guests: Array<string> = [];
      for (let index = 0; index < 3; index += 1) {
        const email = `guest-${round}-${index}@example.com`;
        const password = "correct horse battery";
        const guest = { email, name: "Guest", password, orgId: boss.orgId };
        const { id } = (await done(root.api("POST", "/v1/admin/users", guest))).json;
        guests.push(id);
      }
      // As if the guests had written them, so that deleting their accounts touches these rows.
      const authored = (id: string, by: string) =>
        rows(`update cabricode_org_skills set created_by_user_id = '${by}' where id = '${id}'`);
      const ids: Array<string> = [];
      for (const [index, teamId] of [...teams, ...teams, ...teams].entries()) {
        const made = await done(
          boss.api("POST", `${org}/skills`, skill(`s-${round}-${index}`, { teamId })),
        );
        ids.push(made.json.id);
        await authored(made.json.id, guests[index % 3]!);
      }
      const statuses = await statusesOf(72, (by, index) => {
        const [id, teamId] = [ids[index % ids.length]!, teams[index % 3]!];
        switch (index % 8) {
          case 0:
            return send(by, "POST", "/skills", skill(`n-${round}-${index}`, { teamId }));
          case 1:
          case 2:
            return send(by, "PATCH", `/skills/${id}`, {
              teamId: teams[(index + 1) % 3],
              content: `Round ${round}, ${index}`,
            });
          case 3:
            return send(by, "DELETE", `/teams/${teamId}`);
          case 4:
            return send(by, "DELETE", `/skills/${id}`);
          case 5:
            return root
              .api("DELETE", `/v1/admin/users/${guests[index % 3]}`)
              .then(({ status }) => status);
          case 6:
            return send(root, "POST", index % 16 === 6 ? "/suspend" : "/unsuspend", {});
          default:
            return send(by, "GET", "/skills");
        }
      });
      // 403 and 404 while the org is suspended or once the thing is gone. Never a server's error.
      expect(statuses.filter((status) => ![200, 204, 403, 404, 409].includes(status))).toEqual([]);
      await root.api("POST", `${org}/unsuspend`);
      // Whatever was a deleted team's is gone, and no longer anyone's.
      const left = (await done(root.api("GET", `${org}/skills`))).json.skills as ReadonlyArray<{
        slug: string;
        teamId: string | null;
      }>;
      const remaining = (await done(root.api("GET", `${org}/teams`))).json.teams as ReadonlyArray<{
        id: string;
      }>;
      expect(
        left.filter(
          ({ slug, teamId }) => slug !== "wanted" && !remaining.some((team) => team.id === teamId),
        ),
      ).toEqual([]);
    }
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
