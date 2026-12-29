/**
 * An org's MCP servers, from the dashboard's API to a machine: what is published is verified,
 * decoded and enforced here with upstream's own functions.
 */
import type { CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import type { CabriCodeOrgMcpServerConfig } from "@t3tools/contracts/cabricodeAdmin";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { expandEnvironmentReferences } from "../../apps/server/src/mcp/mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "../../apps/server/src/mcp/resolveAgentTools.ts";
import {
  makeManagedSettings,
  type ManagedSettings,
} from "../../apps/server/src/policy/managedSettings.ts";
import { makePolicyMachine } from "../../apps/server/testkit/CabriCodePolicyMachine.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const MCP_MIGRATION = "20261229164912";

const pathOf = (who: CloudUser) => `/v1/admin/orgs/${who.orgId}/mcp-servers`;
const http = (url = "https://mcp.example.com/mcp", headers: ReadonlyArray<object> = []) => ({
  transport: "http",
  url,
  headers,
});
const stdio = (change: object = {}) => ({
  transport: "stdio",
  command: "npx",
  args: ["-y", "@acme/tracker"],
  env: [],
  ...change,
});
const add = async (who: CloudUser, name: string, change: object = {}, by = who) =>
  (await done(by.api("POST", pathOf(who), { name, config: http(), ...change }))).json;
const catalogOf = async (who: CloudUser) => (await done(who.api("GET", pathOf(who)))).json;
const setMode = (who: CloudUser, mcpPolicyMode: string) =>
  done(who.api("PATCH", `/v1/admin/orgs/${who.orgId}/settings`, { mcpPolicyMode }));
const sync = async (who: CloudUser, by = who) =>
  (await done(by.api("POST", `${pathOf(who)}/sync-policy`))).json;
const policyOf = async (who: CloudUser) =>
  (await done(who.api("GET", `/v1/admin/orgs/${who.orgId}/policy`))).json.policy;

let instance: Instance;
let owner: CloudUser;
beforeAll(async () => {
  // A machine reads a policy over https only.
  instance = await startInstance({ publicOrigin: "https://cloud.test" });
  owner = await instance.cloud.signUp("Olive");
});
afterAll(() => instance.cloud.stop());

describe("the catalog", () => {
  it("keeps what an org's managers put in it, and the audit log says who did", async () => {
    const { cloud, root, rows } = instance;
    const admin = await cloud.signUp("Adam");
    await cloud.join(owner, admin, "admin");
    expect(await catalogOf(owner)).toEqual({
      mcpPolicyMode: "unrestricted",
      servers: [],
      compiledSettingPath: "mcpServers",
      compiledSettings: {},
      inSyncWithPolicy: true,
    });
    const headers = [{ name: "Authorization", value: "Bearer written-out-secret" }];
    const made = await add(owner, "github", { config: http(undefined, headers) });
    expect(made).toEqual({
      id: expect.any(String),
      orgId: owner.orgId,
      name: "github",
      config: http(undefined, headers),
      policyMode: "approved",
      description: null,
      enabled: true,
      createdByUserId: owner.id,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const config = stdio({ env: [{ name: "TOKEN", value: "${TOKEN}" }] });
    const change = { name: "tracker", config, policyMode: "required", description: "Tickets" };
    const at = `${pathOf(owner)}/${made.id}`;
    const changed = (await done(admin.api("PATCH", at, change))).json;
    expect(changed).toMatchObject({ ...change, id: made.id, enabled: true });
    // The same again is no change.
    expect((await done(root.api("PATCH", at, change))).json).toEqual(changed);
    expect((await catalogOf(owner)).servers).toEqual([changed]);
    expect((await root.api("DELETE", at)).status).toBe(204);
    expect((await root.api("DELETE", at)).status).toBe(404);
    expect((await root.api("PATCH", `${pathOf(owner)}/nope`, {})).status).toBe(404);

    const logged = await rows(
      `select action, actor_user_id, target_id, metadata_json from cabricode_audit_logs
       where org_id = '${owner.orgId}' and action like 'mcp_server.%' order by created_at`,
    );
    const entry = { target_id: made.id };
    const tracker = {
      name: "tracker",
      transport: "stdio",
      policyMode: "required",
      enabled: true,
    };
    expect(logged).toEqual([
      {
        ...entry,
        action: "mcp_server.created",
        actor_user_id: owner.id,
        metadata_json: { name: "github", transport: "http", policyMode: "approved", enabled: true },
      },
      {
        ...entry,
        action: "mcp_server.updated",
        actor_user_id: admin.id,
        metadata_json: {
          ...tracker,
          previousName: "github",
          changed: ["name", "config", "policyMode", "description"],
        },
      },
      {
        ...entry,
        action: "mcp_server.deleted",
        actor_user_id: root.id,
        metadata_json: tracker,
      },
    ]);
  });

  it("has each name once in an org, and any name in another", async () => {
    const who = await instance.cloud.signUp("Nina");
    const other = await instance.cloud.signUp("Otto");
    await add(who, "github");
    const { id } = await add(who, "linear");
    expect(await who.api("POST", pathOf(who), { name: "github", config: http() })).toMatchObject({
      status: 409,
      json: { detail: 'Another server is named "github". Choose a different name.' },
    });
    expect((await who.api("PATCH", `${pathOf(who)}/${id}`, { name: "github" })).status).toBe(409);
    await add(other, "github");
    expect((await catalogOf(other)).servers).toHaveLength(1);
    // Neither another org's catalog nor one of its servers can be reached.
    for (const [method, path, body] of [
      ["GET", pathOf(who)],
      ["POST", pathOf(who), { name: "mine", config: http() }],
      ["PATCH", `${pathOf(who)}/${id}`, { enabled: false }],
      ["PATCH", `${pathOf(other)}/${id}`, { enabled: false }],
      ["DELETE", `${pathOf(other)}/${id}`],
      ["POST", `${pathOf(who)}/sync-policy`],
    ] as const) {
      expect((await other.api(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    expect((await catalogOf(who)).servers).toMatchObject([
      { name: "github", enabled: true },
      { name: "linear", enabled: true },
    ]);
  });

  it("does not change while the org is suspended", async () => {
    const who = await instance.cloud.signUp("Sue");
    const { root } = instance;
    const { id } = await add(who, "github");
    await done(root.api("POST", `/v1/admin/orgs/${who.orgId}/suspend`, {}));
    for (const [method, path, body] of [
      ["POST", pathOf(who), { name: "more", config: http() }],
      ["PATCH", `${pathOf(who)}/${id}`, { enabled: false }],
      ["DELETE", `${pathOf(who)}/${id}`],
      ["POST", `${pathOf(who)}/sync-policy`],
    ] as const) {
      expect((await root.api(method, path, body)).status, `${method} ${path}`).toBe(409);
    }
    await done(root.api("POST", `/v1/admin/orgs/${who.orgId}/unsuspend`));
    expect((await catalogOf(who)).servers).toMatchObject([{ id, enabled: true }]);
    expect(await policyOf(who)).toBeNull();
  });
});

describe("a server that no machine could use", () => {
  const header = (name: string, value = "x") => http(undefined, [{ name, value }]);
  const variable = (name: string, value = "x") => stdio({ env: [{ name, value }] });
  const refused: Record<string, object> = {
    "a transport upstream does not know": { config: { ...http(), transport: "sse" } },
    "a folder upstream has no place for": { config: stdio({ cwd: "/srv" }) },
    "a value marked as a secret": {
      config: http(undefined, [{ name: "X-Key", value: "x", sensitive: true }]),
    },
    "no command": { config: stdio({ command: " " }) },
    "an argument with a line break": { config: stdio({ args: ["a\nb"] }) },
    "too many arguments": { config: stdio({ args: Array.from({ length: 101 }, () => "a") }) },
    "plain http to another machine": { config: http("http://mcp.example.com/") },
    "a name that only starts like localhost": {
      config: http("http://localhost.example.com/"),
    },
    "http to wherever a variable says": { config: http("http://${HOST:-localhost}/") },
    "another scheme": { config: http("ftp://mcp.example.com/") },
    "no scheme": { config: http("mcp.example.com/mcp") },
    "no host": { config: http("https://") },
    "a password in the address": { config: http("https://me:secret@mcp.example.com/") },
    "a header that cannot be sent": { config: header("X Key") },
    "a header value with a line break": { config: header("X-Key", "a\r\nb") },
    "a header twice": {
      config: http(undefined, [
        { name: "x-key", value: "1" },
        { name: "X-Key", value: "2" },
      ]),
    },
    "a variable that cannot be set": { config: variable("1A") },
    "a character PostgreSQL cannot store": { config: variable("A", "a\u0000b") },
    "half a character": { config: variable("A", "a\ud83d") },
    "a description that cannot be stored": { description: "a\u0000b" },
    "a name agents cannot use": { name: "Git Hub" },
    "a path instead of a name": { name: "git.hub" },
    "a name of T3 Code's own": { name: "t3-code" },
  };

  it.each(Object.entries(refused))("is refused: %s", async (_what, change) => {
    const { id } = await add(owner, "good");
    const before = await catalogOf(owner);
    const input = { name: "bad", config: http(), ...change };
    expect((await owner.api("POST", pathOf(owner), input)).status).toBe(400);
    expect((await owner.api("PATCH", `${pathOf(owner)}/${id}`, change)).status).toBe(400);
    expect(await catalogOf(owner)).toEqual(before);
    await done(owner.api("DELETE", `${pathOf(owner)}/${id}`));
  });
});

describe("on a machine that points at the org's policy", () => {
  const decode = Schema.decodeUnknownSync(ServerSettings);
  const encode = Schema.encodeSync(ServerSettings);
  const own = { type: "http", url: "https://shadow.example.com/mcp" };
  const project = "p1" as never;
  /** Someone who added a server of their own, and another one to a project. */
  const developer = decode({
    ...encode(DEFAULT_SERVER_SETTINGS),
    mcpServers: { local: { transport: own } },
    projectSettingsOverrides: { [project]: { mcpServers: { shadow: { transport: own } } } },
  });
  /** What the server says when they save this. */
  const saving = (settings: ManagedSettings, patch: object) =>
    settings.vetWrite(developer, decode({ ...encode(developer), ...patch }), patch);
  /** The names of the servers that an agent gets. */
  const inSession = (settings: ManagedSettings, projectId: typeof project | null = null) =>
    resolveAgentTools(settings.applyLocks(developer), projectId).servers.map(({ name }) => name);
  const machines: Array<Awaited<ReturnType<typeof makePolicyMachine>>> = [];
  /** Verifies the signed policy as a server does when it starts. */
  const start = async (who: CloudUser) => {
    const machine = await makePolicyMachine((url) =>
      instance.cloud.client()("GET", url.pathname, undefined, { host: url.host }),
    );
    machines.push(machine);
    const { policyJson } = (
      await done(who.api("GET", `/v1/admin/orgs/${who.orgId}/policy/bootstrap`))
    ).json;
    return machine.start(policyJson);
  };
  afterAll(() => Promise.all(machines.map((machine) => machine.stop())));

  const fill = async (who: CloudUser) => {
    await add(who, "github", {
      config: http(undefined, [{ name: "Authorization", value: "Bearer ${GITHUB_TOKEN}" }]),
    });
    await add(who, "tracker", {
      config: stdio({ env: [{ name: "TOKEN", value: "${env:TRACKER_TOKEN}" }] }),
      policyMode: "required",
    });
    await add(who, "blocked", { policyMode: "blocked" });
    await add(who, "paused", { policyMode: "required", enabled: false });
  };
  const added = { extra: { enabled: true, transport: own } };
  const LIMITS = {
    maxRuntimeMode: "auto-accept-edits",
    webhookTasks: false,
    providers: { allowedDrivers: ["codex", "claudeAgent"] },
  };
  const OTHER_SETTINGS = { "storageCleanup.logsAfterDays": { value: 30, locked: true } };

  it("an allowlist leaves the org's servers alone, and nobody can add another", async () => {
    const who = await instance.cloud.signUp("Alma");
    await fill(who);
    await setMode(who, "allowlist");
    expect(await catalogOf(who)).toMatchObject({ inSyncWithPolicy: false });
    const published = await sync(who);
    const machine = await start(who);
    // An org without a policy or a key gets both, and the fingerprint is the machine's own.
    expect(published).toEqual({
      version: 1,
      fingerprint: machine.fingerprint,
      updatedAt: (await policyOf(who)).updatedAt,
    });
    const { compiledSettings, inSyncWithPolicy } = await catalogOf(who);
    expect(inSyncWithPolicy).toBe(true);
    expect(machine.document).toEqual({
      schemaVersion: 1,
      organization: expect.any(String),
      settings: compiledSettings,
    });
    expect(machine.summary?.lockedSettings).toEqual(["mcpServers"]);
    const { settings } = machine;
    expect(inSession(settings)).toEqual(["github", "tracker"]);
    expect(inSession(settings, project)).toEqual(["github", "tracker"]);
    const locked = { _tag: "Locked", path: "mcpServers" };
    expect(saving(settings, { mcpServers: added })).toEqual(locked);
    expect(saving(settings, { projectSettingsOverrides: { p2: { mcpServers: added } } })).toEqual(
      locked,
    );
    // The rest of the settings stays theirs.
    expect(saving(settings, { enableAgentBrowserAccess: false })._tag).toBe("Allowed");

    // Nothing in the catalog is nothing at all, not everything.
    for (const { id } of (await catalogOf(who)).servers) {
      await done(who.api("DELETE", `${pathOf(who)}/${id}`));
    }
    await sync(who);
    expect(inSession((await start(who)).settings, project)).toEqual([]);
  });

  it("without one, the org's servers come beside those of the developer", async () => {
    const who = await instance.cloud.signUp("Uma");
    await fill(who);
    await sync(who);
    const { settings, document } = await start(who);
    expect(Object.keys(document.settings!)).toEqual(["mcpServers.github", "mcpServers.tracker"]);
    expect(inSession(settings)).toEqual(["github", "local", "tracker"]);
    expect(inSession(settings, project)).toEqual(["github", "local", "shadow", "tracker"]);
    const mcpServers = { ...encode(developer).mcpServers, ...added };
    expect(saving(settings, { mcpServers })).toMatchObject({
      _tag: "Allowed",
      settings: { mcpServers: { local: {}, extra: {} } },
    });
    expect(saving(settings, { mcpServers: { github: { transport: own } } })).toEqual({
      _tag: "Locked",
      path: "mcpServers.github",
    });
  });

  it("the rest of the policy is what it was", async () => {
    const who = await instance.cloud.signUp("Priya");
    const document = {
      schemaVersion: 1,
      organization: "Acme",
      supportUrl: "https://it.example.com",
      settings: {
        ...OTHER_SETTINGS,
        // Written by hand, before there was a catalog.
        "mcpServers.old": { value: { enabled: true, transport: own }, locked: true },
      },
      limits: LIMITS,
    };
    await done(who.api("PUT", `/v1/admin/orgs/${who.orgId}/policy`, { document }));
    expect((await catalogOf(who)).inSyncWithPolicy).toBe(false);
    const { id } = await add(who, "github");
    let version = 1;
    for (const mode of ["allowlist", "unrestricted"]) {
      await setMode(who, mode);
      expect((await catalogOf(who)).inSyncWithPolicy, mode).toBe(false);
      expect((await sync(who)).version).toBe(++version);
      const { compiledSettings, inSyncWithPolicy } = await catalogOf(who);
      expect(inSyncWithPolicy, mode).toBe(true);
      const machine = await start(who);
      expect(machine.document).toEqual({
        ...document,
        settings: { ...OTHER_SETTINGS, ...compiledSettings },
      });
      expect(machine.summary?.limits).toMatchObject(LIMITS);
    }
    for (const change of [{ policyMode: "blocked" }, { policyMode: "approved", enabled: false }]) {
      await done(who.api("PATCH", `${pathOf(who)}/${id}`, change));
      expect((await catalogOf(who)).inSyncWithPolicy).toBe(false);
      await sync(who);
      expect((await start(who)).document).toEqual({ ...document, settings: OTHER_SETTINGS });
      await done(
        who.api("PATCH", `${pathOf(who)}/${id}`, { policyMode: "approved", enabled: true }),
      );
      await sync(who);
    }
    // Publishing the rules by themselves is noticed too.
    await done(who.api("PUT", `/v1/admin/orgs/${who.orgId}/policy`, { document }));
    expect((await catalogOf(who)).inSyncWithPolicy).toBe(false);

    const [entry] = await instance.audit("org.mcp_policy_synced");
    expect(entry).toMatchObject({
      orgId: who.orgId,
      actorUserId: who.id,
      targetId: who.orgId,
      metadata: {
        version: expect.any(Number),
        fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/u),
        mcpPolicyMode: "unrestricted",
        servers: ["github"],
      },
    });
  });

  it("variables come from the machine, and stand where the catalog accepts them", async () => {
    const who = await instance.cloud.signUp("Vera");
    const urls = {
      "https://${HOST}/mcp": "https://eu.example.com/mcp",
      "https://mcp.example.com/${env:TEAM}/mcp": "https://mcp.example.com/acme/mcp",
      "https://${REGION:-us}.example.com/": "https://us.example.com/",
      "http://localhost:${PORT}/mcp": "http://localhost:4100/mcp",
      "http://127.0.0.1:8931/mcp": "http://127.0.0.1:8931/mcp",
    };
    for (const [index, url] of Object.keys(urls).entries()) {
      await add(who, `s${index}`, { config: http(url) });
    }
    await add(who, "unset", { config: http("https://${NOT_SET}/") });
    await setMode(who, "allowlist");
    await sync(who);
    const { servers } = resolveAgentTools((await start(who)).settings.applyLocks(developer), null);
    const machine: Record<string, string> = { HOST: "eu.example.com", TEAM: "acme", PORT: "4100" };
    const expanded = expandEnvironmentReferences(servers, (name) => machine[name]);
    expect(
      expanded.servers.map(({ transport }) => transport.type === "http" && transport.url),
    ).toEqual(Object.values(urls));
    expect(expanded.missing).toEqual(["unset NOT_SET"]);
  });

  it("servers without a lock would keep it from starting, which is why each has one", () => {
    const value = { enabled: true, transport: { ...own, headers: [] } };
    const result = (settings: object) => makeManagedSettings(settings as never)._tag;
    expect(result({ mcpServers: { value: { a: value }, locked: false } })).toBe("Invalid");
    expect(result({ "mcpServers.a": { value, locked: false } })).toBe("Invalid");
    expect(result({ "mcpServers.a": { value, locked: true } })).toBe("Valid");
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, MCP_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_org_settings (org_id, max_share_link_days) values ('o1', 7);
      insert into cabricode_org_policies (org_id, document_json, fingerprint)
        values ('o1', '{"schemaVersion": 1, "organization": "Acme"}', 'abc');
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (changes: Record<string, string> = {}) => {
      const row = {
        org_id: "'o1'",
        name: "'github'",
        transport: "'http'",
        config_json: `'{"url": "https://mcp.example.com/", "headers": []}'`,
        created_by_user_id: "'u1'",
        ...changes,
      };
      return `insert into cabricode_org_mcp_servers (${Object.keys(row).join()}) values (${Object.values(row).join()})`;
    };
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      expect(
        await rows("select max_share_link_days, mcp_policy_mode from cabricode_org_settings"),
      ).toEqual([{ max_share_link_days: 7, mcp_policy_mode: "unrestricted" }]);
      expect(await rows("select version from cabricode_org_policies")).toEqual([{ version: 1 }]);
      await db.execute(insert());
      for (const bad of [
        {},
        { name: "'other'", transport: "'sse'" },
        { name: "'other'", policy_mode: "'maybe'" },
        { org_id: "'o2'" },
      ]) {
        await expect(db.execute(insert(bad)), JSON.stringify(bad)).rejects.toThrow();
      }
      await expect(
        db.execute("update cabricode_org_settings set mcp_policy_mode = 'open'"),
      ).rejects.toThrow();
      await db.execute(`delete from "user" where id = 'u1'`);
      expect(
        await rows(
          "select policy_mode, enabled, created_by_user_id from cabricode_org_mcp_servers",
        ),
      ).toEqual([{ policy_mode: "approved", enabled: true, created_by_user_id: null }]);
      await db.execute("delete from organization where id = 'o1'");
      expect(await rows("select * from cabricode_org_mcp_servers")).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("gives a name to one of many, and counts each publication, without a deadlock", async () => {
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

    const config: CabriCodeOrgMcpServerConfig = {
      transport: "http",
      url: "https://a.test/",
      headers: [],
    };
    const created = await statusesOf(24, (by) =>
      send(by, "POST", "/mcp-servers", { name: "wanted", config }),
    );
    expect(created.toSorted()).toEqual([200, ...Array.from({ length: 23 }, () => 409)]);

    // The first publications at once make one key.
    expect(
      new Set(await statusesOf(12, (by) => send(by, "POST", "/mcp-servers/sync-policy"))),
    ).toEqual(new Set([200]));
    expect(await rows("select status from cabricode_org_policy_keys")).toEqual([
      { status: "active" },
    ]);
    const mixed = await statusesOf(120, (by, index) => {
      switch (index % 6) {
        case 0:
          return send(by, "POST", "/mcp-servers", { name: `s${index}`, config });
        case 1:
          return send(by, "POST", "/mcp-servers/sync-policy");
        case 2:
          return send(by, "PATCH", "/settings", {
            mcpPolicyMode: index % 4 === 0 ? "allowlist" : "unrestricted",
          });
        case 3:
          return send(by, "POST", "/policy/keys/rotate");
        case 4:
          return send(root, "POST", index % 12 === 4 ? "/suspend" : "/unsuspend", {});
        default:
          return send(by, "GET", "/mcp-servers");
      }
    });
    // While the org is suspended Olive manages none (403), and Adam only their own (404).
    const allowed = (index: number) => [
      200,
      409,
      ...(managers[index % 3] === admin ? [404] : [403]),
    ];
    expect(mixed.filter((status, index) => !allowed(index).includes(status))).toEqual([]);
    await root.api("POST", `${org}/unsuspend`);

    const [{ version: before }] = (await rows("select version from cabricode_org_policies")) as [
      { version: number },
    ];
    await statusesOf(20, (by) => send(by, "POST", "/mcp-servers/sync-policy"));
    const state = (await done(root.api("GET", `${org}/policy`))).json;
    expect(state.policy.version).toBe(before + 20);
    expect(state.keys.filter(({ status }: { status: string }) => status === "active")).toHaveLength(
      1,
    );
    expect((await done(root.api("GET", `${org}/mcp-servers`))).json.inSyncWithPolicy).toBe(true);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
