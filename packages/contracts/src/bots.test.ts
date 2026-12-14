import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  BOT_AVATAR_IDS,
  BOT_KILL_SWITCH_SYSTEMS,
  Bot,
  BotAuditListResult,
  BotKillSwitchResult,
  BotUpsertInput,
} from "./bots.ts";
import {
  BOT_APPROVAL_POLICY_RUNTIME_MODE,
  BotLifecycleAction,
  BotRef,
  BotReviewSubmission,
  BotSecretRequest,
  BotTransferJob,
  RotateBotKeyInput,
  TeamRelayBotDirectory,
  TransferBotHostInput,
  botApprovalPolicyOfRuntimeMode,
  botRefKey,
} from "./botLifecycle.ts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "./settings.ts";

const decodeUpsert = Schema.decodeUnknownSync(BotUpsertInput);

// Older clients and hosts decode bots with this exact list; a new id fails their whole bots.list.
it("keeps the mascot ids older clients can decode", () => {
  expect(BOT_AVATAR_IDS).toStrictEqual([
    "pip",
    "ember",
    "moss",
    "nova",
    "bolt",
    "coral",
    "frost",
    "terry",
  ]);
});
const decodeBot = Schema.decodeUnknownSync(Bot);
const decodeAuditPage = Schema.decodeSync(BotAuditListResult);
const encodeAuditPage = Schema.encodeSync(BotAuditListResult);
const decodeKillSwitch = Schema.decodeSync(BotKillSwitchResult);
const roundTrips = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: unknown) => {
  const decoded = Schema.decodeUnknownSync(schema)(value);
  expect(Schema.encodeSync(schema)(decoded)).toEqual(value);
};
const decodeBotRef = Schema.decodeSync(BotRef);
const decodeDirectory = Schema.decodeUnknownSync(TeamRelayBotDirectory);
const AT = "2026-12-11T00:00:00.000Z";
const HOST_KEY = "c".repeat(64);
const BOT_KEY = "d".repeat(64);
const localHost = { kind: "local", pubkey: HOST_KEY, label: "Work Mac (Local)" } as const;
const trusphereHost = { kind: "trusphere", pubkey: BOT_KEY, label: "TruSphere Always-On" } as const;
const encodeKillSwitch = Schema.encodeSync(BotKillSwitchResult);

const upsert = {
  name: "Helper",
  kind: "personal",
  instructions: "Answer briefly.",
  modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
  runtimeMode: "approval-required",
  projectId: "project-1",
  workspaceStrategy: { type: "root" },
  toolPolicy: { mcpServers: [], allow: ["Read", "mcp__t3-code__t3_thread_read"], deny: ["Bash"] },
  wake: { mentions: true, directMessages: true, routines: false },
  enabled: true,
};

describe("bots contract", () => {
  it("decodes a bot upsert with a tool policy", () => {
    expect(decodeUpsert(upsert).toolPolicy.allow).toEqual(["Read", "mcp__t3-code__t3_thread_read"]);
  });

  it("refuses a kind other than personal or team", () => {
    expect(() => decodeUpsert({ ...upsert, kind: "everyone" })).toThrow();
  });

  it("decodes a stored bot", () => {
    const bot = decodeBot({
      ...upsert,
      id: "bot-1",
      owner: "owner",
      rulesRev: 1,
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    expect(bot.rulesRev).toBe(1);
  });

  it("decodes an older stored bot without a character, and keeps a character it stores", () => {
    const stored = {
      ...upsert,
      id: "bot-1",
      owner: "owner",
      avatar: "pip",
      rulesRev: 1,
      createdAt: AT,
      updatedAt: AT,
    };
    expect(decodeBot(stored).avatarCharacter).toBeUndefined();
    expect(decodeBot({ ...stored, avatarCharacter: "sprout-2" }).avatarCharacter).toBe("sprout-2");
  });

  it("accepts only short lowercase character ids, and null to clear one", () => {
    expect(decodeUpsert({ ...upsert, avatarCharacter: null }).avatarCharacter).toBeNull();
    expect(decodeUpsert({ ...upsert, avatarCharacter: "a".repeat(32) }).avatarCharacter).toBe(
      "a".repeat(32),
    );
    for (const avatarCharacter of ["a".repeat(33), "Sprout", "sp rout", "../x", ""]) {
      expect(() => decodeUpsert({ ...upsert, avatarCharacter })).toThrow();
    }
  });

  it("turns bots on by default, in full access", () => {
    expect(DEFAULT_SERVER_SETTINGS.botsEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.botsDefaultRuntimeMode).toBe("full-access");
    expect(DEFAULT_SERVER_SETTINGS.botsProactiveGate).toBe("kev");
  });

  it("round-trips audit entries, keeping kinds it doesn't know", () => {
    const page = {
      entries: [
        {
          id: 2,
          at: "2026-12-09T00:00:00.000Z",
          botId: "bot-1",
          asker: "team-relay:p1",
          channel: "team-relay",
          kind: "kill_switch",
          subject: "bot",
          outcome: "done",
          ref: null,
        },
        {
          id: 1,
          at: "2026-12-09T00:00:00.000Z",
          botId: "bot-1",
          asker: null,
          channel: null,
          kind: "from-a-newer-server",
          subject: "x",
          outcome: "ok",
          ref: null,
        },
      ],
      hasMore: false,
    };
    const decoded = decodeAuditPage(page);
    expect(encodeAuditPage(decoded)).toEqual(page);
  });

  it("round-trips a kill switch result whose steps can fail or not apply", () => {
    const result = {
      botId: "bot-1",
      auditId: 7,
      at: "2026-12-09T00:00:00.000Z",
      drill: true,
      botDisabled: { outcome: "done" },
      routinesPaused: { outcome: "done" },
      slackRevoked: { outcome: "not-applicable" },
      trusphereDisabled: { outcome: "failed", detail: "TruSphere answered 503" },
    } as const;
    const decoded = decodeKillSwitch(result);
    expect(encodeKillSwitch(decoded)).toEqual(result);
  });

  it("round-trips a kill switch's per-system cleanup", () => {
    roundTrips(BotKillSwitchResult, {
      botId: "bot-1",
      auditId: 8,
      at: AT,
      drill: false,
      botDisabled: { outcome: "done" },
      routinesPaused: { outcome: "done" },
      slackRevoked: { outcome: "done" },
      trusphereDisabled: { outcome: "done" },
      newWorkDeniedAt: AT,
      systems: {
        worker: { status: "confirmed" },
        gcpComputer: { status: "failed", detail: "GCP timed out", retryable: true },
        fromANewerServer: { status: "pending" },
      },
    });
    expect(BOT_KILL_SWITCH_SYSTEMS).toEqual([
      "worker",
      "slack",
      "trusphereClient",
      "lendingAndGrants",
      "externalKeys",
      "gcpComputer",
      "activeCodingRuns",
    ]);
  });

  it("starts new people with no workspace profile", () => {
    expect(DEFAULT_CLIENT_SETTINGS.workspaceProfile).toBeNull();
  });

  it("derives runtime mode from approval policy and never loosens a legacy mode", () => {
    expect(BOT_APPROVAL_POLICY_RUNTIME_MODE.autonomous).toBe(
      DEFAULT_SERVER_SETTINGS.botsDefaultRuntimeMode,
    );
    for (const [policy, mode] of Object.entries(BOT_APPROVAL_POLICY_RUNTIME_MODE)) {
      expect(botApprovalPolicyOfRuntimeMode(mode)).toBe(policy);
    }
    expect(botApprovalPolicyOfRuntimeMode("auto-accept-edits")).toBe("supervised");
  });

  it("keys local and TruSphere bots apart", () => {
    const local = { _tag: "local", environmentId: "env-1", botId: "bot-1" } as const;
    roundTrips(BotRef, local);
    expect(botRefKey(decodeBotRef(local))).toBe("local:env-1:bot-1");
    expect(botRefKey({ _tag: "trusphere", trusphereBotId: "tb-1" })).toBe("trusphere:tb-1");
  });

  it("keeps the directory list when one row can't be read", () => {
    const publicRow = {
      pubkey: BOT_KEY,
      id: "bot-1",
      name: "OpsBot",
      kind: "team",
      status: "online_live",
      verifiedAi: true,
      capabilities: {
        canMessage: true,
        canManage: false,
        canWatchComputer: false,
        canApprove: false,
      },
    };
    const decoded = decodeDirectory({
      public: [publicRow, { id: "redacted" }],
      managed: [
        {
          ...publicRow,
          ownerId: "p1",
          host: trusphereHost,
          approvalPolicy: "autonomous",
          registeredAt: AT,
          approvedAt: null,
          approvedBy: null,
          disabledAt: null,
          disabledBy: null,
        },
      ],
    });
    expect(decoded.public).toHaveLength(1);
    expect(decoded.public[0]?.name).toBe("OpsBot");
    expect(decoded.managed[0]?.host.label).toBe("TruSphere Always-On");
  });

  it.each([
    ["stop turn", { _tag: "stopTurn", botId: "bot-1", threadId: "thread-1" }],
    ["pause", { _tag: "pause", botId: "bot-1", reason: "Budget" }],
    ["resume", { _tag: "resume", botId: "bot-1" }],
    ["archive", { _tag: "archive", botId: "bot-1" }],
    ["restore", { _tag: "restore", botId: "bot-1" }],
    ["permanent delete", { _tag: "deletePermanently", botId: "bot-1", confirmName: "OpsBot" }],
  ])("round-trips a %s lifecycle action", (_name, action) => {
    roundTrips(BotLifecycleAction, action);
  });

  it("round-trips review, transfer, key rotation and secret request records", () => {
    roundTrips(BotReviewSubmission, {
      submissionId: "s1",
      botId: "bot-1",
      revision: 2,
      ownerId: "p1",
      policySnapshot: { instructionsSha256: "e".repeat(64), rulesRev: 3 },
      toolsSnapshot: ["slack.post"],
      hosting: localHost,
      approvalPolicy: "autonomous",
      reviewerId: "p2",
      decision: "changes_requested",
      reason: "Narrow the Slack scope",
      submittedAt: AT,
      decidedAt: AT,
    });
    roundTrips(BotTransferJob, {
      jobId: "j1",
      botId: "bot-1",
      mode: "move",
      sourceHost: localHost,
      destHost: trusphereHost,
      bundleVersion: 14,
      sensitiveFindings: [{ path: "brain/notes.md", kind: "private_memory" }],
      state: "staged_inactive",
      startedAt: AT,
      updatedAt: AT,
    });
    roundTrips(TransferBotHostInput, { botPubkey: BOT_KEY, newHost: HOST_KEY, jobId: "j1" });
    roundTrips(RotateBotKeyInput, {
      botPubkey: BOT_KEY,
      newPubkey: HOST_KEY,
      newKeyProof: "a".repeat(128),
    });
    roundTrips(BotSecretRequest, {
      requestId: "r1",
      actorPersonId: "p1",
      botRef: { _tag: "trusphere", trusphereBotId: "tb-1" },
      environmentId: "env-1",
      keyName: "GRAFANA_API_KEY",
      serviceTitle: "Grafana",
      approvedHost: "grafana.example.com",
      accessRecipients: [{ label: "OpsBot", ref: { _tag: "trusphere", trusphereBotId: "tb-1" } }],
      expiresAt: AT,
      singleUse: true,
      state: "pending",
    });
  });
});
