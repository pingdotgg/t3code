import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import worker from "./worker.mjs";

const test = NodeTest.test;
const assert = NodeAssert;
const fixedNow = 1_800_000_000_000;
NodeTest.mock.timers.enable({ apis: ["Date"], now: fixedNow });
const originalFetch = globalThis.fetch;
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
]);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString("base64")}\n-----END PRIVATE KEY-----`;
function setup() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(
    NodeFS.readFileSync(
      new URL("./migrations/0001_notification_events.sql", import.meta.url),
      "utf8",
    ),
  );
  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return db.prepare(sql).get(...args) ?? null;
            },
            async run() {
              const result = db.prepare(sql).run(...args);
              return { meta: { changes: Number(result.changes) } };
            },
          };
        },
      };
    },
  };
  return {
    db,
    env: {
      DB,
      PUBLISH_TOKEN: "secret",
      HALO_ENVIRONMENT_ID: "env/1",
      HALO_DEVICE_TOKEN: "ab".repeat(32),
      APNS_KEY_ID: "keyid",
      APNS_PRIVATE_KEY: pem,
    },
  };
}
const event = {
  environmentId: "env/1",
  threadId: "thread/with spaces",
  eventId: "event:1",
  kind: "completed",
  occurredAt: fixedNow,
};
const req = (value = event, auth = "Bearer secret") =>
  new Request("https://example.test/v1/events", {
    method: "POST",
    headers: { authorization: auth },
    body: JSON.stringify(value),
  });
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("signs and sends generic navigation payload and deduplicates", async () => {
  const { env } = setup();
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, `https://api.push.apple.com/3/device/${env.HALO_DEVICE_TOKEN}`);
    assert.equal(opts.headers["apns-topic"], "com.columbuslabs.halo");
    assert.equal(opts.headers["apns-push-type"], "alert");
    assert.ok(Number(opts.headers["apns-expiration"]) <= Math.floor(fixedNow / 1000) + 300);
    const [header, claims, signature] = opts.headers.authorization.slice(7).split(".");
    assert.equal(JSON.parse(Buffer.from(header, "base64url")).kid, "keyid");
    assert.equal(JSON.parse(Buffer.from(claims, "base64url")).iss, "78PXX669LQ");
    assert.equal(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        pair.publicKey,
        Buffer.from(signature, "base64url"),
        new TextEncoder().encode(`${header}.${claims}`),
      ),
      true,
    );
    const payload = JSON.parse(opts.body);
    assert.equal(payload.body.deepLink, "/threads/env%2F1/thread%2Fwith%20spaces");
    assert.ok(!opts.body.includes(event.eventId));
    return new Response(null, { status: 200 });
  };
  assert.equal((await worker.fetch(req(), env)).status, 200);
  const duplicate = await worker.fetch(req(), env);
  assert.deepEqual(await duplicate.json(), { status: "duplicate" });
  assert.equal(calls, 1);
});

test("concurrent delivery is leased; retryable response can be retried", async () => {
  const { env } = setup();
  let release, started;
  const begun = new Promise((r) => {
    started = r;
  });
  globalThis.fetch = async () => {
    started();
    return await new Promise((r) => {
      release = r;
    });
  };
  const first = worker.fetch(req(), env);
  await begun;
  assert.equal((await worker.fetch(req(), env)).status, 409);
  release(new Response(null, { status: 503 }));
  assert.equal((await first).status, 503);
  globalThis.fetch = async () => new Response(null, { status: 200 });
  assert.equal((await worker.fetch(req(), env)).status, 200);
});

test("permanent APNs failures remain non-2xx; lease expiry recovers", async () => {
  const { env, db } = setup();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { status: 410 });
  };
  assert.equal((await worker.fetch(req(), env)).status, 422);
  assert.equal((await worker.fetch(req(), env)).status, 422);
  assert.equal(calls, 1);
  db.exec("UPDATE notification_events SET status='sending', lease_until=0");
  globalThis.fetch = async () => new Response(null, { status: 200 });
  assert.equal((await worker.fetch(req(), env)).status, 200);
});

test("rejects unauthorized, malformed, foreign, and oversized events", async () => {
  const { env } = setup();
  assert.equal((await worker.fetch(req(event, "Bearer wrong"), env)).status, 401);
  for (const value of [
    { ...event, extra: "x" },
    { ...event, kind: "unknown" },
    { ...event, environmentId: "other" },
    { ...event, threadId: "\ud800" },
    { ...event, occurredAt: 1.5 },
    { ...event, threadId: "🙂".repeat(257) },
  ]) {
    assert.equal((await worker.fetch(req(value), env)).status, 400);
  }
});

test("old events expire without delivery and APNs expiry derives from event time", async () => {
  const { env } = setup();
  let calls = 0;
  globalThis.fetch = async (_url, opts) => {
    calls++;
    assert.equal(
      opts.headers["apns-expiration"],
      String(Math.floor((event.occurredAt + 300_000) / 1000)),
    );
    return new Response(null, { status: 200 });
  };
  assert.deepEqual(
    await (await worker.fetch(req({ ...event, occurredAt: fixedNow - 301_000 }), env)).json(),
    { status: "stale" },
  );
  assert.equal(calls, 0);
  assert.equal((await worker.fetch(req(), env)).status, 200);
  assert.equal(calls, 1);
});

test("reuses provider JWT and handles sanitized APNs token errors", async () => {
  const { env } = setup();
  const tokens = [];
  globalThis.fetch = async (_url, opts) => {
    tokens.push(opts.headers.authorization);
    return new Response(null, { status: 200 });
  };
  await worker.fetch(req({ ...event, eventId: "cache1" }), env);
  await worker.fetch(req({ ...event, eventId: "cache2" }), env);
  assert.equal(tokens[0], tokens[1]);
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ reason: "ExpiredProviderToken" }), { status: 403 });
  const retry = await worker.fetch(req({ ...event, eventId: "expired-token" }), env);
  assert.equal(retry.status, 503);
  assert.equal((await retry.json()).reason, "ExpiredProviderToken");
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
  const terminal = await worker.fetch(req({ ...event, eventId: "bad-device" }), env);
  assert.equal(terminal.status, 422);
  assert.equal((await terminal.json()).reason, "Unregistered");
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ reason: "secret-token-injected" }), { status: 403 });
  const unknown = await worker.fetch(req({ ...event, eventId: "bad-reason" }), env);
  assert.deepEqual(await unknown.json(), { error: "permanent_failure" });
});
