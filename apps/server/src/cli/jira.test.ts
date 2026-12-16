import { assert, it } from "@effect/vitest";
import type { JiraAgentStatus } from "@t3tools/contracts";

import { blockedMessage, formatStatus, newTestTicks, resolveAccount } from "./jira.ts";

type Status = JiraAgentStatus;

const account = (name: string, overrides: Partial<Status["accounts"][number]> = {}) =>
  ({
    accountId: null,
    displayName: name,
    jiraUserId: "u1",
    site: `${name.toLowerCase()}.atlassian.net`,
    siteUrl: null,
    botOnly: true,
    status: "connected",
    webhook: {
      mode: "registered",
      hookPath: null,
      hookUrl: null,
      secretSet: true,
      registered: true,
      publicUrlChanged: false,
      canRegister: true,
      lastDeliveryAt: null,
    },
    addedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }) satisfies Status["accounts"][number];

const base = {
  state: "ready",
  blockedBy: null,
  blockedReason: null,
  blockedReasonCode: null,
  enabled: true,
  publicUrl: "https://j4.example.com",
  publicUrlCheck: null,
  accounts: [],
  routes: [],
  resumeStep: "test",
  webhookEvents: [],
  test: {
    sessionId: null,
    eventReceived: false,
    via: null,
    commentPosted: false,
    workStarted: false,
    threadId: null,
    pipelineRunId: null,
    error: null,
  },
} satisfies Status;

const status = (overrides: Partial<Status>): Status => ({ ...base, ...overrides });

it("refuses while a managed policy blocks the agent", () => {
  assert.strictEqual(blockedMessage(status({})), null);
  const blocked = status({
    state: "blocked",
    blockedBy: "Acme",
    blockedReason: "Blocked by Acme policy",
    blockedReasonCode: "webhook-tasks",
  });
  assert.strictEqual(
    blockedMessage(blocked),
    "Acme's policy turns off webhook tasks, which the Jira agent needs. Nothing was changed.",
  );
  assert.include(formatStatus(blocked).join("\n"), "State: Blocked by Acme policy");
});

it("explains how to fix a needs-reconnect account and shows the webhook mode", () => {
  const text = formatStatus(
    status({
      state: "needs-reconnect",
      accounts: [
        account("Acme", {
          status: "needs-reconnect",
          webhook: { ...account("Acme").webhook, mode: "none", registered: false },
        }),
      ],
    }),
  ).join("\n");
  assert.include(text, "State: Needs reconnect");
  assert.include(text, "Needs reconnect");
  assert.include(text, "Issue trackers");
  assert.include(text, "polling only");
});

it("resolves an agent account by name or site", () => {
  const two = status({ accounts: [account("Acme"), account("Beta")] });
  assert.strictEqual(resolveAccount(two, "BETA")?.displayName, "Beta");
  assert.strictEqual(resolveAccount(two, "acme.atlassian.net")?.displayName, "Acme");
  assert.strictEqual(resolveAccount(two, "nope"), null);
});

it("reports each test tick once", () => {
  const first = { ...base.test, eventReceived: true, via: "poll" as const };
  assert.deepStrictEqual(newTestTicks(null, first), ["✓ Event received (via poll)"]);
  const second = { ...first, commentPosted: true, workStarted: true };
  assert.deepStrictEqual(newTestTicks(first, second), ["✓ Comment posted", "✓ Work started"]);
  assert.deepStrictEqual(newTestTicks(second, second), []);
});
