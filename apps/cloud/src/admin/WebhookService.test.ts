import type * as NodeDns from "node:dns";

import { eq, sql } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { recordAudit } from "../auth/audit.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { auditLogs, webhookDeliveries, webhooks } from "../persistence/schema.ts";
import {
  isSignedWith,
  startWebhookReceiver,
  startWebhookService,
  type WebhookReceiver,
} from "../testkit/webhookReceiver.ts";
import type { AdminCaller } from "./guards.ts";
import { lookupWithin, webhookUrlProblem } from "./webhookRequest.ts";
import { pruneWebhookDeliveries } from "./WebhookService.ts";

const ACME = "org-acme" as never;
const OTHER = "org-other" as never;
const callerOf = (userId: string, superadmin = false): AdminCaller => ({
  principal: {
    userId,
    email: `${userId}@example.com`,
    instanceRole: superadmin ? "superadmin" : "user",
    orgMemberships: superadmin ? [] : [{ orgId: ACME, role: "admin" }],
  },
  headers: null,
});
const root = callerOf("root", true);
const ada = callerOf("ada");

let running: Awaited<ReturnType<typeof startWebhookService>>;
let db: (typeof running)["db"];
let siem: WebhookReceiver;
beforeAll(async () => {
  [siem, running] = await Promise.all([
    startWebhookReceiver(),
    startWebhookService("http://127.0.0.1:8080"),
  ]);
  db = running.db;
  const at = DateTime.toDateUtc(DateTime.makeUnsafe(0));
  await db.insert(user).values(
    ["root", "ada"].map((id) => ({
      id,
      name: id,
      email: `${id}@example.com`,
      role: id === "root" ? "superadmin" : "user",
      createdAt: at,
      updatedAt: at,
    })),
  );
  await db
    .insert(organization)
    .values([ACME, OTHER].map((id) => ({ id, name: id, slug: id, createdAt: at })));
  await db
    .insert(member)
    .values({ id: "m", userId: "ada", organizationId: ACME, role: "admin", createdAt: at });
});
afterAll(() => Promise.all([running.stop(), siem.stop()]));
beforeEach(async () => {
  await db.delete(webhooks);
  siem.received.length = 0;
  siem.state.answer = { status: 204 };
});

const service: (typeof running)["use"] = (use) => running.use(use);
const deliver = () => service((all) => all.deliverPending);
const create = (caller: AdminCaller, input: { events?: Array<string>; orgId?: never | null }) =>
  service((all) =>
    all.create(caller, {
      name: "SIEM",
      url: siem.url,
      events: input.events ?? ["*"],
      orgId: input.orgId === undefined ? ACME : input.orgId,
    }),
  );
const record = (action: string, orgId: string | null = ACME, metadata = {}) =>
  recordAudit(db, { action, orgId, actorUserId: "ada", targetId: "t-1", metadata });
const makeDue = () => db.update(webhookDeliveries).set({ nextAttemptAt: sql`now()` });
const deliveries = () =>
  db.select().from(webhookDeliveries).orderBy(webhookDeliveries.createdAt, webhookDeliveries.id);
const stored = async (id: string) =>
  (await db.select().from(webhooks).where(eq(webhooks.id, id)))[0]!;
const actionsReceived = () => siem.received.map(({ json }) => json.action as string).toSorted();

describe("a delivery", () => {
  it("is the audit entry, signed with the secret that was shown once", async () => {
    const { webhook, secret } = await create(ada, {});
    expect(secret).toMatch(/^whsec_[\w-]{43}$/);
    const row = await stored(webhook.id);
    expect(JSON.stringify([row, webhook, await db.select().from(auditLogs)])).not.toContain(secret);

    await record("member.removed", ACME, { note: "naïve ✓" });
    await deliver();
    const [request, ...more] = siem.received;
    expect(more).toEqual([]);
    const [sent] = await deliveries();
    const [entry] = await db.select().from(auditLogs).where(eq(auditLogs.id, sent!.auditLogId!));
    expect(request!.json).toEqual({
      id: entry!.id,
      action: "member.removed",
      orgId: ACME,
      actorUserId: "ada",
      actorEmail: "ada@example.com",
      targetType: null,
      targetId: "t-1",
      ipAddress: null,
      userAgent: null,
      metadata: { note: "naïve ✓" },
      createdAt: entry!.createdAt.toISOString(),
    });
    expect(request!.headers).toMatchObject({
      "content-type": "application/json",
      "x-cabricode-delivery": sent!.id,
    });
    const age =
      sent!.deliveredAt!.getTime() / 1_000 - Number(request!.headers["x-cabricode-timestamp"]);
    expect(Math.abs(age)).toBeLessThan(30);
    expect(isSignedWith(secret, request!)).toBe(true);
    expect(isSignedWith(`${secret}x`, request!)).toBe(false);
    expect(isSignedWith(secret, { ...request!, body: `${request!.body} ` })).toBe(false);
    expect(sent).toMatchObject({ status: "delivered", attemptCount: 1, responseStatus: 204 });
    expect(await stored(webhook.id)).toMatchObject({
      failureCount: 0,
      lastError: null,
      lastDeliveredAt: expect.any(Date),
    });
    await deliver();
    expect(siem.received).toHaveLength(1);
  });

  it("goes to the webhooks that asked for it, and never outside their org", async () => {
    const queuedFor = async (action: string, orgId: string | null) => {
      await db.delete(webhookDeliveries);
      await record(action, orgId);
      return (await deliveries()).map(({ webhookId }) => names.get(webhookId)).toSorted();
    };
    const names = new Map<string, string>();
    for (const [name, caller, orgId, events] of [
      ["all", ada, ACME, ["*"]],
      ["members", ada, ACME, ["member.*"]],
      ["exact", ada, ACME, ["org.policy_updated", "member.left"]],
      ["instance", root, null, ["*"]],
      ["other", root, OTHER, ["*"]],
      ["off", ada, ACME, ["*"]],
    ] as const) {
      const { webhook } = await create(caller, { events: [...events], orgId: orgId as never });
      names.set(webhook.id, name);
      if (name === "off") {
        await service((all) => all.update(ada, webhook.id, { enabled: false }));
      }
    }
    expect(await queuedFor("member.removed", ACME)).toEqual(["all", "instance", "members"]);
    expect(await queuedFor("member.left", ACME)).toEqual(["all", "exact", "instance", "members"]);
    expect(await queuedFor("org.policy_updated", ACME)).toEqual(["all", "exact", "instance"]);
    expect(await queuedFor("members.x", ACME)).toEqual(["all", "instance"]);
    expect(await queuedFor("member.removed", OTHER)).toEqual(["instance", "other"]);
    expect(await queuedFor("instance.bootstrapped", null)).toEqual(["instance"]);
    // What sending leads to must not lead to more sending.
    expect(await queuedFor("webhook.tested", ACME)).toEqual([]);
    expect(await queuedFor("webhook.delivery_replayed", ACME)).toEqual([]);

    const suspend = (on: boolean) =>
      db
        .update(organization)
        .set({ suspendedAt: on ? sql`now()` : null })
        .where(eq(organization.id, ACME));
    await db.delete(webhookDeliveries);
    await record("member.removed");
    await suspend(true);
    // The instance's own webhook still hears of it. The org's wait, those queued before included.
    expect(await queuedFor("organization.suspended", ACME)).toEqual(["instance"]);
    await suspend(false);
    await record("member.added");
    await suspend(true);
    await deliver();
    expect(actionsReceived()).toEqual(["member.added", "organization.suspended"]);
    await suspend(false);
    await deliver();
    expect(siem.received).toHaveLength(4);
  });

  it("is rolled back with the change it is about", async () => {
    await create(ada, {});
    const failing = db.transaction(async (tx) => {
      await recordAudit(tx, { action: "member.removed", orgId: ACME });
      throw new Error("no");
    });
    await expect(failing).rejects.toThrow("no");
    expect(await deliveries()).toEqual([]);
  });

  it("is tried again after a failure, later each time, and given up after five", async () => {
    const { webhook } = await create(ada, {});
    await record("member.removed");
    siem.state.answer = { status: 500, body: `down\0${"x".repeat(5_000)}` };
    const waits = [10, 30, 120, 600];
    for (const [index, seconds] of waits.entries()) {
      await deliver();
      // Not due yet.
      await deliver();
      expect(siem.received).toHaveLength(index + 1);
      const [row] = await deliveries();
      expect(row).toMatchObject({
        status: "pending",
        attemptCount: index + 1,
        responseStatus: 500,
        lastError: expect.stringMatching(/^HTTP 500: downx+$/),
      });
      expect(row!.lastError!.length).toBeLessThanOrEqual(2_048 + 10);
      const [due] = await db
        .select({
          wait: sql<number>`extract(epoch from ${webhookDeliveries.nextAttemptAt} - now())`,
        })
        .from(webhookDeliveries);
      const wait = Number(due!.wait);
      expect(wait).toBeGreaterThan(seconds - 10);
      expect(wait).toBeLessThanOrEqual(seconds + 1);
      await makeDue();
    }
    await deliver();
    expect((await deliveries())[0]).toMatchObject({ status: "failed", attemptCount: 5 });
    expect((await stored(webhook.id)).failureCount).toBe(5);
    await makeDue();
    await deliver();
    expect(siem.received).toHaveLength(5);

    // By hand, it starts over, under the same id.
    siem.state.answer = { status: 200 };
    const deliveryId = (await deliveries())[0]!.id;
    const target = { webhookId: webhook.id, deliveryId };
    expect(await service((all) => all.replayDelivery(ada, target))).toMatchObject({
      status: "pending",
      attemptCount: 0,
    });
    await deliver();
    expect(siem.received.at(-1)!.headers["x-cabricode-delivery"]).toBe(deliveryId);
    expect((await deliveries())[0]).toMatchObject({ status: "delivered", lastError: null });
    expect(await stored(webhook.id)).toMatchObject({ failureCount: 0, lastError: null });
  });

  it("that fails holds back the rest of its webhook only until the next round", async () => {
    await create(ada, {});
    await record("member.removed");
    await record("member.added");
    siem.state.answer = { status: 503 };
    await deliver();
    expect(siem.received).toHaveLength(1);
    siem.state.answer = { status: 200 };
    await deliver();
    expect(siem.received).toHaveLength(2);
    expect((await deliveries()).map(({ status }) => status).toSorted()).toEqual([
      "delivered",
      "pending",
    ]);
  });

  it("follows no redirect", async () => {
    await create(ada, {});
    await record("member.removed");
    siem.state.answer = { status: 302, headers: { location: `${siem.url}/elsewhere` } };
    await deliver();
    expect(siem.received).toHaveLength(1);
    expect((await deliveries())[0]).toMatchObject({
      status: "pending",
      responseStatus: 302,
      lastError: expect.stringContaining("redirect"),
    });
  });

  it("goes when its retention ends, and takes nothing else along", async () => {
    await create(ada, {});
    await record("member.removed");
    await record("member.added");
    const [old] = await deliveries();
    await db
      .update(webhookDeliveries)
      .set({ createdAt: sql`now() - interval '31 days'` })
      .where(eq(webhookDeliveries.id, old!.id));
    await pruneWebhookDeliveries(db, 365);
    expect(await deliveries()).toHaveLength(1);
    // Pruning the audit log keeps the delivery that was made from it.
    await db.delete(auditLogs);
    expect((await deliveries())[0]).toMatchObject({ auditLogId: null });
  });
});

describe("a test", () => {
  it("is signed, sent at once, never retried, and works while the webhook is off", async () => {
    const { webhook, secret } = await create(ada, {});
    await service((all) => all.update(ada, webhook.id, { enabled: false }));
    const good = await service((all) => all.test(ada, webhook.id));
    expect(good).toEqual({
      ok: true,
      statusCode: 204,
      error: null,
      deliveryId: expect.any(String),
    });
    const [request] = siem.received;
    expect(request!.json).toMatchObject({ action: "webhook.test", orgId: ACME });
    expect(request!.headers["x-cabricode-delivery"]).toBe(good.deliveryId);
    expect(isSignedWith(secret, request!)).toBe(true);

    siem.state.answer = { status: 401, body: "who?" };
    expect(await service((all) => all.test(ada, webhook.id))).toMatchObject({
      ok: false,
      statusCode: 401,
      error: "HTTP 401: who?",
    });
    expect((await deliveries()).map(({ status }) => status)).toEqual(["delivered", "failed"]);
  });

  it("says when nobody answers", async () => {
    const { webhook } = await create(ada, {});
    await db
      .update(webhooks)
      .set({ url: "http://127.0.0.1:1/" })
      .where(eq(webhooks.id, webhook.id));
    expect(await service((all) => all.test(ada, webhook.id))).toMatchObject({
      ok: false,
      statusCode: null,
      error: expect.stringContaining("ECONNREFUSED"),
    });
  });
});

describe("a webhook's address", () => {
  const PRIVATE = [
    "https://10.0.0.1/",
    "https://172.16.0.1/",
    "https://172.31.255.255/",
    "https://192.168.1.1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://0x0a.1/",
    "https://167772161/",
    "https://[fc00::1]/",
    "https://[fd12::1]/",
    "https://[fe80::1]/",
    "https://[::]/",
    "https://[::ffff:169.254.169.254]/",
    "https://[64:ff9b::a9fe:a9fe]/",
    "https://224.0.0.1/",
    "https://255.255.255.255/",
  ];
  const LOOPBACK = ["http://127.0.0.1:9/", "http://localhost/", "https://[::1]/"];

  it("is on the public internet, over HTTPS", () => {
    for (const loopback of [false, true]) {
      for (const url of PRIVATE) {
        expect(webhookUrlProblem(url, { loopback }), url).toContain("private network");
      }
      for (const url of ["http://siem.example.com/", "ftp://siem.example.com/"]) {
        expect(webhookUrlProblem(url, { loopback }), url).toContain("https://");
      }
      expect(webhookUrlProblem("https://user:pass@siem.example.com/", { loopback })).toContain(
        "password",
      );
      expect(webhookUrlProblem("nonsense", { loopback })).toContain("not a URL");
      expect(webhookUrlProblem("https://siem.example.com/hook?a=1", { loopback })).toBeUndefined();
    }
    for (const url of LOOPBACK) {
      expect(webhookUrlProblem(url, { loopback: false }), url).toContain("private network");
      expect(webhookUrlProblem(url, { loopback: true }), url).toBeUndefined();
    }
  });

  it("must not be a name that leads into a private network, not even in part", async () => {
    const resolve = (addresses: ReadonlyArray<string>, all: boolean, loopback = false) => {
      const answer = addresses.map((address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      }));
      const dns = ((_name: string, _options: object, done: (...result: Array<unknown>) => void) =>
        done(null, answer)) as unknown as typeof NodeDns.lookup;
      return new Promise((settle) => {
        lookupWithin({ loopback }, dns)("siem.example.com", { all }, (error, found) =>
          settle(error ? error.message : found),
        );
      });
    };
    for (const all of [false, true]) {
      for (const bad of ["10.0.0.1", "169.254.169.254", "127.0.0.1", "::1", "fd00:ec2::254"]) {
        expect(await resolve([bad], all), bad).toContain("private network");
        expect(await resolve(["93.184.215.14", bad], all), bad).toContain("private network");
      }
    }
    expect(await resolve([], true)).toContain("no address");
    expect(await resolve(["93.184.215.14"], false)).toBe("93.184.215.14");
    expect(await resolve(["93.184.215.14"], true)).toEqual([
      { address: "93.184.215.14", family: 4 },
    ]);
    expect(await resolve(["127.0.0.1"], false, true)).toBe("127.0.0.1");
    expect(await resolve(["10.0.0.1"], false, true)).toContain("private network");
  });

  it("is refused when it is entered, and checked again on every attempt", async () => {
    const publicly = await startWebhookService("https://cloud.example.com");
    try {
      await publicly.db.insert(user).values({
        id: "root",
        name: "root",
        email: "root@example.com",
        role: "superadmin",
        updatedAt: sql`now()`,
      });
      const input = { name: "SIEM", events: ["*"], orgId: null };
      for (const url of [...PRIVATE, ...LOOPBACK, siem.url]) {
        const refusal = await publicly.use((all) =>
          Effect.flip(all.create(root, { ...input, url })),
        );
        expect(refusal._tag, url).toBe("CabriCodeValidationError");
      }
      const { webhook } = await publicly.use((all) =>
        all.create(root, { ...input, url: "https://a.example/" }),
      );
      const change = await publicly.use((all) =>
        Effect.flip(all.update(root, webhook.id, { url: siem.url })),
      );
      expect(change._tag).toBe("CabriCodeValidationError");
      // As if the address had been entered before the server had this rule.
      await publicly.db.update(webhooks).set({ url: siem.url });
      const tested = await publicly.use((all) => all.test(root, webhook.id));
      expect(tested).toMatchObject({ ok: false, statusCode: null });
      expect(siem.received).toEqual([]);
    } finally {
      await publicly.stop();
    }
  });
});
