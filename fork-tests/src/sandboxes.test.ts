/**
 * Sandboxes from a template to their end, against a provisioner on this machine: who may do what,
 * what the provisioner is told and may say, and what stops without anyone asking.
 */
import { type CloudUser, epochSeconds } from "@cabricode/cloud/testkit/cloudServer";
import {
  isSignedWith,
  type Received,
  startWebhookReceiver,
  type WebhookReceiver,
} from "@cabricode/cloud/testkit/webhookReceiver";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { signWebhook } from "../../apps/cloud/src/admin/webhookRequest.ts";
import { reapExpiredSandboxes } from "../../apps/cloud/src/sandboxes/Sandboxes.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const SANDBOX_MIGRATION = "20261230070116";
const ORIGIN = "http://127.0.0.1:8080";

const accept = (answer: object = { externalId: "box-1", status: "running" }) => ({
  status: 200,
  body: JSON.stringify(answer),
});
const templatesOf = (orgId: string) => `/v1/admin/orgs/${orgId}/sandbox-templates`;
const sandboxesOf = (orgId: string) => `/v1/orgs/${orgId}/sandboxes`;

let templates = 0;
const addTemplate = async (by: CloudUser, orgId: string, url: string, change: object = {}) => {
  const slug = `template-${++templates}`;
  const input = { name: slug, slug, driver: "webhook", provisionerUrl: url, config: {}, ...change };
  const { template, signingSecret } = (await done(by.api("POST", templatesOf(orgId), input))).json;
  return { id: template.id as string, slug, template, secret: signingSecret as string };
};

let instance: Instance;
let provisioner: WebhookReceiver;
let owner: CloudUser;
let admin: CloudUser;
let member: CloudUser;
let colleague: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;
let template: Awaited<ReturnType<typeof addTemplate>>;
beforeAll(async () => {
  [instance, provisioner] = await Promise.all([
    startInstance({ publicOrigin: ORIGIN }),
    startWebhookReceiver(),
  ]);
  const { cloud } = instance;
  owner = await cloud.signUp("Olive");
  outsider = await cloud.signUp("Oscar");
  const join = async (name: string, role: string) => {
    const who = await cloud.signUp(name);
    await cloud.join(owner, who, role);
    return who;
  };
  admin = await join("Adam", "admin");
  member = await join("Mia", "member");
  colleague = await join("Carl", "member");
  viewer = await join("Vic", "viewer");
  template = await addTemplate(owner, owner.orgId, provisioner.url, {
    config: { image: "ubuntu:24.04", envDefaults: { CI: "1" } },
    maxConcurrentPerUser: 20,
    maxConcurrentPerOrg: 500,
  });
});
afterAll(() => Promise.all([instance.cloud.stop(), provisioner.stop()]));
beforeEach(() => {
  provisioner.received.length = 0;
  provisioner.state.answer = accept();
});

const launch = (by: CloudUser, change: object = {}, orgId = owner.orgId) =>
  by.api("POST", sandboxesOf(orgId), { templateId: template.id, label: "Fix", ...change });
const launched = async (by: CloudUser, change: object = {}) =>
  (await done(launch(by, change))).json;
const act = (by: CloudUser, id: string, action: "heartbeat" | "stop", orgId = owner.orgId) =>
  by.api("POST", `${sandboxesOf(orgId)}/${id}/${action}`);
const listed = async (by: CloudUser, all = false): Promise<ReadonlyArray<any>> =>
  (await done(by.api("GET", `${sandboxesOf(owner.orgId)}${all ? "?all=true" : ""}`))).json
    .sandboxes;
const find = async (id: string) => (await listed(owner, true)).find((sandbox) => sandbox.id === id);
const change = (id: string, set: string) =>
  instance.rows(`update cabricode_sandbox_instances set ${set} where id = '${id}'`);
const reap = () => instance.cloud.run(reapExpiredSandboxes);
const actionsAbout = async (id: string) =>
  (
    await instance.rows(
      `select action, actor_user_id, metadata_json from cabricode_audit_logs where target_id = '${id}' order by created_at, id`,
    )
  ).map(({ action, actor_user_id, metadata_json }) => [
    action,
    actor_user_id,
    metadata_json.reason ?? metadata_json.error ?? null,
  ]);
const callback = (
  id: string,
  report: object,
  { secret = template.secret, at = epochSeconds(), sent }: any = {},
) => {
  const body = { instanceId: id, ...report };
  return instance.cloud.client({
    "content-type": "application/json",
    "x-cabricode-timestamp": String(at),
    "x-cabricode-signature-256": signWebhook(secret, at, JSON.stringify(body)),
  })("POST", `/v1/sandboxes/${id}/callback`, JSON.stringify(sent ?? body));
};
const storedStatus = async (id: string) =>
  (
    await instance.rows(
      `select status, error_message from cabricode_sandbox_instances where id = '${id}'`,
    )
  )[0];

describe("a template", () => {
  it("is managed by the org's administrators, and its secret is shown once", async () => {
    const config = { image: "node:26", cpuCores: 0.5, allowedRepos: ["https://GitHub.com/acme"] };
    const url = `${provisioner.url}?key=in-the-url`;
    const made = await addTemplate(admin, owner.orgId, url, { config, description: "Node" });
    expect(made.secret).toMatch(/^sbxsec_[\w-]{43}$/);
    expect(made.template).toEqual({
      id: made.id,
      orgId: owner.orgId,
      name: made.slug,
      slug: made.slug,
      description: "Node",
      driver: "webhook",
      provisionerUrl: url,
      config: {
        ...config,
        allowedRepos: ["https://github.com/acme"],
        idleTimeoutMinutes: 60,
        maxLifetimeMinutes: 480,
      },
      maxConcurrentPerUser: 2,
      maxConcurrentPerOrg: 10,
      defaultGrantAccessLevel: "operate",
      enabled: true,
      createdByUserId: admin.id,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const at = `${templatesOf(owner.orgId)}/${made.id}`;
    const patch = { name: "Node", enabled: false, config: { idleTimeoutMinutes: 5 } };
    const changed = (await done(owner.api("PATCH", at, patch))).json;
    expect(changed).toMatchObject({ name: "Node", enabled: false, slug: made.slug });
    expect(changed.config).toEqual({ idleTimeoutMinutes: 5, maxLifetimeMinutes: 480 });
    // The same again is no change.
    expect((await done(owner.api("PATCH", at, patch))).json).toEqual(changed);
    const rotated = (await done(owner.api("POST", `${at}/rotate-secret`))).json.signingSecret;
    expect(rotated).toMatch(/^sbxsec_/);
    expect(rotated).not.toBe(made.secret);

    const taken = { ...patch, slug: template.slug };
    expect((await owner.api("PATCH", at, taken)).status).toBe(409);
    const again = {
      name: "x",
      slug: made.slug,
      driver: "webhook",
      provisionerUrl: url,
      config: {},
    };
    expect((await owner.api("POST", templatesOf(owner.orgId), again)).status).toBe(409);
    // Another org may use the slug.
    await done(outsider.api("POST", templatesOf(outsider.orgId), again));

    const seen = JSON.stringify([
      (await done(owner.api("GET", templatesOf(owner.orgId)))).json,
      await instance.rows("select * from cabricode_sandbox_templates"),
      await instance.rows("select * from cabricode_audit_logs"),
    ]);
    for (const secret of [made.secret, rotated, template.secret])
      expect(seen).not.toContain(secret);
    await done(owner.api("DELETE", at));
    expect((await owner.api("DELETE", at)).status).toBe(404);
    const logged = await instance.rows(
      `select action, metadata_json from cabricode_audit_logs where target_id = '${made.id}' order by created_at, id`,
    );
    expect(logged.map(({ action }) => action)).toEqual([
      "sandbox_template.created",
      "sandbox_template.updated",
      "sandbox_template.secret_rotated",
      "sandbox_template.deleted",
    ]);
    expect(logged[0]!.metadata_json.host).toBe(new URL(url).host);
    expect(logged[1]!.metadata_json.changed.toSorted()).toEqual(["config", "enabled", "name"]);
    expect(JSON.stringify(logged)).not.toContain("in-the-url");
  });

  it("keeps what it says about files and keys, and says nothing of its own", async () => {
    const choices = { persistentUserVolume: false, injectRequesterCredentials: false };
    const { id, template: made } = await addTemplate(admin, owner.orgId, provisioner.url, {
      config: choices,
    });
    expect(made.config).toMatchObject(choices);
    const at = `${templatesOf(owner.orgId)}/${id}`;
    const saved = async () =>
      (await done(admin.api("GET", templatesOf(owner.orgId)))).json.templates.find(
        (each: { id: string }) => each.id === id,
      ).config;
    await done(admin.api("PATCH", at, { name: "Renamed" }));
    expect(await saved()).toMatchObject(choices);
    const swapped = { persistentUserVolume: true, injectRequesterCredentials: false };
    await done(admin.api("PATCH", at, { config: swapped }));
    expect(await saved()).toMatchObject(swapped);
    // Left out, both are on, which is for whoever reads it to know.
    await done(admin.api("PATCH", at, { config: {} }));
    expect(await saved()).toEqual({ idleTimeoutMinutes: 60, maxLifetimeMinutes: 480 });
    const wrong = { config: { persistentUserVolume: "no" } };
    expect((await admin.api("PATCH", at, wrong)).status).toBe(400);
    expect((await member.api("PATCH", at, { config: choices })).status).toBe(404);
  });

  it("refuses private addresses, misspelled fields, and values out of range", async () => {
    const good = { name: "x", slug: "x", driver: "webhook", provisionerUrl: provisioner.url };
    for (const bad of [
      { provisionerUrl: "https://10.0.0.5/hook" },
      { provisionerUrl: "https://169.254.169.254/latest" },
      { provisionerUrl: "https://[::ffff:192.168.0.1]/" },
      { provisionerUrl: "http://sandboxes.example.com/hook" },
      { provisionerUrl: "https://user:pass@sandboxes.example.com/" },
      { provisionerUrl: "file:///etc/passwd" },
      { slug: "-x" },
      { slug: "X" },
      { name: "x".repeat(121) },
      { driver: "docker" },
      { maxConcurrentPerUser: 0 },
      { maxConcurrentPerUser: 21 },
      { maxConcurrentPerOrg: 501 },
      { maxConcurrentPerOrgs: 5 },
      { config: { idleTimeoutMinutes: 4 } },
      { config: { maxLifetimeMinutes: 10_081 } },
      { config: { allowedRepos: ["github.com/acme"] } },
      { config: { envDefaults: { "NOT OK": "1" } } },
      { config: { idleTimeout: 5 } },
    ]) {
      const refused = await owner.api("POST", templatesOf(owner.orgId), {
        config: {},
        ...good,
        ...bad,
      });
      expect(refused.status, JSON.stringify(bad)).toBe(400);
    }
    const at = `${templatesOf(owner.orgId)}/${template.id}`;
    const elsewhere = { provisionerUrl: "https://192.168.1.1/" };
    expect((await owner.api("PATCH", at, elsewhere)).status).toBe(400);
  });

  it("may not be on this machine unless the server is", async () => {
    const other = await startInstance({ publicOrigin: "https://cloud.test" });
    try {
      const input = { name: "x", slug: "x", driver: "webhook", config: {} };
      const refused = await other.root.api("POST", templatesOf(other.root.orgId), {
        ...input,
        provisionerUrl: provisioner.url,
      });
      expect(refused.status).toBe(400);
    } finally {
      await other.cloud.stop();
    }
  });

  it("shows members what they may launch, and neither its address nor its variables", async () => {
    const off = await addTemplate(owner, owner.orgId, provisioner.url, { enabled: false });
    const reply = await done(viewer.api("GET", `/v1/orgs/${owner.orgId}/sandbox-templates`));
    const ids = reply.json.templates.map(({ id }: { id: string }) => id);
    expect(ids).toContain(template.id);
    expect(ids).not.toContain(off.id);
    expect(reply.text).not.toMatch(/provisioner|secret|envDefaults|127\.0\.0\.1/iu);
    const hidden = `/v1/orgs/${owner.orgId}/sandbox-templates`;
    expect((await outsider.api("GET", hidden)).status).toBe(404);
    expect((await launch(member, { templateId: off.id })).status).toBe(404);
  });

  it("shows a compliance token the origin of its address alone", async () => {
    const url = `${provisioner.url}/token-in-the-path`;
    const { id } = await addTemplate(owner, owner.orgId, url);
    const input = { orgId: owner.orgId, name: "Audit", scopes: ["policies:read"] };
    const { token } = (await done(owner.api("POST", "/v1/admin/tokens", input))).json;
    const read = instance.cloud.client({ authorization: `Bearer ${token}` });
    const { templates: found } = (await done(read("GET", templatesOf(owner.orgId)))).json;
    expect(found.find((each: { id: string }) => each.id === id).provisionerUrl).toBe(
      new URL(url).origin,
    );
  });
});

describe("a sandbox", () => {
  it("is launched, kept alive and stopped by a member, with every request signed", async () => {
    const sandbox = await launched(member, {
      label: "Fix the login",
      repoUrl: "https://github.com/acme/web",
      branch: "main",
    });
    expect(sandbox).toMatchObject({
      status: "running",
      templateId: template.id,
      templateName: template.template.name,
      requestedByEmail: member.email,
      externalId: "box-1",
      environmentId: null,
      errorMessage: null,
    });
    const [create] = provisioner.received as [Received];
    expect(isSignedWith(template.secret, create)).toBe(true);
    expect(create.json).toEqual({
      action: "create",
      instanceId: sandbox.id,
      orgId: owner.orgId,
      orgSlug: expect.any(String),
      templateSlug: template.slug,
      requestedByUserId: member.id,
      label: "Fix the login",
      repoUrl: "https://github.com/acme/web",
      branch: "main",
      config: {
        image: "ubuntu:24.04",
        envDefaults: { CI: "1" },
        idleTimeoutMinutes: 60,
        maxLifetimeMinutes: 480,
      },
      callbackUrl: `${ORIGIN}/v1/sandboxes/${sandbox.id}/callback`,
    });

    await change(sandbox.id, "idle_expires_at = now() + interval '1 minute'");
    const extended = (await done(act(member, sandbox.id, "heartbeat"))).json;
    const minutes =
      (Date.parse(extended.idleExpiresAt) - Date.parse(extended.lastActivityAt)) / 6e4;
    expect(minutes).toBeCloseTo(60, 1);
    // Never past the end of its life.
    await change(sandbox.id, "max_expires_at = now() + interval '10 minutes'");
    const last = (await done(act(member, sandbox.id, "heartbeat"))).json;
    expect(last.idleExpiresAt).toBe(last.maxExpiresAt);

    const stopped = (await done(act(member, sandbox.id, "stop"))).json;
    expect(stopped).toMatchObject({ status: "stopped", stoppedAt: expect.any(String) });
    const stop = provisioner.received[1]!;
    expect(isSignedWith(template.secret, stop)).toBe(true);
    expect(stop.json).toEqual({
      action: "stop",
      instanceId: sandbox.id,
      externalId: "box-1",
      orgId: owner.orgId,
      templateSlug: template.slug,
      reason: "user_requested",
    });
    for (const action of ["stop", "heartbeat"] as const) {
      expect((await act(member, sandbox.id, action)).status).toBe(409);
    }
    expect(await actionsAbout(sandbox.id)).toEqual([
      ["sandbox.launched", member.id, null],
      ["sandbox.stopped", member.id, "user_requested"],
    ]);
  });

  it("belongs to whoever launched it, under the org's administrators", async () => {
    const { id } = await launched(member);
    expect((await launch(viewer)).status).toBe(403);
    expect((await launch(outsider)).status).toBe(404);
    // A template of another org.
    expect((await launch(outsider, {}, outsider.orgId)).status).toBe(404);
    for (const [who, status] of [
      [colleague, 403],
      [viewer, 403],
      [outsider, 404],
      [instance.root, 404],
    ] as const) {
      expect((await act(who, id, "stop")).status, who.email).toBe(status);
      expect((await act(who, id, "heartbeat")).status, who.email).toBe(status);
    }
    expect((await act(owner, id, "heartbeat")).status).toBe(403);
    expect((await act(outsider, id, "stop", outsider.orgId)).status).toBe(404);
    const key = (await done(member.auth("POST", "/api/auth/api-key/create", { name: "Agent" })))
      .json.key;
    const agent = instance.cloud.client({ authorization: `Bearer ${key}` });
    expect((await agent("GET", sandboxesOf(owner.orgId))).status).toBe(401);
    expect((await agent("POST", `${sandboxesOf(owner.orgId)}/${id}/stop`)).status).toBe(401);
    expect((await find(id)).status).toBe("running");

    expect((await listed(member)).map((sandbox) => sandbox.id)).toContain(id);
    expect((await listed(colleague)).map((sandbox) => sandbox.id)).not.toContain(id);
    const all = `${sandboxesOf(owner.orgId)}?all=true`;
    expect((await colleague.api("GET", all)).status).toBe(403);
    expect((await outsider.api("GET", all)).status).toBe(404);
    expect((await done(act(admin, id, "stop"))).json.status).toBe("stopped");
    expect(provisioner.received.at(-1)!.json.reason).toBe("admin_requested");
  });

  it("is listed and force-stopped in the dashboard, by the org's managers alone", async () => {
    const [first, second] = [await launched(member), await launched(colleague)];
    const list = async (by: CloudUser, query: string) =>
      (await done(by.api("GET", `/v1/admin/sandboxes?${query}`))).json;
    const page = await list(admin, `orgId=${owner.orgId}&status=active&limit=1`);
    expect(page.items).toMatchObject([{ id: second.id, requestedByName: "Carl" }]);
    const rest = await list(admin, `orgId=${owner.orgId}&limit=1&cursor=${page.nextCursor}`);
    expect(rest.items).toMatchObject([{ id: first.id }]);
    expect((await list(outsider, "")).items).toEqual([]);
    const at = `/v1/admin/sandboxes/${first.id}/stop`;
    expect((await outsider.api("POST", at)).status).toBe(404);
    expect((await done(admin.api("POST", at))).json.status).toBe("stopped");
    expect((await admin.api("POST", at)).status).toBe(409);
    const stopped = await list(admin, `orgId=${owner.orgId}&status=stopped&limit=200`);
    expect(stopped.items.map(({ id }: { id: string }) => id)).toContain(first.id);
    const active = await list(admin, `orgId=${owner.orgId}&status=active&limit=200`);
    expect(active.items.map(({ id }: { id: string }) => id)).not.toContain(first.id);
    await done(instance.root.api("POST", `/v1/admin/sandboxes/${second.id}/stop`));
  });

  it("clones nothing but what the template allows", async () => {
    const config = { allowedRepos: ["https://github.com/acme/"] };
    const { id } = await addTemplate(owner, owner.orgId, provisioner.url, {
      config,
      maxConcurrentPerUser: 20,
    });
    const from = (repoUrl: string, more = {}) =>
      launch(member, { templateId: id, repoUrl, ...more });
    for (const repoUrl of [
      "https://github.com/acme-evil/web",
      "https://github.com/acme/../evil/web",
      "git@github.com:acme/web.git",
    ]) {
      expect((await from(repoUrl)).status, repoUrl).toBe(400);
    }
    for (const branch of ["--upload-pack=sh", "a b", "a..b", "x".repeat(121)]) {
      expect((await from("https://github.com/acme/web", { branch })).status, branch).toBe(400);
    }
    expect(provisioner.received).toHaveLength(0);
    const { json } = await done(from("https://github.com/acme/web", { branch: "feat/größe" }));
    await done(act(member, json.id, "stop"));
  });

  it("fails with the provisioner's reason, and is taken down when it may exist after all", async () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    provisioner.state.answer = {
      status: 500,
      body: `no capacity\nfor ${secret} ${"on that host ".repeat(80)}`,
    };
    const refused = await launched(member);
    // What the provisioner says about it is the administrators' to read, without its secrets.
    expect(refused).toMatchObject({
      status: "failed",
      stoppedAt: expect.any(String),
      errorMessage: "HTTP 500",
    });
    expect((await listed(member)).find(({ id }) => id === refused.id).errorMessage).toBe(
      "HTTP 500",
    );
    const { errorMessage } = await find(refused.id);
    expect(errorMessage).toMatch(/^HTTP 500: no capacity\nfor .*\[redacted\] on that host/s);
    expect(errorMessage).not.toContain(secret);
    expect(errorMessage.length).toBeLessThanOrEqual(500);
    expect(await actionsAbout(refused.id)).toEqual([
      ["sandbox.launched", member.id, null],
      ["sandbox.failed", member.id, errorMessage],
    ]);
    // It said no, so there is nothing to stop.
    expect(provisioner.received).toHaveLength(1);

    provisioner.state.answer = { status: 302, headers: { location: "http://127.0.0.1/" } };
    expect((await launched(member)).errorMessage).toContain("a redirect, which is not followed");

    // Members do not learn where the provisioner is.
    const gone = await addTemplate(owner, owner.orgId, "http://127.0.0.1:1/hook", {
      maxConcurrentPerUser: 20,
    });
    expect((await launched(member, { templateId: gone.id })).errorMessage).toBe(
      "The provisioner could not be reached (ECONNREFUSED).",
    );

    provisioner.received.length = 0;
    provisioner.state.answer = { status: 200, body: "created!" };
    const odd = await launched(member);
    expect(odd.status).toBe("failed");
    expect(provisioner.received.map(({ json }) => [json.action, json.instanceId])).toEqual([
      ["create", odd.id],
      ["stop", odd.id],
    ]);
  });

  it("keeps its place and is asked to stop again while nobody knows whether it runs", async () => {
    const { id: templateId } = await addTemplate(owner, owner.orgId, provisioner.url, {
      maxConcurrentPerUser: 1,
    });
    const person = await instance.cloud.signUp("Ambrose");
    await instance.cloud.join(owner, person, "member");
    const start = () => launch(person, { templateId });
    for (const answer of [
      { status: 200, body: "created!" },
      { status: 504, body: "gateway" },
    ]) {
      provisioner.received.length = 0;
      provisioner.state.answer = ({ json }) =>
        json.action === "create" ? answer : { status: 503, body: "busy" };
      const sandbox = (await done(start())).json;
      expect(sandbox).toMatchObject({ status: "stopping", stoppedAt: null });
      expect((await start()).status).toBe(409);
      const stops = () => provisioner.received.filter(({ json }) => json.action === "stop").length;
      expect(stops()).toBe(1);
      const later = () => change(sandbox.id, "updated_at = now() - interval '61 seconds'");
      await later();
      await reap();
      expect([stops(), (await storedStatus(sandbox.id))?.status]).toEqual([2, "stopping"]);
      provisioner.state.answer = { status: 204 };
      await later();
      await reap();
      expect([stops(), (await storedStatus(sandbox.id))?.status]).toEqual([3, "stopped"]);
    }
  });

  it("is not forgotten when it was made after its stop, and does not go", async () => {
    let answerCreate = () => {};
    const held = new Promise<void>((resolve) => (answerCreate = resolve));
    provisioner.state.answer = async ({ json }) => {
      if (json.action === "create") await held;
      return json.reason === "launch_abandoned" ? { status: 503 } : accept();
    };
    const launching = launch(member);
    const { json } = await provisioner.next((request) => request.json.action === "create");
    await done(act(member, json.instanceId, "stop"));
    answerCreate();
    expect((await done(launching)).json).toMatchObject({ status: "stopping", stoppedAt: null });
    provisioner.state.answer = { status: 204 };
    await change(json.instanceId, "updated_at = now() - interval '61 seconds'");
    await reap();
    expect((await storedStatus(json.instanceId))?.status).toBe("stopped");
  });

  it("is stopped again when it was stopped before the provisioner had made it", async () => {
    let answerCreate = () => {};
    const held = new Promise<void>((resolve) => (answerCreate = resolve));
    provisioner.state.answer = async ({ json }) => {
      if (json.action === "create") await held;
      return accept();
    };
    const launching = launch(member);
    const { json } = await provisioner.next((request) => request.json.action === "create");
    expect((await done(act(member, json.instanceId, "stop"))).json.status).toBe("stopped");
    answerCreate();
    expect((await done(launching)).json).toMatchObject({ status: "stopped", externalId: "box-1" });
    expect(
      provisioner.received.map(({ json: sent }) => [sent.action, sent.externalId, sent.reason]),
    ).toEqual([
      ["create", undefined, undefined],
      ["stop", null, "user_requested"],
      ["stop", "box-1", "launch_abandoned"],
    ]);
  });
});

describe("a provisioner's callback", () => {
  it("reports what became of the sandbox", async () => {
    provisioner.state.answer = accept({ externalId: "box-2" });
    const { id, status } = await launched(member);
    expect(status).toBe("provisioning");
    const running = { status: "running", environmentId: "env-1", instanceId: id };
    expect((await callback(id, running)).status).toBe(204);
    expect(await find(id)).toMatchObject({
      status: "running",
      environmentId: "env-1",
      externalId: "box-2",
    });
    expect((await callback(id, { status: "stopped" })).status).toBe(204);
    expect((await callback(id, { status: "stopped" })).status).toBe(204);
    // It has to be taken down: nobody counts it any more.
    expect((await callback(id, running)).status).toBe(409);
    expect((await find(id)).status).toBe("stopped");
    expect(await actionsAbout(id)).toEqual([
      ["sandbox.launched", member.id, null],
      ["sandbox.stopped", null, "provisioner_reported"],
    ]);

    const broken = await launched(member);
    const failed = { status: "failed", errorMessage: `disk full\0${" again".repeat(150)}` };
    expect((await callback(broken.id, failed)).status).toBe(204);
    expect((await find(broken.id)).errorMessage).toMatch(/^disk full( again){81} agai$/);
  });

  it("counts for nothing without a fresh signature of the template's secret", async () => {
    const { id } = await launched(member);
    const other = await launched(member);
    const stranger = await addTemplate(owner, owner.orgId, provisioner.url);
    const body = { status: "stopped" };
    const now = epochSeconds();
    const refusals = [
      callback(id, body, { secret: "sbxsec_guess" }),
      callback(id, body, { secret: stranger.secret }),
      callback(id, { status: "running" }, { sent: { ...body, instanceId: id } }),
      callback(id, body, { at: now - 301 }),
      callback(id, body, { at: now + 330 }),
      callback("nothing", body),
      instance.cloud.client()("POST", `/v1/sandboxes/${id}/callback`, body),
      member.api("POST", `/v1/sandboxes/${id}/callback`, body),
    ];
    const answers = await Promise.all(refusals);
    for (const answer of answers) {
      expect([answer.status, answer.text]).toEqual([401, answers[0]!.text]);
    }
    expect((await callback(id, { status: "exploded" })).status).toBe(400);
    // Signed for another sandbox of the same template.
    expect((await callback(id, { ...body, instanceId: other.id })).status).toBe(400);
    expect((await callback(id, { ...body, instanceId: undefined })).status).toBe(400);
    expect((await find(id)).status).toBe("running");
    expect((await callback(id, body, { at: now - 290 })).status).toBe(204);

    await done(act(member, other.id, "stop"));
    const rotated = await addTemplate(owner, owner.orgId, provisioner.url);
    const mine = await launched(member, { templateId: rotated.id });
    const at = `${templatesOf(owner.orgId)}/${rotated.id}/rotate-secret`;
    const secret = (await done(owner.api("POST", at))).json.signingSecret;
    expect((await callback(mine.id, body, { secret: rotated.secret })).status).toBe(401);
    expect((await callback(mine.id, body, { secret })).status).toBe(204);
  });
});

describe("the limits", () => {
  it("count what is active, for one person and for the org", async () => {
    await instance.rows(
      "update cabricode_sandbox_instances set status = 'stopped' where status in ('provisioning', 'running', 'stopping')",
    );
    const { id } = await addTemplate(owner, owner.orgId, provisioner.url, {
      maxConcurrentPerUser: 1,
      maxConcurrentPerOrg: 2,
    });
    const first = await launched(member, { templateId: id });
    expect(await launch(member, { templateId: id })).toMatchObject({
      status: 409,
      json: { detail: expect.stringContaining("Stop one first") },
    });
    await done(launch(colleague, { templateId: id }));
    expect(await launch(admin, { templateId: id })).toMatchObject({
      status: 409,
      json: { detail: expect.stringContaining("The organization has 2") },
    });
    // The provisioner heard of the two that were let in alone.
    expect(provisioner.received).toHaveLength(2);
    await done(act(member, first.id, "stop"));
    await done(launch(admin, { templateId: id }));
  });

  it("keep a template and an account whose sandboxes are active", async () => {
    const guest = await instance.cloud.signUp("Gus");
    await instance.cloud.join(owner, guest, "member");
    const { id } = await addTemplate(owner, owner.orgId, provisioner.url);
    const sandbox = await launched(guest, { templateId: id });
    const at = `${templatesOf(owner.orgId)}/${id}`;
    const account = `/v1/admin/users/${guest.id}`;
    expect((await owner.api("DELETE", at)).status).toBe(409);
    expect((await instance.root.api("DELETE", account)).status).toBe(409);
    await done(act(guest, sandbox.id, "stop"));
    await done(owner.api("DELETE", at));
    expect(await find(sandbox.id)).toMatchObject({ status: "stopped", templateId: null });
    await done(instance.root.api("DELETE", account));
    expect(await find(sandbox.id)).toBeUndefined();
  });
});

describe("the reaper", () => {
  it("stops what is idle or too old, and leaves the rest alone", async () => {
    const [idle, old, kept] = [
      await launched(member),
      await launched(member),
      await launched(member),
    ];
    await change(idle.id, "idle_expires_at = now()");
    await change(old.id, "max_expires_at = now()");
    provisioner.received.length = 0;
    await reap();
    expect(
      Object.fromEntries(provisioner.received.map(({ json }) => [json.instanceId, json.reason])),
    ).toEqual({ [idle.id]: "idle", [old.id]: "max_lifetime" });
    expect((await find(idle.id)).status).toBe("stopped");
    expect((await find(old.id)).status).toBe("stopped");
    expect((await find(kept.id)).status).toBe("running");
    expect((await actionsAbout(idle.id)).at(-1)).toEqual(["sandbox.reaped", null, "idle"]);
    await done(act(member, kept.id, "stop"));
  });

  it("tries a stop again until the provisioner confirms, and gives up after a day", async () => {
    const [flaky, dead] = [await launched(member), await launched(member)];
    provisioner.state.answer = { status: 503, body: "later" };
    for (const { id } of [flaky, dead]) {
      expect((await done(act(member, id, "stop"))).json).toMatchObject({
        status: "stopping",
        errorMessage: "HTTP 503",
      });
      expect((await find(id)).errorMessage).toBe("HTTP 503: later");
    }
    // Asking again does not send another request, nor does the reaper before its time.
    provisioner.received.length = 0;
    await done(act(member, flaky.id, "stop"));
    await reap();
    expect(provisioner.received).toHaveLength(0);
    const later = "updated_at = now() - interval '61 seconds'";
    await change(flaky.id, later);
    await change(dead.id, `${later}, last_activity_at = now() - interval '25 hours'`);
    // It is gone there, which is all that a stop wants.
    provisioner.state.answer = { status: 404 };
    await reap();
    expect(provisioner.received.map(({ json }) => json.instanceId)).toEqual([flaky.id]);
    expect((await find(flaky.id)).status).toBe("stopped");
    expect(await find(dead.id)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("never confirmed"),
    });
  });

  it("stops at once what belongs to someone who was removed or banned", async () => {
    const [removed, banned, kept] = await Promise.all(
      ["Remy", "Bane", "Kit"].map(async (name) => {
        const who = await instance.cloud.signUp(name);
        await instance.cloud.join(owner, who, "member");
        return { who, id: (await launched(who)).id as string };
      }),
    );
    const { members } = (await done(owner.api("GET", `/v1/admin/orgs/${owner.orgId}/members`)))
      .json;
    const row = members.find(({ userId }: { userId: string }) => userId === removed!.who.id);
    await done(owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/members/${row.id}`));
    await done(instance.root.api("POST", `/v1/admin/users/${banned!.who.id}/ban`, {}));
    provisioner.received.length = 0;
    await reap();
    expect(
      Object.fromEntries(provisioner.received.map(({ json }) => [json.instanceId, json.reason])),
    ).toEqual({ [removed!.id]: "requester_removed", [banned!.id]: "requester_banned" });
    expect((await storedStatus(removed!.id))?.status).toBe("stopped");
    expect((await actionsAbout(banned!.id)).at(-1)).toEqual([
      "sandbox.reaped",
      null,
      "requester_banned",
    ]);
    await done(act(kept!.who, kept!.id, "stop"));
  });

  it("does not let an org whose provisioner is slow hold up the others", async () => {
    const orgs = await Promise.all(
      ["Slow", "Quick"].map(async (name) => {
        const boss = await instance.cloud.signUp(name);
        const { id: templateId } = await addTemplate(
          boss,
          boss.orgId,
          `${provisioner.url}?${name}`,
          { maxConcurrentPerUser: 20, maxConcurrentPerOrg: 500 },
        );
        const ids: Array<string> = [];
        for (let at = 0; at < (name === "Slow" ? 15 : 3); at++) {
          const input = { templateId, label: name };
          ids.push((await done(boss.api("POST", sandboxesOf(boss.orgId), input))).json.id);
        }
        return ids;
      }),
    );
    const [slow, quick] = orgs as [Array<string>, Array<string>];
    // The slow org's have waited for longer.
    for (const [index, id] of [...slow, ...quick].entries()) {
      await change(
        id,
        `idle_expires_at = now(), updated_at = now() - interval '${100 - index} minutes'`,
      );
    }
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let [waiting, most] = [0, 0];
    provisioner.received.length = 0;
    provisioner.state.answer = async ({ json }) => {
      if (!slow.includes(json.instanceId)) return { status: 204 };
      most = Math.max(most, ++waiting);
      await held;
      waiting -= 1;
      return { status: 204 };
    };
    const round = reap();
    await Promise.all(quick.map((id) => provisioner.next(({ json }) => json.instanceId === id)));
    expect(provisioner.received.length).toBeLessThanOrEqual(quick.length + 2);
    release();
    await round;
    expect(most).toBe(2);
    expect(provisioner.received).toHaveLength(18);
  });

  it("stops the sandboxes of a suspended org, where nothing else starts", async () => {
    const boss = await instance.cloud.signUp("Bea");
    const { id: templateId } = await addTemplate(boss, boss.orgId, provisioner.url);
    const input = { templateId, label: "Mine" };
    const first = (await done(boss.api("POST", sandboxesOf(boss.orgId), input))).json;
    const second = (await done(boss.api("POST", sandboxesOf(boss.orgId), input))).json;
    const { root } = instance;
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}));
    expect((await boss.api("POST", sandboxesOf(boss.orgId), input)).status).toBe(409);
    expect((await act(boss, first.id, "heartbeat", boss.orgId)).status).toBe(409);
    const at = `${templatesOf(boss.orgId)}/${templateId}`;
    expect((await root.api("PATCH", at, { name: "x" })).status).toBe(409);
    // A superadmin need not wait for the reaper.
    const stop = root.api("POST", `/v1/admin/sandboxes/${first.id}/stop`);
    expect((await done(stop)).json.status).toBe("stopped");
    await reap();
    expect(provisioner.received.at(-1)!.json).toMatchObject({
      instanceId: second.id,
      reason: "org_suspended",
    });
    const status = `select status from cabricode_sandbox_instances where id = '${second.id}'`;
    expect(await instance.rows(status)).toEqual([{ status: "stopped" }]);
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, SANDBOX_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());`;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    for (const { db } of [fresh, used]) {
      await db.execute(`
        insert into cabricode_sandbox_templates (id, org_id, name, slug, driver, provisioner_url, secret_encrypted, config_json)
          values ('t1', 'o1', 'Mine', 'mine', 'webhook', 'https://x.test/', 's', '{}');
        insert into cabricode_sandbox_instances (id, template_id, org_id, requested_by_user_id, label, status, idle_expires_at, max_expires_at, last_activity_at)
          values ('i1', 't1', 'o1', 'u1', 'Mine', 'stopped', now(), now(), now())`);
      const { rows } = (await db.execute(
        "select description, max_concurrent_per_user, max_concurrent_per_org, default_grant_access_level, enabled from cabricode_sandbox_templates",
      )) as unknown as { rows: unknown };
      expect(rows).toEqual([
        {
          description: "",
          max_concurrent_per_user: 2,
          max_concurrent_per_org: 10,
          default_grant_access_level: "operate",
          enabled: true,
        },
      ]);
      for (const bad of [
        "update cabricode_sandbox_templates set slug = 'Not OK'",
        "update cabricode_sandbox_templates set driver = 'docker'",
        "update cabricode_sandbox_templates set max_concurrent_per_user = 21",
        "update cabricode_sandbox_templates set max_concurrent_per_org = 0",
        "update cabricode_sandbox_templates set default_grant_access_level = 'root'",
        "update cabricode_sandbox_instances set status = 'lost'",
        "update cabricode_sandbox_instances set label = ''",
        "update cabricode_sandbox_instances set error_message = repeat('x', 501)",
      ]) {
        await expect(db.execute(bad), bad).rejects.toThrow();
      }
      // Ended sandboxes outlive their template.
      await db.execute("delete from cabricode_sandbox_templates");
      expect(
        (await db.execute("select template_id from cabricode_sandbox_instances")) as unknown,
      ).toMatchObject({ rows: [{ template_id: null }] });
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("lets in exactly as many as the limit when 20 are launched at once", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const { cloud, rows, root } = await startInstance({ publicOrigin: ORIGIN }, database.db);
    const boss = await cloud.signUp("Olive");
    const people = await Promise.all(["Pia", "Paul", "Petra"].map((name) => cloud.signUp(name)));
    for (const who of people) await cloud.join(boss, who, "member");
    const { id: templateId } = await addTemplate(boss, boss.orgId, provisioner.url, {
      maxConcurrentPerUser: 2,
      maxConcurrentPerOrg: 5,
    });
    const statuses = async (calls: ReadonlyArray<Promise<{ readonly status: number }>>) =>
      Object.groupBy(
        (await Promise.all(calls)).map(({ status }) => status),
        String,
      );
    const start = (who: CloudUser) =>
      who.api("POST", sandboxesOf(boss.orgId), { templateId, label: "Race" });

    const alone = await statuses(Array.from({ length: 20 }, () => start(boss)));
    expect(alone["200"]).toHaveLength(2);
    expect(alone["409"]).toHaveLength(18);
    // Three people could have six, and the org allows five with the two that run.
    const together = await statuses(Array.from({ length: 21 }, (_, at) => start(people[at % 3]!)));
    expect(together["200"]).toHaveLength(3);
    expect(together["409"]).toHaveLength(18);

    // Whatever else locks the same rows, all at once.
    const active: ReadonlyArray<{ id: string; requested_by_user_id: string }> = (await rows(
      "select id, requested_by_user_id from cabricode_sandbox_instances where status = 'running'",
    )) as any;
    expect(active).toHaveLength(5);
    const everyone = [boss, ...people];
    const mixed = await statuses([
      ...active.flatMap(({ id, requested_by_user_id: by }) => {
        const who = everyone.find((one) => one.id === by)!;
        return [
          who.api("POST", `${sandboxesOf(boss.orgId)}/${id}/heartbeat`),
          who.api("POST", `${sandboxesOf(boss.orgId)}/${id}/stop`),
          boss.api("POST", `/v1/admin/sandboxes/${id}/stop`),
        ];
      }),
      ...people.map(start),
      ...people.map((who) => root.api("DELETE", `/v1/admin/users/${who.id}`)),
      boss.api("PATCH", `${templatesOf(boss.orgId)}/${templateId}`, { name: "Renamed" }),
      boss.api("DELETE", `${templatesOf(boss.orgId)}/${templateId}`),
      root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}),
      cloud.run(reapExpiredSandboxes).then(() => ({ status: 200 })),
    ]);
    expect(Object.keys(mixed).filter((status) => Number(status) >= 500)).toEqual([]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
