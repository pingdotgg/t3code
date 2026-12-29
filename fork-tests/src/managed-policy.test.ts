/**
 * An org's hosted policy, from the dashboard's API to the code a machine starts with: the machines
 * here verify, decode and enforce it with upstream's own functions.
 */
import { type Cloud, type CloudUser, startCloud } from "@cabricode/cloud/testkit/cloudServer";
import { CABRICODE_POLICY_PROVIDERS } from "@t3tools/contracts/cabricodeAdmin";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  knownDriverLabels,
  makeManagedProviders,
} from "../../apps/server/src/policy/managedProviders.ts";
import { macosProfile } from "../../apps/server/src/policy/policyTemplates.ts";
import { makePolicyMachine } from "../../apps/server/testkit/CabriCodePolicyMachine.ts";
import { done } from "./instance.ts";

let cloud: Cloud;
let root: CloudUser;
let owner: CloudUser;
let admin: CloudUser;
/** Its network can be cut. */
let online = true;
const machines: Array<Awaited<ReturnType<typeof makePolicyMachine>>> = [];

const download = (url: URL) =>
  online
    ? cloud.client()("GET", url.pathname + url.search, undefined, { host: url.host })
    : Promise.resolve({ status: 503, text: "" });
const newMachine = async () => {
  const machine = await makePolicyMachine(download);
  machines.push(machine);
  return machine;
};
/** Someone who owns an org without any policy. */
const newOwner = (name: string) => cloud.signUp(name);
const pathOf = (who: CloudUser) => `/v1/admin/orgs/${who.orgId}/policy`;
const publish = async (who: CloudUser, document: object, by = who) =>
  (await done(by.api("PUT", pathOf(who), { document }))).json;
const rotate = async (who: CloudUser) =>
  (await done(who.api("POST", `${pathOf(who)}/keys/rotate`))).json;
const bootstrap = async (who: CloudUser, by = who) =>
  (await done(by.api("GET", `${pathOf(who)}/bootstrap`))).json;
const rows = async (query: string) =>
  ((await cloud.db.execute(query)) as { rows: Array<Record<string, any>> }).rows;
const pointerWith = (policyUrl: string, publicKeys: ReadonlyArray<string>) =>
  JSON.stringify({
    schemaVersion: 1,
    organization: "Acme",
    remote: { url: policyUrl, publicKeys, required: true },
  });

/** Every kind of field, with keys in an order that neither the schema nor `jsonb` keeps. */
const FULL = {
  organization: "Acme & Söhne <IT> 🔒",
  schemaVersion: 1,
  limits: {
    updates: { allowNightly: false, feedUrl: "https://updates.example.com/", mode: "auto" },
    providers: {
      instances: {
        codex: { launchArgs: "--search", locked: false, binaryPath: "/opt/codex" },
        claudeAgent: {
          environment: [
            { value: "https://llm.example.com", name: "ANTHROPIC_BASE_URL" },
            { value: "", name: "HTTP_PROXY" },
          ],
          locked: true,
        },
      },
      allowedDrivers: ["codex", "claudeAgent"],
    },
    maxRuntimeMode: "auto-accept-edits",
    clients: ["desktop", "remote"],
    webhookTasks: false,
    connect: true,
  },
  settings: {
    "storageCleanup.logsAfterDays": { locked: true, value: 30 },
    enableAgentBrowserAccess: { locked: false, value: false },
  },
  supportUrl: "https://it.example.com",
};
const SMALL = { schemaVersion: 1, organization: "Acme", limits: { telemetry: false } };

beforeAll(async () => {
  // A machine reads a policy over https only.
  cloud = await startCloud({ allowPublicSignup: true, publicOrigin: "https://cloud.test" });
  root = await cloud.signUp("Root");
  await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${root.id}'`);
  owner = await newOwner("Olive");
  admin = await cloud.signUp("Adam");
  await cloud.join(owner, admin, "admin");
});
afterAll(async () => {
  await Promise.all(machines.map((machine) => machine.stop()));
  await cloud.stop();
});

describe("a hosted policy", () => {
  it("reaches a machine that points at it, fingerprint and all", async () => {
    const machine = await newMachine();
    let version = 0;
    for (const by of [owner, admin, root]) {
      const state = await publish(owner, FULL, by);
      expect(state.policy).toMatchObject({ version: ++version, document: FULL });
      const pointer = await bootstrap(owner, by);
      expect(pointer.policyUrl).toBe(state.policyUrl);
      const started = await machine.start(pointer.policyJson);
      expect(started.document).toEqual(FULL);
      expect(started.fingerprint).toBe(state.policy.fingerprint);
      expect(started.fingerprint).toMatch(/^[0-9a-f]{12}$/u);
      expect(started.summary).toMatchObject({
        organization: FULL.organization,
        lockedSettings: ["storageCleanup.logsAfterDays"],
        limits: { maxRuntimeMode: "auto-accept-edits", webhookTasks: false },
      });
      expect((await done(by.api("GET", pathOf(owner)))).json).toEqual(state);
      expect(state.keys).toMatchObject([{ status: "active", retiredAt: null, revokedAt: null }]);
    }
    const [entry] = await rows(
      `select * from cabricode_audit_logs where action = 'org.policy_updated' order by created_at desc limit 1`,
    );
    expect(entry).toMatchObject({
      org_id: owner.orgId,
      actor_user_id: root.id,
      metadata_json: { version: 3, fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/u) },
    });
  });

  it("is a public token that nobody may cache", async () => {
    const { policyUrl } = await publish(owner, SMALL);
    const answer = await cloud.client()("GET", new URL(policyUrl).pathname);
    expect(answer).toMatchObject({
      status: 200,
      headers: { "content-type": "application/jwt", "cache-control": "no-store" },
    });
    expect((await cloud.client()("GET", "/v1/policies/no-such-org/policy.jwt")).status).toBe(404);
    const nobody = await newOwner("Nora");
    const { policyUrl: unpublished } = (await done(nobody.api("GET", pathOf(nobody)))).json;
    expect((await cloud.client()("GET", new URL(unpublished).pathname)).status).toBe(404);
  });

  it("can be removed and published again under the same pointer", async () => {
    const who = await newOwner("Rhea");
    expect((await who.api("DELETE", pathOf(who))).status).toBe(404);
    expect((await who.api("GET", `${pathOf(who)}/bootstrap`)).status).toBe(409);
    await publish(who, SMALL);
    const { policyJson } = await bootstrap(who);
    const removed = (await done(who.api("DELETE", pathOf(who)))).json;
    expect(removed).toMatchObject({ policy: null, keys: [{ status: "active" }] });
    const machine = await newMachine();
    await expect(machine.start(policyJson)).rejects.toThrow("cannot be downloaded");
    await publish(who, SMALL);
    expect((await machine.start(policyJson)).document).toEqual(SMALL);
    const actions = await rows(
      `select action from cabricode_audit_logs where org_id = '${who.orgId}' and target_type = 'org_policy' order by created_at`,
    );
    expect(actions.map(({ action }) => action)).toEqual([
      "org.policy_updated",
      "org.policy_deleted",
      "org.policy_updated",
    ]);
  });

  it("goes away while the org is suspended, and cannot change meanwhile", async () => {
    const who = await newOwner("Sue");
    const { policyUrl, keys } = await publish(who, SMALL);
    const token = () => cloud.client()("GET", new URL(policyUrl).pathname);
    const before = (await token()).text;
    await done(root.api("POST", `/v1/admin/orgs/${who.orgId}/suspend`, {}));
    expect((await token()).status).toBe(404);
    const writes: ReadonlyArray<readonly [string, string, object?]> = [
      ["PUT", pathOf(who), { document: SMALL }],
      ["DELETE", pathOf(who)],
      ["POST", `${pathOf(who)}/keys/rotate`],
      ["DELETE", `${pathOf(who)}/keys/${keys[0].id}`],
    ];
    for (const [method, path, body] of writes) {
      expect((await root.api(method, path, body)).status, `${method} ${path}`).toBe(409);
      expect((await who.api(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    await done(root.api("POST", `/v1/admin/orgs/${who.orgId}/unsuspend`));
    expect((await token()).text).toBe(before);
  });
});

describe("a policy that machines would refuse", () => {
  const limits = (value: object) => ({ ...SMALL, limits: value });
  const cases: Record<string, object> = {
    "an unknown key": { ...SMALL, restrict: true },
    "an unknown limit": limits({ noShell: true }),
    "an unknown key deep inside": limits({ updates: { mode: "auto", pinVersion: "1" } }),
    "another schema version": { ...SMALL, schemaVersion: 2 },
    "no organization": { ...SMALL, organization: " " },
    "a pointer": {
      schemaVersion: 1,
      organization: "Acme",
      remote: { url: "https://it.example.com/p.jwt", publicKeys: ["key"] },
    },
    "a setting that does not exist": { ...SMALL, settings: { nope: { value: 1, locked: true } } },
    "a setting since removed": {
      ...SMALL,
      settings: { mcpGatewayEnabled: { value: false, locked: true } },
    },
    "an unknown provider": limits({ providers: { allowedDrivers: ["nope"] } }),
    "a pin its provider has no setting for": limits({
      providers: { instances: { cursor: { locked: true, launchArgs: "--x" } } },
    }),
    "a variable named twice": limits({
      providers: {
        instances: {
          codex: {
            locked: true,
            environment: [
              { name: "A", value: "1" },
              { name: "a", value: "2" },
            ],
          },
        },
      },
    }),
    "a character PostgreSQL cannot store": { ...SMALL, supportUrl: "a\u0000b" },
    "half a character": { ...SMALL, supportUrl: "a\ud83d" },
    "more than a machine reads": {
      ...SMALL,
      settings: { enableAgentBrowserAccess: { value: "x".repeat(600_000), locked: true } },
    },
  };

  it.each(Object.entries(cases))("is not published: %s", async (_name, document) => {
    const before = (await done(owner.api("GET", pathOf(owner)))).json;
    expect((await owner.api("PUT", pathOf(owner), { document })).status).toBe(400);
    expect((await done(owner.api("GET", pathOf(owner)))).json).toEqual(before);
  });

  it("is not mistaken for one that spells out a backslash", async () => {
    const document = { ...SMALL, supportUrl: "\\u0000 and 🔒" };
    expect((await publish(owner, document)).policy.document).toEqual(document);
  });

  it("knows the providers, and their settings, that a machine knows", () => {
    const accepts = (driver: string, pin: object) =>
      makeManagedProviders(
        { instances: { [driver]: { locked: true, ...pin } } } as never,
        undefined,
        "linux",
      )._tag === "Valid";
    expect(CABRICODE_POLICY_PROVIDERS).toEqual(
      knownDriverLabels().map(({ driver, label }) => ({
        driver,
        label,
        pins: (["binaryPath", "launchArgs"] as const).filter((field) =>
          accepts(driver, { [field]: "/opt/x" }),
        ),
      })),
    );
  });
});

describe("signing keys", () => {
  it("rotate while machines that trust both go on, until the old one is revoked", async () => {
    const who = await newOwner("Kay");
    const first = await publish(who, SMALL);
    const [oldKey] = first.keys;
    const oldPointer = (await bootstrap(who)).policyJson;
    const early = await newMachine();
    await early.start(oldPointer);
    const signedByOld = (await cloud.client()("GET", new URL(first.policyUrl).pathname)).text;

    const { keys, policyUrl } = await rotate(who);
    const newKey = keys[0];
    expect(keys).toMatchObject([
      { status: "active", retiredAt: null },
      { id: oldKey.id, status: "retiring", retiredAt: expect.any(String), revokedAt: null },
    ]);
    const both = await bootstrap(who);
    expect(both.publicKeys).toEqual([newKey.publicKeyPem, oldKey.publicKeyPem]);

    // With both pinned, a machine takes what either key signed.
    const updated = await newMachine();
    expect((await updated.start(both.policyJson)).document).toEqual(SMALL);
    const behind = await makePolicyMachine(() =>
      Promise.resolve({ status: 200, text: signedByOld }),
    );
    machines.push(behind);
    expect((await behind.start(both.policyJson)).document).toEqual(SMALL);

    // With the old one alone, it goes on with the copy it has and misses what comes next. A
    // machine without a copy does not start.
    await publish(who, { ...SMALL, limits: { telemetry: false, connect: false } });
    expect((await early.start(oldPointer)).document).toEqual(SMALL);
    await expect((await newMachine()).start(oldPointer)).rejects.toThrow("pinned key");
    expect((await early.start(both.policyJson)).document.limits?.connect).toBe(false);

    const revoked = (await done(who.api("DELETE", `${pathOf(who)}/keys/${oldKey.id}`))).json;
    expect(revoked.keys).toMatchObject([
      { id: newKey.id, status: "active" },
      { id: oldKey.id, status: "revoked", revokedAt: expect.any(String) },
    ]);
    const after = await bootstrap(who);
    expect(after.publicKeys).toEqual([newKey.publicKeyPem]);
    expect((await updated.start(after.policyJson)).document.limits?.connect).toBe(false);
    // The copy that the revoked key signed is worth nothing now, wherever it comes from.
    await expect(behind.start(after.policyJson)).rejects.toThrow("pinned key");
    await expect(
      behind.start(pointerWith(policyUrl, [oldKey.publicKeyPem])),
    ).resolves.toBeDefined();
    online = false;
    try {
      expect((await updated.start(after.policyJson)).document.limits?.connect).toBe(false);
      await expect((await newMachine()).start(after.policyJson)).rejects.toThrow();
    } finally {
      online = true;
    }
  });

  it("are revoked only once they no longer sign, and only once", async () => {
    const who = await newOwner("Kim");
    // Rotating before anything is published makes the first key, so that pointers can go out.
    const { keys } = await rotate(who);
    const revoke = (id: string) => who.api("DELETE", `${pathOf(who)}/keys/${id}`);
    expect(await revoke(keys[0].id)).toMatchObject({
      status: 409,
      json: { detail: "This key signs the policy. Rotate it before you revoke it." },
    });
    await rotate(who);
    await done(revoke(keys[0].id));
    expect((await revoke(keys[0].id)).status).toBe(409);
    expect((await revoke("nope")).status).toBe(404);
    expect((await owner.api("DELETE", `${pathOf(owner)}/keys/${keys[0].id}`)).status).toBe(404);
  });

  it("stay on the server: no answer, log entry or column holds a private one", async () => {
    const who = await newOwner("Kit");
    const state = await publish(who, SMALL);
    const answers = [state, await rotate(who), await bootstrap(who)];
    const logged = await rows(
      `select * from cabricode_audit_logs where org_id = '${who.orgId}' and action like 'org.policy%'`,
    );
    expect(logged.map(({ action }) => action).toSorted()).toEqual([
      "org.policy_key_rotated",
      "org.policy_updated",
    ]);
    const stored = await rows(
      `select * from cabricode_org_policy_keys where org_id = '${who.orgId}'`,
    );
    expect(stored).toHaveLength(2);
    expect(JSON.stringify([answers, logged, stored])).not.toMatch(/PRIVATE KEY/u);
    for (const { private_key_encrypted: encrypted } of stored) {
      expect(encrypted).toMatch(/^v1\./u);
      expect(JSON.stringify([answers, logged])).not.toContain(encrypted);
    }
  });
});

describe("what goes onto a machine", () => {
  it("is one pointer in the forms that macOS, Windows and Linux read", async () => {
    const who = await newOwner("Mo");
    await publish(who, FULL);
    await rotate(who);
    const { policyUrl, publicKeys, policyJson, macosMobileconfig, windowsReg } =
      await bootstrap(who);
    const pointer: ManagedPolicyDocument = JSON.parse(policyJson);
    expect(pointer).toEqual({
      schemaVersion: 1,
      organization: FULL.organization,
      remote: { url: policyUrl, publicKeys, required: true },
    });
    expect(publicKeys).toHaveLength(2);

    const [payload, profile] = [...macosMobileconfig.matchAll(/<string>([0-9a-f-]{36})</gu)].map(
      ([, uuid]) => uuid!,
    );
    expect(macosProfile(pointer, { profile: profile!, payload: payload! })).toEqual({
      _tag: "Valid",
      profile: macosMobileconfig,
    });
    expect((await bootstrap(who)).macosMobileconfig).toBe(macosMobileconfig);

    // Regedit reads it alike with or without knowing that it is UTF-8.
    expect(windowsReg).toMatch(/^[\r\n\x20-\x7e]*$/u);
    const machine = await newMachine();
    expect((await machine.startOnWindows(windowsReg)).document).toEqual(FULL);
  });

  it("cannot be broken out of by a name", async () => {
    const who = await newOwner("Mal");
    const organization = 'A"\r\n[HKEY_LOCAL_MACHINE\\SOFTWARE]\r\n"x"="</string><true />\\';
    await publish(who, { ...SMALL, organization });
    const { policyJson, macosMobileconfig, windowsReg } = await bootstrap(who);
    const pointer: ManagedPolicyDocument = JSON.parse(policyJson);
    expect(pointer.organization).toBe(organization.replaceAll("\r\n", " "));
    expect(windowsReg.match(/^\[/gmu)).toHaveLength(1);
    expect(macosMobileconfig).not.toContain('"</string><true');
    const machine = await newMachine();
    expect((await machine.startOnWindows(windowsReg)).document.organization).toBe(organization);
  });
});
