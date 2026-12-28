import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type BotAuditEntry, type BotKillSwitchResult } from "@t3tools/contracts/bots";
import { type BotId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  botKillSwitchNeedsRetry,
  botKillSwitchRows,
  botToolAllowed,
  botProviderAccess,
  botTransferProgress,
  latestBotGateStatus,
  parseBotGateOutcome,
  summarizeBotCapabilities,
  supportsBotToolPolicy,
} from "./botGuardrails.logic";

const botId = "bot-1" as BotId;

const auditRow = (id: number, kind: string, outcome: string): BotAuditEntry => ({
  id,
  at: `2026-12-11T10:0${id}:00.000Z`,
  botId,
  asker: null,
  channel: null,
  kind,
  subject: kind === "gate" ? "gate:proactive" : "thread:t1",
  outcome,
  ref: null,
});

it("uses the instance’s tool policy support even when it differs from the legacy driver default", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  for (const name of ["codex", "antigravity"]) {
    const driver = ProviderDriverKind.make(name);
    const provider = { driver, supportsBotToolPolicy: false };
    expect(botProviderAccess(provider, "personal")).toBe("owner-only");
    expect(botProviderAccess(provider, "team")).toBe("disabled");
    expect(botProviderAccess({ driver, supportsBotToolPolicy: true }, "team")).toBe("fenced");
    expect(supportsBotToolPolicy({ driver })).toBe(false);
    expect(supportsBotToolPolicy({ driver, supportsBotToolPolicy: false })).toBe(false);
    expect(supportsBotToolPolicy({ driver, supportsBotToolPolicy: true })).toBe(true);
  }
  expect(supportsBotToolPolicy({ driver: claude, supportsBotToolPolicy: false })).toBe(false);
  expect(supportsBotToolPolicy({ driver: claude })).toBe(true);
  expect(botProviderAccess({ driver: claude }, "team")).toBe("fenced");
  const unfencedClaude = { driver: claude, supportsBotToolPolicy: false };
  expect(botProviderAccess(unfencedClaude, "team")).toBe("disabled");
  expect(botProviderAccess(unfencedClaude, "personal")).toBe("owner-only");
});

describe("botToolAllowed", () => {
  it("needs an allow match and no deny match", () => {
    expect(botToolAllowed("Bash", ["*"], [])).toBe(true);
    expect(botToolAllowed("Bash", ["*"], ["Bash"])).toBe(false);
    expect(botToolAllowed("mcp__t3-code__preview_open", ["mcp__t3-code__preview_*"], [])).toBe(
      true,
    );
    expect(botToolAllowed("mcp__x__y", ["Read"], [])).toBe(false);
  });

  it("treats glob text literally apart from *", () => {
    expect(botToolAllowed("Readme", ["Read."], [])).toBe(false);
  });
});

describe("summarizeBotCapabilities", () => {
  it("lists what the default permissive bot can do", () => {
    const summary = summarizeBotCapabilities({
      runtimeMode: "full-access",
      allow: ["Read", "Write", "Edit", "Glob", "Grep", "mcp__t3-code__preview_*"],
      deny: [],
      mcpServers: ["linear"],
      gatewayName: null,
    });
    expect(summary.policy).toBe("autonomous");
    expect(summary.capabilities).toEqual(["brainFiles", "browser", "mcpServers"]);
  });

  it("drops a capability a deny glob removes and maps stricter modes", () => {
    const summary = summarizeBotCapabilities({
      runtimeMode: "auto-accept-edits",
      allow: ["*"],
      deny: ["Bash"],
      mcpServers: [],
      gatewayName: "trusphere",
    });
    expect(summary.policy).toBe("supervised");
    expect(summary.capabilities).not.toContain("shell");
    expect(summary.capabilities).toContain("gateway");
  });
});

describe("Kev gate status", () => {
  it("reads a Kev skip with its scores", () => {
    expect(
      parseBotGateOutcome(
        "skip reason=engage-below-threshold engage=0.12 threshold=0.50 urgency=1.50 driver=messages",
      ),
    ).toEqual({
      decision: "skip",
      basis: "kev",
      reason: "engage-below-threshold",
      engage: 0.12,
      threshold: 0.5,
      urgency: 1.5,
      driver: "messages",
    });
  });

  it("marks fail-open and unconfigured wakes", () => {
    expect(parseBotGateOutcome("wake reason=kev-timeout threshold=0.50")?.basis).toBe("failedOpen");
    expect(parseBotGateOutcome("wake reason=kev-unset")?.basis).toBe("unconfigured");
    expect(parseBotGateOutcome("wake reason=kev-unset")?.engage).toBeNull();
  });

  it("ignores outcomes it can't read", () => {
    expect(parseBotGateOutcome("")).toBeNull();
    expect(parseBotGateOutcome("maybe reason=x")).toBeNull();
  });

  it("takes the newest gate row and skips other kinds", () => {
    const status = latestBotGateStatus([
      auditRow(3, "wake", "ok"),
      auditRow(2, "gate", "wake reason=engage-at-or-above-threshold engage=0.82 threshold=0.50"),
      auditRow(1, "gate", "skip reason=engage-below-threshold engage=0.10 threshold=0.50"),
    ]);
    expect(status?.decision).toBe("wake");
    expect(status?.engage).toBe(0.82);
    expect(status?.at).toBe("2026-12-11T10:02:00.000Z");
  });

  it("is null when no gate row exists", () => {
    expect(latestBotGateStatus([auditRow(1, "wake", "ok")])).toBeNull();
  });
});

const killResult = (patch: Partial<BotKillSwitchResult> = {}): BotKillSwitchResult => ({
  botId,
  auditId: 7,
  at: "2026-12-11T10:00:00.000Z",
  drill: false,
  botDisabled: { outcome: "done" },
  routinesPaused: { outcome: "done" },
  slackRevoked: { outcome: "failed", detail: "slack_unreachable" },
  trusphereDisabled: { outcome: "not-applicable" },
  ...patch,
});

describe("botKillSwitchRows", () => {
  it("falls back to the four steps on older servers", () => {
    const rows = botKillSwitchRows(killResult());
    expect(rows.map((row) => [row.system, row.status])).toEqual([
      ["worker", "confirmed"],
      ["routines", "confirmed"],
      ["slack", "failed"],
      ["trusphereClient", "not_applicable"],
    ]);
    expect(botKillSwitchNeedsRetry(rows)).toBe(true);
  });

  it("orders known systems first and keeps unknown ones", () => {
    const rows = botKillSwitchRows(
      killResult({
        systems: {
          futureThing: { status: "pending" },
          slack: { status: "failed", retryable: false },
          worker: { status: "confirmed" },
        },
      }),
    );
    expect(rows.map((row) => row.system)).toEqual(["worker", "slack", "futureThing"]);
    expect(botKillSwitchNeedsRetry(rows)).toBe(false);
  });
});

describe("botTransferProgress", () => {
  it("walks the phases and keeps where a failure stopped", () => {
    expect(botTransferProgress("scanning")).toEqual({ phase: 0, outcome: "running" });
    expect(botTransferProgress("handoff")).toEqual({ phase: 2, outcome: "running" });
    expect(botTransferProgress("completed")).toEqual({ phase: 3, outcome: "completed" });
    expect(botTransferProgress("failed", 1)).toEqual({ phase: 1, outcome: "failed" });
    expect(botTransferProgress("rolled_back", 0)).toEqual({ phase: 0, outcome: "rolledBack" });
  });
});
