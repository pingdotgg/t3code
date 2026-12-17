import { assert, describe, it } from "@effect/vitest";
import type { IssueTrackerAccountId, JiraAgentProjectRoute } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as JiraAgentStore from "./JiraAgentStore.ts";
import { accountRow, memoryStore } from "./testKit.ts";

const NOW = "2026-05-01T10:00:00.000Z";
const SECOND = "acct-2" as IssueTrackerAccountId;

const route = (
  accountId: IssueTrackerAccountId | null,
  projectKey: string,
): JiraAgentProjectRoute => ({
  accountId,
  projectKey,
  projectName: projectKey,
  enabled: true,
  projectId: null,
  defaultPipelineId: null,
  runtimeMode: null,
  allowedPeople: [{ accountId: "alice", displayName: "Alice" }],
});

const session = (sessionId: string, accountId: IssueTrackerAccountId | null = null) => ({
  sessionId,
  accountId,
  issueKey: "ENG-1",
  issueId: "1",
  projectKey: "ENG",
  kind: "thread" as const,
  threadId: null,
  pipelineRunId: null,
  state: "working" as const,
  startedBy: "label" as const,
  triggerPersonId: "alice",
  triggerPersonName: "Alice",
  pending: [],
  meta: {},
  lastActivityAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
});

describe("JiraAgentStore", () => {
  it.effect("routes one project key per site to one account", () =>
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      yield* store.upsertAccount(accountRow(), NOW);
      yield* store.upsertAccount(accountRow({ accountId: SECOND }), NOW);
      yield* store.upsertAccount(
        accountRow({ accountId: "acct-3" as IssueTrackerAccountId, site: "other.atlassian.net" }),
        NOW,
      );
      yield* store.upsertRoute(route(null, "ENG"));
      assert.deepStrictEqual(yield* store.routeConflict({ accountId: SECOND, projectKey: "eng" }), {
        accountId: null,
      });
      assert.strictEqual(yield* store.routeConflict({ accountId: null, projectKey: "ENG" }), null);
      assert.strictEqual(
        yield* store.routeConflict({
          accountId: "acct-3" as IssueTrackerAccountId,
          projectKey: "ENG",
        }),
        null,
      );
      assert.deepStrictEqual((yield* store.getRoute(null, "ENG"))?.allowedPeople, [
        { accountId: "alice", displayName: "Alice" },
      ]);
    }).pipe(Effect.provide(memoryStore)),
  );

  it.effect("writes the mirror key with the outbox row, and once", () =>
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      yield* store.insertSession(session("s1"));
      const first = yield* store.enqueue({
        sessionId: "s1",
        kind: "comment",
        payload: { text: "status" },
        mirrorKey: "status",
      });
      assert.strictEqual(first, 1);
      assert.strictEqual(
        yield* store.enqueue({
          sessionId: "s1",
          kind: "comment",
          payload: {},
          mirrorKey: "status",
        }),
        null,
      );
      assert.strictEqual(
        yield* store.enqueue({
          sessionId: "missing",
          kind: "comment",
          payload: {},
          mirrorKey: "x",
        }),
        null,
      );
      assert.strictEqual(yield* store.isMirrored("missing", "x"), false);
      const second = yield* store.enqueue({ sessionId: "s1", kind: "edit", payload: { n: 2 } });
      assert.strictEqual(second, 2);
      assert.strictEqual(yield* store.pendingOutboxCount("s1"), 2);
      const head = yield* store.headOfOutbox("s1");
      assert.deepStrictEqual([head?.seq, head?.mirrorKey], [1, "status"]);
      assert.match(head?.markerId ?? "", /^[0-9a-f-]{36}$/u);
    }).pipe(Effect.provide(memoryStore)),
  );

  it.effect("a sent row stores the comment id as own and on its mirror row", () =>
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      yield* store.insertSession(session("s1"));
      yield* store.enqueue({ sessionId: "s1", kind: "comment", payload: {}, mirrorKey: "status" });
      yield* store.markOutboxSent("s1", 1, "10050");
      assert.strictEqual(yield* store.headOfOutbox("s1"), null);
      assert.strictEqual((yield* store.getMirrored("s1", "status"))?.jiraCommentId, "10050");
      assert.deepStrictEqual(
        [...(yield* store.ownCommentIds(null, ["10050", "10051"]))],
        ["10050"],
      );
      assert.strictEqual((yield* store.ownCommentIds(SECOND, ["10050"])).size, 0);
      assert.strictEqual(yield* store.hasPendingOutbox, false);
    }).pipe(Effect.provide(memoryStore)),
  );

  it.effect("tracks active sessions, cursors and deliveries", () =>
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      yield* store.insertSession(session("s1"));
      assert.deepStrictEqual(yield* store.activeIssueKeys(null), ["ENG-1"]);
      yield* store.updateSession("s1", { state: "done" }, NOW);
      assert.deepStrictEqual(yield* store.activeIssueKeys(null), []);
      assert.strictEqual((yield* store.latestForIssue(null, "ENG-1"))?.state, "done");

      const cursor = {
        lastHistoryId: "5",
        lastCommentId: null,
        lastCommentCreated: null,
        seededAt: 9,
        issueUpdated: "2026-05-01T10:00:00.000+0000",
      };
      yield* store.saveCursor(null, "ENG-1", cursor);
      assert.deepStrictEqual(yield* store.getCursor(null, "ENG-1"), cursor);

      assert.strictEqual(
        yield* store.insertDelivery({
          deliveryId: "d",
          accountId: null,
          issueKey: "ENG-1",
          receivedAt: 5,
        }),
        true,
      );
      assert.strictEqual(
        yield* store.insertDelivery({
          deliveryId: "d",
          accountId: null,
          issueKey: "ENG-1",
          receivedAt: 5,
        }),
        false,
      );
      yield* store.markDeliveriesProcessed({ accountId: null, issueKey: "ENG-1", upTo: 5, now: 6 });
      assert.deepStrictEqual(yield* store.unprocessedDeliveries(0), []);

      yield* store.upsertAccount(accountRow(), NOW);
      yield* store.upsertRoute(route(null, "ENG"));
      yield* store.deleteAccount(null);
      assert.strictEqual(yield* store.getCursor(null, "ENG-1"), null);
      assert.deepStrictEqual(yield* store.listRoutes(), []);
    }).pipe(Effect.provide(memoryStore)),
  );

  it.effect("patches only what it names and keeps webhook fields on identity refresh", () =>
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      yield* store.upsertAccount(accountRow(), NOW);
      yield* store.patchAccount(null, { hookToken: "t", webhookSecret: "s" }, NOW);
      yield* store.patchAccount(null, { webhookSecret: null, status: "needs-reconnect" }, NOW);
      yield* store.upsertAccount(accountRow({ displayName: "Renamed" }), NOW);
      const account = yield* store.getAccount(null);
      assert.deepStrictEqual(
        [account?.hookToken, account?.webhookSecret, account?.displayName],
        ["t", null, "Renamed"],
      );
      assert.strictEqual(yield* store.isEnabled, false);
      yield* store.setEnabled(true);
      assert.strictEqual(yield* store.isEnabled, true);
    }).pipe(Effect.provide(memoryStore)),
  );
});
