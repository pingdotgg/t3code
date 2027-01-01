/**
 * AI provider keys that people keep in their account: who may manage them, that nobody reads one
 * back, and that a sandbox gets those of whoever launched it and no others.
 */
import { type CloudUser, epochSeconds, makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import {
  isSignedWith,
  type Received,
  startWebhookReceiver,
  type WebhookReceiver,
} from "@cabricode/cloud/testkit/webhookReceiver";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { signWebhook } from "../../apps/cloud/src/admin/webhookRequest.ts";
import { reencryptSecrets } from "../../apps/cloud/src/reencryptSecrets.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";

const ORIGIN = "http://127.0.0.1:8080";
const PATH = "/v1/account/provider-credentials";
const TABLE = "cabricode_account_provider_credentials";
/** Like no known key, so that no pattern redacts it by luck. */
const SECRET = "plain-words-of-mia-wxyz";
const OTHER_SECRET = "plain-words-of-carl-9876";

let instance: Instance;
let provisioner: WebhookReceiver;
let owner: CloudUser;
let mia: CloudUser;
let carl: CloudUser;
beforeAll(async () => {
  [instance, provisioner] = await Promise.all([
    startInstance({ publicOrigin: ORIGIN }),
    startWebhookReceiver(),
  ]);
  const { cloud } = instance;
  owner = await cloud.signUp("Olive");
  mia = await cloud.signUp("Mia");
  carl = await cloud.signUp("Carl");
  await cloud.join(owner, mia, "member");
  await cloud.join(owner, carl, "member");
});
afterAll(() => Promise.all([instance.cloud.stop(), provisioner.stop()]));
beforeEach(async () => {
  await instance.rows(`delete from ${TABLE}`);
  provisioner.received.length = 0;
  provisioner.state.answer = {
    status: 200,
    body: JSON.stringify({ externalId: "box-1", status: "running" }),
  };
});

const save = (by: CloudUser, change: object = {}) =>
  by.api("PUT", PATH, {
    provider: "anthropic",
    label: "Work",
    envVarName: "ANTHROPIC_API_KEY",
    secret: SECRET,
    ...change,
  });
const listed = async (by: CloudUser): Promise<ReadonlyArray<any>> =>
  (await done(by.api("GET", PATH))).json.credentials;

describe("a provider credential", () => {
  it("is saved, replaced and deleted by its owner, who only ever sees a hint", async () => {
    expect(await listed(mia)).toEqual([]);
    const saved = await done(save(mia, { label: "  Work  " }));
    expect(saved.headers["cache-control"]).toBe("no-store");
    expect(saved.json).toEqual({
      id: expect.any(String),
      provider: "anthropic",
      label: "Work",
      envVarName: "ANTHROPIC_API_KEY",
      secretHint: "…wxyz",
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const read = await done(mia.api("GET", PATH));
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(read.json).toEqual({ credentials: [saved.json] });

    const replaced = await done(save(mia, { provider: "custom", label: "Home", secret: "short" }));
    expect(replaced.json).toMatchObject({
      id: saved.json.id,
      provider: "custom",
      label: "Home",
      secretHint: "••••",
      createdAt: saved.json.createdAt,
    });
    expect(await listed(mia)).toEqual([replaced.json]);

    const stored = await instance.rows(`select * from ${TABLE}`);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.secret_encrypted).toMatch(/^v1\./);
    expect((await mia.api("DELETE", `${PATH}/${saved.json.id}`)).status).toBe(204);
    expect((await mia.api("DELETE", `${PATH}/${saved.json.id}`)).status).toBe(404);
    expect(await listed(mia)).toEqual([]);

    const logged = await instance.rows(
      `select * from cabricode_audit_logs where target_id = '${saved.json.id}' order by created_at, id`,
    );
    expect(
      logged.map(({ action, actor_user_id, metadata_json }) => [
        action,
        actor_user_id,
        metadata_json,
      ]),
    ).toEqual([
      [
        "account.provider_credential_saved",
        mia.id,
        { provider: "anthropic", envVarName: "ANTHROPIC_API_KEY" },
      ],
      [
        "account.provider_credential_saved",
        mia.id,
        { provider: "custom", envVarName: "ANTHROPIC_API_KEY" },
      ],
      [
        "account.provider_credential_deleted",
        mia.id,
        { provider: "custom", envVarName: "ANTHROPIC_API_KEY" },
      ],
    ]);
    const seen = JSON.stringify([saved.text, read.text, replaced.text, stored, logged]);
    for (const secret of [SECRET, "short"]) expect(seen).not.toContain(secret);
    expect(JSON.stringify(logged)).not.toMatch(/wxyz|••••/u);
  });

  it("is refused when malformed, without its secret in the answer", async () => {
    for (const bad of [
      { provider: "acme" },
      { label: " " },
      { label: "x".repeat(81) },
      { label: "a\0b" },
      { envVarName: "K" },
      { envVarName: "1KEY" },
      { envVarName: "api_key" },
      { envVarName: "API-KEY" },
      { envVarName: "API_KEY\n" },
      { envVarName: "A".repeat(65) },
      { secret: "" },
      { secret: " \n" },
      { secret: `${SECRET}\0` },
      { secret: SECRET.repeat(200) },
    ]) {
      const refused = await save(mia, bad);
      expect(refused.status, JSON.stringify(bad).slice(0, 80)).toBe(400);
      expect(refused.text).not.toContain(SECRET);
    }
    expect(await listed(mia)).toEqual([]);
  });

  it("is one of at most 32", async () => {
    for (let index = 1; index < 32; index++) {
      await done(save(mia, { envVarName: `KEY_${index}` }));
    }
    await done(save(mia, { envVarName: "KEY_32" }));
    expect((await save(mia, { envVarName: "KEY_33" })).status).toBe(400);
    // One that is there already can still be replaced, and others have a limit of their own.
    await done(save(mia, { envVarName: "KEY_1", secret: OTHER_SECRET }));
    await done(save(carl));
    expect(await listed(mia)).toHaveLength(32);
  });

  it("is out of reach for everyone else, the org's owner and a superadmin included", async () => {
    const { id } = (await done(save(mia))).json;
    for (const other of [carl, owner, instance.root]) {
      expect(await listed(other)).toEqual([]);
      expect((await other.api("DELETE", `${PATH}/${id}`)).status).toBe(404);
    }
    // The same variable of someone else is another credential.
    const carls = (await done(save(carl, { secret: OTHER_SECRET }))).json;
    expect(carls.id).not.toBe(id);
    expect(await listed(mia)).toMatchObject([{ id, secretHint: "…wxyz" }]);
  });

  it("takes a session, and no API key, machine credential or compliance token", async () => {
    const { id } = (await done(save(mia))).json;
    const { cloud } = instance;
    const { key } = (await done(mia.auth("POST", "/api/auth/api-key/create", { name: "Agent" })))
      .json;
    const { environmentCredential } = await cloud.link(mia, makeMachine(undefined, ORIGIN));
    const { token } = (
      await done(
        owner.api("POST", "/v1/admin/tokens", {
          orgId: owner.orgId,
          name: "Audit",
          scopes: ["policies:read"],
        }),
      )
    ).json;
    // Both are good for what they are for.
    for (const bearer of [key, environmentCredential]) {
      await done(cloud.client({ authorization: `Bearer ${bearer}` })("GET", "/v1/issue-scopes"));
    }
    const input = { provider: "openai", label: "x", envVarName: "OPENAI_API_KEY", secret: SECRET };
    for (const headers of [
      {},
      ...[key, environmentCredential, token].map((bearer) => ({
        authorization: `Bearer ${bearer}`,
      })),
    ]) {
      const client = cloud.client(headers as Record<string, string>);
      expect((await client("GET", PATH)).status).toBe(401);
      expect((await client("PUT", PATH, input)).status).toBe(401);
      expect((await client("DELETE", `${PATH}/${id}`)).status).toBe(401);
    }
    expect(await listed(mia)).toMatchObject([{ id, envVarName: "ANTHROPIC_API_KEY" }]);
  });

  it("goes with its account", async () => {
    const gone = await instance.cloud.signUpAlone("Gone");
    await done(save(gone));
    await instance.rows(`delete from "user" where id = '${gone.id}'`);
    expect(await instance.rows(`select id from ${TABLE}`)).toEqual([]);
  });
});

describe("a sandbox", () => {
  let templates = 0;
  const addTemplate = async (config: object = {}) => {
    const slug = `template-${++templates}`;
    const made = await done(
      owner.api("POST", `/v1/admin/orgs/${owner.orgId}/sandbox-templates`, {
        name: slug,
        slug,
        driver: "webhook",
        provisionerUrl: provisioner.url,
        config,
        maxConcurrentPerUser: 20,
        maxConcurrentPerOrg: 500,
      }),
    );
    return { id: made.json.template.id as string, secret: made.json.signingSecret as string };
  };
  const launch = (by: CloudUser, templateId: string) =>
    by.api("POST", `/v1/orgs/${owner.orgId}/sandboxes`, { templateId, label: "Fix" });
  /** Everything the cloud keeps about sandboxes, and what it logged. */
  const kept = async () =>
    JSON.stringify([
      await instance.rows("select * from cabricode_sandbox_instances"),
      await instance.rows("select * from cabricode_sandbox_templates"),
      await instance.rows("select * from cabricode_audit_logs"),
      await instance.rows("select * from cabricode_webhook_deliveries"),
    ]);

  it("gets the keys of whoever launched it, and nobody else's", async () => {
    const template = await addTemplate();
    await done(save(mia));
    await done(
      save(mia, { provider: "custom", envVarName: "EXTRA", secret: "extra-secret-value" }),
    );
    await done(save(carl, { secret: OTHER_SECRET }));
    await done(save(owner, { envVarName: "OWNER_KEY", secret: "the-owners-key" }));

    const launched = await done(launch(mia, template.id));
    const [create] = provisioner.received as [Received];
    expect(isSignedWith(template.secret, create)).toBe(true);
    expect(create.json.providerEnv).toEqual({
      ANTHROPIC_API_KEY: SECRET,
      EXTRA: "extra-secret-value",
    });
    await done(launch(carl, template.id));
    expect(provisioner.received[1]!.json.providerEnv).toEqual({ ANTHROPIC_API_KEY: OTHER_SECRET });

    await done(mia.api("POST", `/v1/orgs/${owner.orgId}/sandboxes/${launched.json.id}/stop`));
    expect(provisioner.received[2]!.json).toMatchObject({ action: "stop" });
    expect(provisioner.received[2]!.body).not.toContain("providerEnv");
    for (const secret of [SECRET, OTHER_SECRET]) {
      expect(launched.text).not.toContain(secret);
      expect(await kept()).not.toContain(secret);
    }
  });

  it("gets none when there are none, or when its template turns that off", async () => {
    const [on, off] = [
      await addTemplate({ injectRequesterCredentials: true }),
      await addTemplate({ injectRequesterCredentials: false, persistentUserVolume: false }),
    ];
    await done(launch(mia, on.id));
    await done(save(mia));
    await done(launch(mia, off.id));
    for (const { json } of provisioner.received) expect(json).not.toHaveProperty("providerEnv");
    expect(provisioner.received[1]!.json.config).toMatchObject({
      injectRequesterCredentials: false,
      persistentUserVolume: false,
    });
    await done(launch(mia, on.id));
    expect(provisioner.received[2]!.json.providerEnv).toEqual({ ANTHROPIC_API_KEY: SECRET });
  });

  it("that fails keeps nothing of an answer that quotes the keys", async () => {
    const template = await addTemplate();
    // A name that the redaction of errors does not know.
    await done(save(mia, { provider: "custom", envVarName: "MODEL_ACCESS" }));
    for (const status of [500, 502, 302, 200]) {
      provisioner.state.answer = ({ body, json }) =>
        json.action === "create" ? { status, body: `cannot run ${body}` } : { status: 204 };
      const failed = await done(launch(mia, template.id));
      expect(failed.json.status).toBe("failed");
      expect(failed.text).not.toContain(SECRET);
      const asOwner = await done(owner.api("GET", `/v1/orgs/${owner.orgId}/sandboxes?all=true`));
      const { errorMessage } = asOwner.json.sandboxes.find(
        ({ id }: { id: string }) => id === failed.json.id,
      );
      expect(errorMessage).toMatch(status === 200 ? /not the JSON/ : new RegExp(`^HTTP ${status}`));
      expect(asOwner.text).not.toContain(SECRET);
    }
    expect(await kept()).not.toContain(SECRET);
  });

  it("that reports a failure keeps its message only when it got no keys", async () => {
    const template = await addTemplate();
    const off = await addTemplate({ injectRequesterCredentials: false });
    await done(save(mia, { provider: "custom", envVarName: "MODEL_ACCESS" }));
    const reportFailure = async ({ id: templateId, secret }: typeof template, error: string) => {
      const { id } = (await done(launch(mia, templateId))).json;
      const body = JSON.stringify({ instanceId: id, status: "failed", errorMessage: error });
      const at = epochSeconds();
      const reply = await instance.cloud.client({
        "content-type": "application/json",
        "x-cabricode-timestamp": String(at),
        "x-cabricode-signature-256": signWebhook(secret, at, body),
      })("POST", `/v1/sandboxes/${id}/callback`, body);
      expect(reply.status).toBe(204);
      const asOwner = await done(owner.api("GET", `/v1/orgs/${owner.orgId}/sandboxes?all=true`));
      expect(asOwner.text).not.toContain(SECRET);
      const logged = await instance.rows(
        `select metadata_json from cabricode_audit_logs where action = 'sandbox.failed' and target_id = '${id}'`,
      );
      const { status, errorMessage } = asOwner.json.sandboxes.find(
        (sandbox: { id: string }) => sandbox.id === id,
      );
      expect(status).toBe("failed");
      expect(logged.map(({ metadata_json }) => metadata_json.error)).toEqual([errorMessage]);
      return errorMessage as string;
    };
    expect(await reportFailure(template, `docker run -e MODEL_ACCESS=${SECRET} failed`)).toBe(
      "The provisioner reported a failure. See its log.",
    );
    const plain = await reportFailure(off, "disk full, API_KEY=sk-ant-REDACTED");
    expect(plain).toMatch(/^disk full/);
    expect(plain).not.toContain("sk-ant-REDACTED");
    expect(await kept()).not.toContain(SECRET);
  });

  it("is not launched with a key that cannot be read, such as one copied from someone", async () => {
    const template = await addTemplate();
    await done(save(mia));
    await done(save(carl, { secret: OTHER_SECRET }));
    await instance.rows(
      `update ${TABLE} set secret_encrypted =
         (select secret_encrypted from ${TABLE} where user_id = '${mia.id}')
       where user_id = '${carl.id}'`,
    );
    const count = async () =>
      (await instance.rows("select id from cabricode_sandbox_instances")).length;
    const before = await count();
    const refused = await launch(carl, template.id);
    expect(refused.status).toBe(409);
    expect(refused.text).toContain("ANTHROPIC_API_KEY");
    expect(refused.text).not.toContain(SECRET);
    expect(provisioner.received).toEqual([]);
    expect(await count()).toBe(before);
    await done(save(carl, { secret: OTHER_SECRET }));
    await done(launch(carl, template.id));
    expect(provisioner.received[0]!.json.providerEnv).toEqual({ ANTHROPIC_API_KEY: OTHER_SECRET });
  });

  it("refuses reserved environment variable names and multi-line secrets", async () => {
    for (const envVarName of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "CABRICODE_SANDBOX_LABEL"]) {
      const reply = await save(mia, { provider: "custom", envVarName });
      expect(reply.status).toBe(400);
    }
    for (const secret of ["two\nlines", "two\rlines", "null\0byte"]) {
      const reply = await save(mia, { provider: "custom", envVarName: "EXTRA", secret });
      expect(reply.status).toBe(400);
    }
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("keeps the limit however many are saved at once, without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const { cloud, rows } = await startInstance({}, database.db);
    const pat = await cloud.signUp("Pat");
    for (let index = 0; index < 28; index++) {
      await done(save(pat, { envVarName: `KEY_${index}` }));
    }
    const [replies] = await Promise.all([
      Promise.all(
        Array.from({ length: 16 }, (_, index) => save(pat, { envVarName: `NEW_${index}` })),
      ),
      cloud.run(reencryptSecrets),
    ]);
    const statuses = replies.map(({ status }) => status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(4);
    expect(statuses.filter((status) => status === 400)).toHaveLength(12);
    await done(pat.api("DELETE", `${PATH}/${(await listed(pat))[0].id}`));
    // The same new variable at once is one credential.
    const same = await Promise.all([1, 2, 3].map(() => save(pat, { envVarName: "SAME" })));
    expect(same.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(new Set(same.map(({ json }) => json.id)).size).toBe(1);
    expect(await rows(`select id from ${TABLE}`)).toHaveLength(32);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
