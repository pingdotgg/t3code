import { assert, it } from "@effect/vitest";
import type { LinearAgentStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  blockedMessage,
  checkPublicUrl,
  findNewInstall,
  formatLinearAppInstructions,
  formatStatus,
  resolveInstall,
} from "./linear.ts";

type Status = LinearAgentStatus;

const install = (id: string, updatedAt: string): Status["installs"][number] =>
  ({
    organizationId: id,
    organizationName: `Org ${id}`,
    urlKey: `key-${id}`,
    appUserId: "u",
    appUserName: "J4",
    scopes: [],
    status: "connected",
    installedAt: updatedAt,
    updatedAt,
  }) satisfies Status["installs"][number];

const base = {
  state: "ready",
  blockedBy: null,
  blockedReason: null,
  blockedReasonCode: null,
  enabled: true,
  publicUrl: "https://j4.example.com",
  appUrl: "https://j4.example.com",
  publicUrlChanged: false,
  publicUrlCheck: null,
  appName: "J4 Code",
  clientId: "client-id",
  clientSecretHint: "••••1234",
  webhookSecretHint: "••••abcd",
  webhookUrl: "https://j4.example.com/api/hooks/linear-agent/token",
  callbackUrls: ["https://j4.example.com/api/linear-agent/oauth/callback"],
  installs: [],
  routes: [],
  projectDefaults: [],
  resumeStep: "test",
  lastDeliveryAt: null,
  webhookMaybeDisabled: false,
  scopes: ["read", "write"],
  appEvents: ["Agent session events"],
  authorizationEvents: ["OAuth authorization events"],
  newAppUrl: "https://linear.app/settings/api/applications/new",
  workerEnvironmentIds: [],
  test: {
    sessionId: null,
    webhookReceived: false,
    signatureOk: false,
    thoughtPosted: false,
    workLaunched: false,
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
    "Acme's policy turns off webhook tasks, which the Linear agent needs. Nothing was changed.",
  );
  const text = formatStatus(blocked).join("\n");
  assert.include(text, "State: Blocked by Acme policy");
  assert.strictEqual(text.split("Blocked by Acme").length, 2);
});

it("prints the Linear form values and never more than the secret hints", () => {
  const text = [...formatLinearAppInstructions(status({})), ...formatStatus(status({}))].join("\n");
  assert.include(text, "https://j4.example.com/api/hooks/linear-agent/token");
  assert.include(text, "/api/linear-agent/oauth/callback");
  assert.include(text, "••••1234");
});

it("finds the install that just completed and resolves workspaces by name or key", () => {
  const before = status({ installs: [install("a", "t1")] });
  const after = status({ installs: [install("a", "t1"), install("b", "t2")] });
  assert.strictEqual(findNewInstall(before, after)?.organizationId, "b");
  assert.strictEqual(findNewInstall(after, after), null);
  assert.strictEqual(resolveInstall(after, "KEY-B")?.organizationId, "b");
  assert.strictEqual(resolveInstall(after, "nope"), null);
});

it.effect("re-reads the status after the URL check, which creates the webhook URL", () =>
  Effect.gen(function* () {
    const fresh = status({ webhookUrl: "https://j4.example.com/api/hooks/linear-agent/new" });
    const { status: after } = yield* checkPublicUrl({
      checkPublicUrl: Effect.succeed({
        ok: true,
        url: "https://j4.example.com",
        checkedAt: "2026-01-01T00:00:00.000Z",
        latencyMs: 12,
        failure: null,
        message: null,
        warning: null,
      }),
      status: Effect.succeed(fresh),
    });
    assert.strictEqual(after.webhookUrl, fresh.webhookUrl);
  }),
);
