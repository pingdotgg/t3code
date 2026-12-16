// oxlint-disable-next-line effecttsgo/node-builtin-import -- Tests sign payloads with node's HMAC.
import * as NodeCrypto from "node:crypto";
import type { IssueTrackerAccountId } from "@t3tools/contracts";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as JiraAgentPoller from "./JiraAgentPoller.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import * as JiraAgentWebhook from "./JiraAgentWebhook.ts";
import { accountRow, memoryStore } from "./testKit.ts";

const TOKEN = "path-token";
const SECOND = "acct-2" as IssueTrackerAccountId;
const SECRET = "webhook-secret";
const body = JSON.stringify({
  webhookEvent: "comment_created",
  issue: { key: "ENG-7", id: "10007", fields: { summary: "ignored", labels: ["ignored"] } },
  comment: { body: "/j4 ignored" },
});

const sign = (text: string, secret = SECRET) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(text).digest("hex")}`;

const harness = (policy?: Parameters<typeof ManagedPolicy.layerTest>[0]) => {
  const woken: Array<{ issueKey: string; stored: number }> = [];
  const poller = Layer.effect(
    JiraAgentPoller.JiraAgentPoller,
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      return JiraAgentPoller.JiraAgentPoller.of({
        wake: (input) =>
          store.unprocessedDeliveries(0).pipe(
            Effect.tap((rows) =>
              Effect.sync(() => void woken.push({ issueKey: input.issueKey, stored: rows.length })),
            ),
            Effect.asVoid,
          ),
        pollOnce: () => Effect.die("unused"),
        processIssue: () => Effect.die("unused"),
        shouldRun: Effect.succeed(false),
        run: Effect.void,
      });
    }),
  ).pipe(Layer.provide(memoryStore));
  const layer = JiraAgentWebhook.layer.pipe(
    Layer.provideMerge(memoryStore),
    Layer.provide(poller),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provide(PlatformNodeCrypto.layerMac),
    Layer.provide(PlatformNodeCrypto.layerDigest),
  );
  return { woken, layer };
};

const withAccount = (overrides: Parameters<typeof accountRow>[0] = {}) =>
  Effect.gen(function* () {
    const store = yield* JiraAgentStore.JiraAgentStore;
    yield* store.upsertAccount(accountRow(), "2026-01-01T00:00:00.000Z");
    yield* store.patchAccount(
      null,
      { hookToken: TOKEN, webhookSecret: SECRET, webhookMode: "registered", ...overrides },
      "2026-01-01T00:00:00.000Z",
    );
    yield* store.setEnabled(true);
    return store;
  });

describe("JiraAgentWebhookIngress", () => {
  it.effect(
    "stores the delivery before waking the poller, and accepts with a valid signature",
    () => {
      const h = harness();
      return Effect.gen(function* () {
        const store = yield* withAccount();
        const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
        const result = yield* ingress.handleDelivery({
          token: TOKEN,
          rawBody: new TextEncoder().encode(body),
          signatureHeader: sign(body),
        });
        assert.deepStrictEqual(result, { _tag: "accepted", accountId: null, issueKey: "ENG-7" });
        assert.deepStrictEqual(h.woken, [{ issueKey: "ENG-7", stored: 1 }]);
        const rows = yield* store.unprocessedDeliveries(0);
        assert.deepStrictEqual(
          rows.map((row) => row.issueKey),
          ["ENG-7"],
        );
        assert.notStrictEqual((yield* store.getAccount(null))?.lastDeliveryAt, null);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("rejects a missing or wrong signature when a secret is set, without storing", () => {
    const h = harness();
    return Effect.gen(function* () {
      const store = yield* withAccount();
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const send = (signatureHeader: string | undefined) =>
        ingress.handleDelivery({
          token: TOKEN,
          rawBody: new TextEncoder().encode(body),
          signatureHeader,
        });
      assert.deepStrictEqual(yield* send(undefined), { _tag: "unauthorized" });
      assert.deepStrictEqual(yield* send(sign(body, "other")), { _tag: "unauthorized" });
      assert.deepStrictEqual(yield* send("sha256=zz"), { _tag: "unauthorized" });
      assert.deepStrictEqual(yield* store.unprocessedDeliveries(0), []);
      assert.deepStrictEqual(h.woken, []);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("needs no signature when the account has no secret", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* withAccount({ webhookSecret: null });
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const result = yield* ingress.handleDelivery({
        token: TOKEN,
        rawBody: new TextEncoder().encode(body),
        signatureHeader: undefined,
      });
      assert.strictEqual(result._tag, "accepted");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("routes by path token to the account that owns it", () => {
    const h = harness();
    return Effect.gen(function* () {
      const store = yield* withAccount();
      yield* store.upsertAccount(
        accountRow({ accountId: SECOND, site: "other.atlassian.net" }),
        "2026-01-01T00:00:00.000Z",
      );
      yield* store.patchAccount(
        SECOND,
        { hookToken: "second-token", webhookSecret: null },
        "2026-01-01T00:00:00.000Z",
      );
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const raw = new TextEncoder().encode(body);
      assert.deepStrictEqual(
        yield* ingress.handleDelivery({ token: "nope", rawBody: raw, signatureHeader: sign(body) }),
        { _tag: "not_found" },
      );
      const second = yield* ingress.handleDelivery({
        token: "second-token",
        rawBody: raw,
        signatureHeader: undefined,
      });
      assert.deepStrictEqual(second, {
        _tag: "accepted",
        accountId: SECOND,
        issueKey: "ENG-7",
      });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("while switched off, keeps only deliveries for issues with an active session", () => {
    const h = harness();
    return Effect.gen(function* () {
      const store = yield* withAccount();
      yield* store.setEnabled(false);
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const deliver = () =>
        ingress.handleDelivery({
          token: TOKEN,
          rawBody: new TextEncoder().encode(body),
          signatureHeader: sign(body),
        });
      assert.strictEqual((yield* deliver())._tag, "accepted");
      assert.deepStrictEqual(yield* store.unprocessedDeliveries(0), []);
      assert.deepStrictEqual(h.woken, []);
      yield* store.insertSession({
        sessionId: "s1",
        accountId: null,
        issueKey: "ENG-7",
        issueId: "10007",
        projectKey: "ENG",
        kind: "thread",
        threadId: null,
        pipelineRunId: null,
        state: "working",
        startedBy: "label",
        triggerPersonId: null,
        triggerPersonName: null,
        pending: [],
        meta: {},
        lastActivityAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      yield* deliver();
      assert.deepStrictEqual(h.woken, [{ issueKey: "ENG-7", stored: 1 }]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("answers blocked_by_policy before looking at the token", () => {
    const h = harness({ schemaVersion: 1, organization: "Acme", limits: { jiraAgent: false } });
    return Effect.gen(function* () {
      yield* withAccount();
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const result = yield* ingress.handleDelivery({
        token: TOKEN,
        rawBody: new TextEncoder().encode(body),
        signatureHeader: sign(body),
      });
      assert.deepStrictEqual(result, { _tag: "blocked_by_policy" });
      assert.deepStrictEqual(h.woken, []);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("reads only the issue key or id, and refuses anything else", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* withAccount();
      const ingress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
      const send = (text: string) =>
        ingress.handleDelivery({
          token: TOKEN,
          rawBody: new TextEncoder().encode(text),
          signatureHeader: sign(text),
        });
      const byId = yield* send(JSON.stringify({ issue: { id: 10009 } }));
      assert.strictEqual(byId._tag === "accepted" && byId.issueKey, "10009");
      assert.deepStrictEqual(yield* send(JSON.stringify({ issue: { key: "../admin" } })), {
        _tag: "invalid",
      });
      assert.deepStrictEqual(yield* send("not json"), { _tag: "invalid" });
      assert.deepStrictEqual(yield* send(JSON.stringify({ comment: {} })), { _tag: "invalid" });
    }).pipe(Effect.provide(h.layer));
  });
});

describe("parseWebhookIssue", () => {
  it("prefers the key over the id", () => {
    assert.strictEqual(
      JiraAgentWebhook.parseWebhookIssue('{"issue":{"key":"AB_1-22","id":"5"}}'),
      "AB_1-22",
    );
  });
});
