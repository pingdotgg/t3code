// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-wall-clock-in-tests -- makes the secrets, reads the cookies of browsers, and plays an authenticator app, which has only the clock.
/**
 * Changing `BETTER_AUTH_SECRET` and the key that machines trust, while people and machines go on.
 * The last part needs a PostgreSQL of its own, as TRD.md says under "Lock order", and is skipped
 * without.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";

import {
  type Cloud,
  type CloudUser,
  epochSeconds,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { startOidcProvider } from "@cabricode/cloud/testkit/oidcProvider";
import { isSignedWith, startWebhookReceiver } from "@cabricode/cloud/testkit/webhookReceiver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { signWebhook } from "../../apps/cloud/src/admin/webhookRequest.ts";
import { deliverPendingWebhooks } from "../../apps/cloud/src/admin/WebhookService.ts";
import { decryptAuthDataWithFallback } from "../../apps/cloud/src/auth/authDataCrypto.ts";
import * as CloudMintSigner from "../../apps/cloud/src/auth/CloudMintSigner.ts";
import {
  decryptSecret,
  decryptSecretWithFallback,
  encryptSecret,
} from "../../apps/cloud/src/auth/secretCrypto.ts";
import { totpCode, totpStepAt } from "../../apps/cloud/src/auth/totp.ts";
import * as CloudConfig from "../../apps/cloud/src/config.ts";
import * as CloudDb from "../../apps/cloud/src/db.ts";
import { reencryptSecrets } from "../../apps/cloud/src/reencryptSecrets.ts";
import { TEST_CONFIG } from "../../apps/cloud/src/testkit/cloudDb.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import {
  makeBrowser,
  startHost,
  startSecureCloud,
} from "../../apps/server/testkit/CabriCodeHost.ts";
import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const SLOW = 90_000;
const newSecret = () => Redacted.make(NodeCrypto.randomBytes(32).toString("hex"));
const [A, B, C] = [TEST_CONFIG.authSecret, newSecret(), newSecret()] as const;

const KEYS = "/v1/admin/instance/mint-keys";
interface MintKey {
  readonly keyId: string;
  readonly status: string;
  readonly retiredAt: string | null;
  readonly revokedAt: string | null;
}
const keysOf = async (reply: ReturnType<CloudUser["api"]>) =>
  (await done(reply)).json.keys as ReadonlyArray<MintKey>;
const jwtPart = (token: string, part: 0 | 1) =>
  JSON.parse(Buffer.from(token.split(".")[part]!, "base64url").toString());
/** As a machine that has followed none yet. */
const manifestsOf = async (cloud: Cloud, after = 0) => {
  const reply = await cloud.client()("GET", `/v1/cloud-mint-keys?after=${after}`);
  expect(reply.status).toBe(200);
  expect(reply.headers["cache-control"]).toContain("no-store");
  return (reply.json.manifests as ReadonlyArray<string>).map((manifest) => ({
    signer: jwtPart(manifest, 0).kid as string,
    generation: jwtPart(manifest, 1).gen as number,
    keys: (jwtPart(manifest, 1).keys as ReadonlyArray<{ kid: string }>).map(({ kid }) => kid),
  }));
};
/** The key that signs what the cloud asks of machines. */
const signerOf = async (cloud: Cloud) =>
  jwtPart(
    await cloud.run(
      Effect.flatMap(CloudMintSigner.CloudMintSigner, (mint) =>
        mint.sign({ typ: "test+jwt", payload: {} }),
      ),
    ),
    0,
  ).kid as string;
/** As if the rotations so far were a while ago. */
const letKeysSettle = (cloud: Pick<Cloud, "db">) =>
  cloud.db.execute(
    "update cabricode_mint_keys set created_at = created_at - interval '10 minutes'",
  );

describe("reading a secret", () => {
  const use = { purpose: "test", rowId: "row-1" };
  const plaintext = "the secret";
  const stored = encryptSecret(A, use, Redacted.make(plaintext));

  it("tries the current one, then each of the previous ones", () => {
    expect(decryptSecretWithFallback(A, [B], use, stored)).toEqual({
      plaintext,
      usedFallback: false,
    });
    expect(decryptSecretWithFallback(C, [B, A], use, stored)).toEqual({
      plaintext,
      usedFallback: true,
    });
    expect(decryptSecret(A, use, stored)).toBe(plaintext);
  });

  it("fails without the right one, and for another row or purpose with it", () => {
    expect(() => decryptSecretWithFallback(C, [B], use, stored)).toThrow();
    expect(() => decryptSecretWithFallback(B, [], use, stored)).toThrow();
    for (const other of [{ rowId: "row-2" }, { purpose: "other" }]) {
      expect(() => decryptSecretWithFallback(B, [A], { ...use, ...other }, stored)).toThrow();
    }
  });
});

describe("BETTER_AUTH_SECRET", () => {
  const publicOrigin = "http://127.0.0.1:8080";
  const slug = "olive-inc";
  const PROVIDER_KEY = "the-key-of-a-provider";
  let instance: Instance;
  let owner: CloudUser;
  let idp: Awaited<ReturnType<typeof startOidcProvider>>;
  let siem: Awaited<ReturnType<typeof startWebhookReceiver>>;
  let webhook: { readonly id: string; readonly secret: string };
  let provisioner: Awaited<ReturnType<typeof startWebhookReceiver>>;
  let template: { readonly id: string; readonly secret: string };
  let chatOps: { readonly url: string; readonly secret: string };
  let tess: CloudUser;
  let totpSecret: string;
  let ssoCookie: string;
  let keyId: string;
  const others: Array<Cloud> = [];

  const codeNow = () => totpCode(totpSecret, totpStepAt(Date.now()));
  const cookiesOf = (headers: NodeHttp.IncomingHttpHeaders) =>
    (headers["set-cookie"] ?? []).map((cookie) => cookie.split(";")[0]).join("; ");
  const ssoSignIn = async (cloud: Cloud) => {
    const started = await done(
      cloud.client({ origin: "http://app.test" })("POST", "/api/auth/sign-in/social", {
        provider: "acme",
        callbackURL: "http://app.test/",
      }),
    );
    const grace = { sub: "sub-grace", email: "grace@example.com", email_verified: true };
    const query = new URLSearchParams(idp.authorize(started.json.url, { ...grace, name: "Grace" }));
    const callback = await cloud.client({ cookie: cookiesOf(started.headers) })(
      "GET",
      `/api/auth/callback/acme?${query}`,
    );
    expect(callback.headers.location).toBe("http://app.test/");
    return cookiesOf(callback.headers);
  };
  const cloudWith = async (
    authSecret: Redacted.Redacted<string>,
    previousAuthSecrets: ReadonlyArray<Redacted.Redacted<string>> = [],
  ) => {
    const cloud = await startCloud(
      { publicOrigin, allowPublicSignup: true, authSecret, previousAuthSecrets },
      instance.cloud.db,
    );
    others.push(cloud);
    return cloud;
  };
  const reencryptWith = (
    authSecret: Redacted.Redacted<string>,
    previousAuthSecrets: ReadonlyArray<Redacted.Redacted<string>>,
  ) =>
    instance.cloud.run(
      reencryptSecrets.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(CloudDb.CloudDb, CloudDb.make(instance.cloud.db)),
            Layer.succeed(CloudConfig.CloudConfig, {
              ...TEST_CONFIG,
              authSecret,
              previousAuthSecrets,
            }),
          ),
        ),
      ),
    );
  /** Every encrypted column of the database. */
  const storedSecrets = () =>
    instance.rows(`
      select 'sso' as kind, provider_id as id, client_secret_encrypted as value from cabricode_sso_providers
      union all select 'access', id, access_token from account where access_token is not null
      union all select 'provider', id, secret_encrypted from cabricode_account_provider_credentials
      union all select 'chatops', id::text, secret_encrypted from cabricode_chatops_endpoints
      union all select 'jwks', id, private_key from jwks
      union all select 'mint', key_id, private_key_encrypted from cabricode_mint_keys
      union all select 'mfa', user_id, secret_encrypted from cabricode_user_mfa
      union all select 'policy', id::text, private_key_encrypted from cabricode_org_policy_keys
      union all select 'sandbox', id, secret_encrypted from cabricode_sandbox_templates
      union all select 'webhook', id::text, secret_encrypted from cabricode_webhooks
      order by 1, 2`);

  beforeAll(async () => {
    [instance, idp, siem, provisioner] = await Promise.all([
      startInstance({ publicOrigin }),
      startOidcProvider(),
      startWebhookReceiver(),
      startWebhookReceiver(),
    ]);
    const { cloud, root } = instance;
    owner = await cloud.signUp("Olive");
    await cloud.db.execute(`update organization set slug = '${slug}' where id = '${owner.orgId}'`);
    await done(
      root.api("POST", "/v1/admin/sso-providers", {
        providerId: "acme",
        issuer: idp.issuer,
        clientId: "cabricode",
        clientSecret: "the-client-secret",
        displayName: "Acme SSO",
        domains: ["example.com"],
        enabled: true,
        autoProvisionOrgId: owner.orgId,
      }),
    );
    await done(
      owner.api("PUT", `/v1/admin/orgs/${owner.orgId}/policy`, {
        document: { schemaVersion: 1, organization: "Acme" },
      }),
    );
    const created = await done(
      owner.api("POST", "/v1/admin/webhooks", {
        orgId: owner.orgId,
        name: "SIEM",
        url: siem.url,
        events: ["never.*"],
      }),
    );
    webhook = { id: created.json.webhook.id, secret: created.json.secret };
    provisioner.state.answer = () => ({
      status: 200,
      body: JSON.stringify({ externalId: "vm-1", status: "provisioning" }),
    });
    const made = await done(
      owner.api("POST", `/v1/admin/orgs/${owner.orgId}/sandbox-templates`, {
        name: "Node",
        slug: "node",
        driver: "webhook",
        provisionerUrl: provisioner.url,
        config: {},
        maxConcurrentPerUser: 20,
        maxConcurrentPerOrg: 20,
      }),
    );
    template = { id: made.json.template.id, secret: made.json.signingSecret };
    await done(
      owner.api("POST", `/v1/admin/orgs/${owner.orgId}/issue-scopes`, {
        key: "OPS",
        name: "Operations",
      }),
    );
    const endpoint = await done(
      owner.api("POST", `/v1/admin/orgs/${owner.orgId}/chatops-endpoints`, {
        scopeKey: "OPS",
        provider: "generic",
        name: "Alerts",
      }),
    );
    chatOps = {
      url: `/v1/integrations/chatops/${endpoint.json.endpoint.id}`,
      secret: endpoint.json.secret,
    };
    await done(
      owner.api("PUT", "/v1/account/provider-credentials", {
        provider: "anthropic",
        label: "Work",
        envVarName: "ANTHROPIC_API_KEY",
        secret: PROVIDER_KEY,
      }),
    );
    tess = await cloud.signUp("Tess");
    const setup = tess.api("POST", "/v1/account/mfa/setup", { currentPassword: PASSWORD });
    totpSecret = (await done(setup)).json.secret;
    await done(tess.api("POST", "/v1/account/mfa/verify", { code: codeNow() }));
    ssoCookie = await ssoSignIn(cloud);
    // What the releases before this one stored: the same, without the version of the secret.
    const bare = (column: string) => `regexp_replace(${column}, '\\$ba\\$[0-9]+\\$', '')`;
    for (const [table, column] of [
      ["cabricode_mint_keys", "private_key_encrypted"],
      ["jwks", "private_key"],
      ["account", "access_token"],
    ] as const) {
      await cloud.db.execute(`update ${table} set ${column} = ${bare(column)}`);
    }
    expect(JSON.stringify(await storedSecrets())).not.toContain("$ba$");
    keyId = await signerOf(cloud);
  });
  afterAll(async () => {
    for (const cloud of others) await cloud.stop();
    await Promise.all([instance.cloud.stop(), idp.stop(), siem.stop(), provisioner.stop()]);
  });

  /** Reads each kind of stored secret the way the server does when it needs it. */
  const everythingWorks = async (
    cloud: Cloud,
    authSecret: Redacted.Redacted<string>,
    previousAuthSecrets: ReadonlyArray<Redacted.Redacted<string>> = [],
  ) => {
    // The client secret of the provider.
    const cookie = await ssoSignIn(cloud);
    // The tokens of a linked account, and the key that signs session JWTs.
    const browser = cloud.client({ cookie, origin: "http://app.test" });
    const [linked] = await instance.rows(
      "select access_token from account where provider_id = 'acme'",
    );
    const tokenOf = decryptAuthDataWithFallback(
      authSecret,
      previousAuthSecrets,
      linked!.access_token,
    );
    expect((await tokenOf).plaintext).toBe("access");
    const { token } = (await done(browser("GET", "/api/auth/token"))).json;
    await done(cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs"));
    // The key of the org's policy.
    expect((await cloud.client()("GET", `/v1/policies/${slug}/policy.jwt`)).status).toBe(200);
    // The signing secret of the webhook.
    const api = cloud.client({ authorization: `Bearer ${owner.jwt}` });
    const test = await done(api("POST", `/v1/admin/webhooks/${webhook.id}/test`));
    await cloud.run(deliverPendingWebhooks);
    const sent = await siem.next(
      ({ headers }) => headers["x-cabricode-delivery"] === test.json.deliveryId,
    );
    expect(isSignedWith(webhook.secret, sent)).toBe(true);
    // The signing secret of the sandbox template, for what is sent and for what comes back.
    const launched = await done(
      api("POST", `/v1/orgs/${owner.orgId}/sandboxes`, { templateId: template.id, label: "Try" }),
    );
    expect(launched.json).toMatchObject({ status: "provisioning", errorMessage: null });
    const asked = await provisioner.next(({ json }) => json.instanceId === launched.json.id);
    expect(isSignedWith(template.secret, asked)).toBe(true);
    // The provider credential of whoever launches.
    expect(asked.json.providerEnv).toEqual({ ANTHROPIC_API_KEY: PROVIDER_KEY });
    const report = { instanceId: launched.json.id, status: "running" };
    const body = JSON.stringify(report);
    const timestamp = epochSeconds();
    const called = await cloud.client({
      "x-cabricode-timestamp": String(timestamp),
      "x-cabricode-signature-256": signWebhook(template.secret, timestamp, body),
    })("POST", `/v1/sandboxes/${launched.json.id}/callback`, report);
    expect(called.status, called.text).toBe(204);
    // The signing secret of the inbound ChatOps webhook.
    const alert = { title: `Disk full ${NodeCrypto.randomUUID()}` };
    const at = epochSeconds();
    const filed = await cloud.client({
      "x-cabricode-timestamp": String(at),
      "x-cabricode-signature-256": signWebhook(chatOps.secret, at, JSON.stringify(alert)),
    })("POST", chatOps.url, alert);
    expect(filed.status, filed.text).toBe(201);
    // The secret of an authenticator app. The clock has not moved on to its next code.
    await instance.rows("update cabricode_user_mfa set last_used_step = null");
    const visitor = cloud.client({ origin: "http://app.test" });
    const { challengeToken } = (
      await done(
        visitor("POST", "/api/auth/sign-in/email", { email: tess.email, password: PASSWORD }),
      )
    ).json;
    const entered = { challengeToken, code: codeNow() };
    const inside = await visitor("POST", "/v1/auth/mfa/complete", entered);
    expect(inside.status, inside.text).toBe(200);
    // The key that machines trust.
    expect(await signerOf(cloud)).toBe(keyId);
  };
  /** The JSON web token of someone who signed in before the change. */
  const stillSignedIn = async (cloud: Cloud) => {
    const statuses: Array<number> = [];
    for (const headers of [
      { cookie: ssoCookie },
      { authorization: `Bearer ${owner.sessionToken}` },
    ]) {
      const { status } = await cloud.client(headers)("GET", "/api/auth/token");
      statuses.push(status);
    }
    return statuses;
  };

  it(
    "changes without anything stored being lost, and the old one can go after `reencrypt-secrets`",
    async () => {
      const original = await storedSecrets();
      expect(original.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining([
          "sso",
          "access",
          "chatops",
          "jwks",
          "mfa",
          "mint",
          "policy",
          "provider",
          "sandbox",
          "webhook",
        ]),
      );
      await everythingWorks(instance.cloud, A);

      // Forgetting the old one is what operators did before, and still stops the start.
      await expect(cloudWith(B)).rejects.toThrow();

      const both = await cloudWith(B, [A]);
      await everythingWorks(both, B, [A]);
      expect(await stillSignedIn(both)).toEqual([200, 200]);
      // Going back works too, also with the new secret listed as a previous one.
      await everythingWorks(await cloudWith(A, [B]), A, [B]);

      const counts = await reencryptWith(B, [A]);
      expect(counts).toMatchObject({
        cabricode_sso_providers: { total: 1, reencrypted: 1 },
        cabricode_user_mfa: { total: 1, reencrypted: 1 },
        cabricode_account_provider_credentials: { total: 1, reencrypted: 1 },
        jwks: { total: 1, reencrypted: 1 },
        cabricode_mint_keys: { total: 1, reencrypted: 1 },
        cabricode_org_policy_keys: { total: 1, reencrypted: 1 },
        cabricode_sandbox_templates: { total: 1, reencrypted: 1 },
        cabricode_chatops_endpoints: { total: 1, reencrypted: 1 },
        cabricode_webhooks: { total: 1, reencrypted: 1 },
      });
      const moved = await storedSecrets();
      for (const row of moved) {
        expect(
          original.map(({ value }) => value),
          row.kind,
        ).not.toContain(row.value);
      }
      // The server that ran meanwhile reads what it did not write.
      await everythingWorks(both, B, [A]);

      const alone = await cloudWith(B);
      await everythingWorks(alone, B);
      expect(await stillSignedIn(alone)).toEqual([401, 401]);

      // Nothing is left to move, and nothing is written.
      const settled = await storedSecrets();
      for (const { reencrypted } of Object.values(await reencryptWith(B, [A]))) {
        expect(reencrypted).toBe(0);
      }
      expect(await storedSecrets()).toEqual(settled);
    },
    SLOW,
  );

  it("moves nothing when it cannot read one of them, and says which", async () => {
    const { db } = instance.cloud;
    await db.execute(
      `insert into cabricode_webhooks (id, name, url, secret_encrypted, events_json)
       values ('00000000-0000-4000-8000-000000000001', 'Odd', 'https://siem.invalid/', 'v1.AAAA.BBBB.CCCC', '[]')`,
    );
    const before = await storedSecrets();
    const failure = await reencryptWith(C, [B]).then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(failure).toContain("Nothing was changed.");
    expect(failure).toContain("00000000-0000-4000-8000-000000000001");
    expect(failure).not.toContain("CCCC");
    expect(await storedSecrets()).toEqual(before);
    await db.execute("delete from cabricode_webhooks where name = 'Odd'");
    expect(await reencryptWith(C, [B])).toMatchObject({
      cabricode_webhooks: { total: 1, reencrypted: 1 },
    });
  });
});

describe("the key that machines trust", () => {
  let instance: Instance;
  beforeAll(async () => {
    instance = await startInstance();
  });
  afterAll(() => instance.cloud.stop());

  it("is replaced without a gap, and the old one goes when it is revoked", async () => {
    const { cloud, root } = instance;
    const [first] = await keysOf(root.api("GET", KEYS));
    expect(first).toMatchObject({ status: "active", retiredAt: null, revokedAt: null });
    expect(await manifestsOf(cloud)).toEqual([]);
    await letKeysSettle(cloud);
    const inUse = await cloud.dpopClient(root);

    const rotated = await keysOf(root.api("POST", `${KEYS}/rotate`));
    expect(rotated).toMatchObject([
      { status: "active", retiredAt: null },
      { status: "retiring", keyId: first!.keyId, revokedAt: null },
    ]);
    const second = rotated[0]!;
    expect(JSON.stringify(rotated)).not.toMatch(/private/iu);
    const both = { signer: first!.keyId, generation: 1, keys: [second.keyId, first!.keyId] };
    expect(await manifestsOf(cloud)).toEqual([both]);

    // Machines look for new keys once a minute at most, so the old one signs until they have.
    expect(await signerOf(cloud)).toBe(first!.keyId);
    await letKeysSettle(cloud);
    expect(await signerOf(cloud)).toBe(second.keyId);
    // What the old key signed is still good: this gets as far as the machine that is not there.
    expect((await inUse("/v1/environments/nobody/connect")).json).not.toMatchObject({
      code: "auth_invalid",
      reason: "invalid_bearer",
    });

    const refused = await root.api("DELETE", `${KEYS}/${second.keyId}`);
    expect(refused.status).toBe(409);
    expect((await root.api("DELETE", `${KEYS}/unknown`)).status).toBe(404);
    expect(await manifestsOf(cloud)).toEqual([both]);

    expect(await keysOf(root.api("DELETE", `${KEYS}/${first!.keyId}`))).toMatchObject([
      { status: "active", keyId: second.keyId },
      { status: "revoked", keyId: first!.keyId },
    ]);
    expect((await root.api("DELETE", `${KEYS}/${first!.keyId}`)).status).toBe(409);
    // A machine that was away follows both steps; what it ends up with has no old key.
    const alone = { signer: second.keyId, generation: 2, keys: [second.keyId] };
    expect(await manifestsOf(cloud)).toEqual([both, alone]);
    expect(await manifestsOf(cloud, 1)).toEqual([alone]);
    expect((await inUse("/v1/environments/nobody/connect")).status).toBe(401);

    expect(await instance.audit("instance.mint_key_rotated")).toMatchObject([
      {
        orgId: null,
        actorUserId: root.id,
        targetId: second.keyId,
        metadata: { retiredKeyId: first!.keyId, generation: 1 },
      },
    ]);
    expect(await instance.audit("instance.mint_key_revoked")).toMatchObject([
      { actorUserId: root.id, targetId: first!.keyId, metadata: { generation: 2 } },
    ]);
  });

  it("is no business of an org's owner, admin or member", async () => {
    const { cloud } = instance;
    const owner = await cloud.signUp("Olive");
    const [admin, member] = [await cloud.signUp("Adam"), await cloud.signUp("Mia")];
    await cloud.join(owner, admin, "admin");
    await cloud.join(owner, member, "member");
    const before = await instance.rows("select * from cabricode_mint_keys order by key_id");
    const retiring = before[0]!.key_id;
    for (const who of [owner, admin, member]) {
      expect((await who.api("GET", KEYS)).status).toBe(403);
      expect((await who.api("POST", `${KEYS}/rotate`)).status).toBe(403);
      expect((await who.api("DELETE", `${KEYS}/${retiring}`)).status).toBe(403);
    }
    expect((await cloud.client()("GET", KEYS)).status).toBe(401);
    expect(await instance.rows("select * from cabricode_mint_keys order by key_id")).toEqual(
      before,
    );
  });

  it("is not replaced while machines would have to trust more than eight", async () => {
    const { cloud, root } = instance;
    while ((await manifestsOf(cloud)).at(-1)!.keys.length < 8) {
      await done(root.api("POST", `${KEYS}/rotate`));
    }
    expect((await root.api("POST", `${KEYS}/rotate`)).status).toBe(409);
    const oldest = (await manifestsOf(cloud)).at(-1)!.keys.at(-1)!;
    await done(root.api("DELETE", `${KEYS}/${oldest}`));
    await done(root.api("POST", `${KEYS}/rotate`));
  });
});

it(
  "a real machine goes on through a rotation, and catches up with one that it missed",
  async () => {
    const secure = await startSecureCloud();
    try {
      const { cloud } = secure;
      const owner = await cloud.signUp("Olive");
      await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${owner.id}'`);
      const host = await startHost(secure);
      const linked = await host.link(owner);
      const path = `/v1/environments/${host.environmentId}/connect`;
      const connect = async () => {
        const browser = makeBrowser(cloud, secure.publicOrigin);
        const reply = await (await cloud.dpopClient(owner, browser.key))(path);
        if (reply.status !== 200) return reply.status;
        const machine = browser.dial(reply.json.endpoint.httpBaseUrl);
        return (await machine.redeem(reply.json.credential)).status;
      };
      const online = { timeout: 20_000, interval: 200 };
      await expect.poll(connect, online).toBe(200);
      const first = await signerOf(cloud);
      await letKeysSettle(cloud);

      // It has just looked for new keys, and will not for a minute.
      await done(owner.api("POST", `${KEYS}/rotate`));
      expect(await connect()).toBe(200);

      await host.goOffline();
      await letKeysSettle(cloud);
      await done(owner.api("DELETE", `${KEYS}/${first}`));
      await done(owner.api("POST", `${KEYS}/rotate`));
      await letKeysSettle(cloud);
      const [active] = await keysOf(owner.api("GET", KEYS));
      expect(await signerOf(cloud)).toBe(active!.keyId);
      await host.start();
      await expect.poll(connect, online).toBe(200);
      expect(linked.cloudMintPublicKey).toContain("BEGIN PUBLIC KEY");
      await host.goOffline();
    } finally {
      await secure.stop();
    }
  },
  SLOW,
);

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  const MIGRATION = "20261229202830";

  it("migrates a new database and one that is in use, and keeps the key machines trust", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, MIGRATION),
    ]);
    await used.db.execute(
      `insert into cabricode_mint_keys (key_id, public_key, private_key_encrypted) values ('k1', 'pem', 'hex')`,
    );
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    const rowsOf = async (database: typeof used, query: string) =>
      ((await database.db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
    expect(await rowsOf(used, "select * from cabricode_mint_keys")).toMatchObject([
      { key_id: "k1", private_key_encrypted: "hex", retired_at: null, revoked_at: null },
    ]);
    const indexes =
      "select indexname, indexdef from pg_indexes where tablename like 'cabricode_mint%' order by 1";
    expect(await rowsOf(used, indexes)).toEqual(await rowsOf(fresh, indexes));
    // One active key, and none that is revoked without having been retired.
    await expect(
      used.db.execute(
        `insert into cabricode_mint_keys (key_id, public_key, private_key_encrypted) values ('k2', 'pem', 'hex')`,
      ),
    ).rejects.toThrow();
    await expect(
      used.db.execute("update cabricode_mint_keys set revoked_at = now()"),
    ).rejects.toThrow();
    expect(await Promise.all([fresh.drop(), used.drop()])).toEqual([0, 0]);
  });

  it(
    "has one active key however many replace it at once, without a deadlock",
    async () => {
      const database = await createDatabase(SERVER);
      await database.upgrade();
      const instance = await startInstance({}, database.db);
      // Another server on the same database, as while one replaces the other.
      const second = await startCloud({}, database.db);
      const { cloud, root } = instance;
      const elsewhere = second.client({ authorization: `Bearer ${root.jwt}` });
      const statuses: Array<number> = [];
      const actives = async () =>
        (await instance.rows("select key_id from cabricode_mint_keys where retired_at is null"))
          .length;
      let running = true;
      const watcher = (async () => {
        while (running) expect(await actives()).toBe(1);
      })();
      const reencrypt = () =>
        cloud.run(reencryptSecrets).then(
          () => 200,
          () => 500,
        );
      await Promise.all(
        Array.from({ length: 12 }, async (_, worker) => {
          const api = worker % 2 === 0 ? root.api : elsewhere;
          for (let turn = 0; turn < 8; turn++) {
            const rotated = await api("POST", `${KEYS}/rotate`);
            statuses.push(rotated.status);
            const { keys } = (await api("GET", KEYS)).json as { keys: ReadonlyArray<MintKey> };
            const retiring = keys.filter(({ status }) => status === "retiring");
            const oldest = retiring.at(-1 - (worker % 2));
            if (oldest) statuses.push((await api("DELETE", `${KEYS}/${oldest.keyId}`)).status);
            if (turn % 4 === 0) statuses.push(await reencrypt());
            await signerOf(worker % 2 === 0 ? cloud : second);
          }
        }),
      );
      running = false;
      await watcher;
      expect(new Set(statuses)).toEqual(new Set([200, 409]));

      // Every step is signed by a key of the one before it, so any machine can follow.
      const manifests = await manifestsOf(cloud);
      expect(manifests.map(({ generation }) => generation)).toEqual(manifests.map((_, i) => i + 1));
      for (const [index, { signer }] of manifests.entries()) {
        if (index > 0) expect(manifests[index - 1]!.keys).toContain(signer);
      }
      const trusted = await instance.rows(
        "select key_id from cabricode_mint_keys where revoked_at is null",
      );
      expect(manifests.at(-1)!.keys.toSorted()).toEqual(
        trusted.map(({ key_id }) => key_id as string).toSorted(),
      );
      expect(await actives()).toBe(1);
      await second.stop();
      await cloud.stop();
      expect(await database.drop()).toBe(0);
    },
    SLOW,
  );
});
