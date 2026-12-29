import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { poolSources, resolveThreadDetailsLimits } from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number, at = checkedAt): ServerProviderUsageLimits {
  return {
    checkedAt: at,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly email?: string;
  readonly workspaceId?: string;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function codexInstance(
  id: string,
  email: string,
  workspaceId: string,
  usageLimits: ServerProviderUsageLimits,
): ServerProvider {
  return {
    ...claudeInstance(usageLimits),
    instanceId: ProviderInstanceId.make(id),
    driver: codex,
    auth: { status: "authenticated", type: "chatgpt", email, workspaceId },
    checkedAt: usageLimits.checkedAt,
  };
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.email ? { email: account.email } : {}),
      ...(account.workspaceId ? { workspaceId: account.workspaceId } : {}),
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("syncs fresher limits for the same account across enabled environments without mixing accounts", () => {
    const ownEnv = EnvironmentId.make("env-local");
    const remoteEnv = EnvironmentId.make("env-remote");
    const otherEnv = EnvironmentId.make("env-other");
    const own = codexInstance(
      "codex",
      "alice@example.com",
      "ws-1",
      limitsAt(20, "2026-10-30T11:50:00.000Z"),
    );
    const fresherSame = codexInstance(
      "codex-remote",
      "alice@example.com",
      "ws-1",
      limitsAt(55, "2026-10-30T11:58:00.000Z"),
    );
    const fresherOther = codexInstance(
      "codex-bob",
      "bob@example.com",
      "ws-2",
      limitsAt(90, "2026-10-30T11:59:00.000Z"),
    );
    const presentations: LimitPresentations = new Map([
      [ownEnv, { entry: { target: { label: "Local" } }, serverConfig: { providers: [own] } }],
      [
        remoteEnv,
        { entry: { target: { label: "Remote" } }, serverConfig: { providers: [fresherSame] } },
      ],
      [
        otherEnv,
        { entry: { target: { label: "Other" } }, serverConfig: { providers: [fresherOther] } },
      ],
    ]);

    expect(
      resolveThreadDetailsLimits(own.instanceId, null, [own], [], now, ownEnv, presentations),
    ).toEqual({
      kind: "instance",
      limits: expect.objectContaining({
        checkedAt: "2026-10-30T11:58:00.000Z",
        windows: [expect.objectContaining({ usedPercent: 55 })],
      }),
    });
  });

  it("picks fresher same-account readings from sibling instances and hub sources", () => {
    const own = codexInstance(
      "codex",
      "alice@example.com",
      "ws-1",
      limitsAt(15, "2026-10-30T11:50:00.000Z"),
    );
    const sibling = codexInstance(
      "codex-work",
      "alice@example.com",
      "ws-1",
      limitsAt(40, "2026-10-30T11:58:00.000Z"),
    );
    const hubSource = hub("Hub", [
      {
        id: "alice.json",
        driver: codex,
        email: "alice@example.com",
        workspaceId: "ws-1",
        limits: limitsAt(65, "2026-10-30T11:59:00.000Z"),
      },
    ]);

    expect(resolveThreadDetailsLimits(own.instanceId, null, [own, sibling], [], now)).toEqual({
      kind: "instance",
      limits: expect.objectContaining({
        checkedAt: "2026-10-30T11:58:00.000Z",
        windows: [expect.objectContaining({ usedPercent: 40 })],
      }),
    });
    expect(
      resolveThreadDetailsLimits(own.instanceId, null, [own, sibling], [hubSource], now),
    ).toEqual({
      kind: "instance",
      limits: expect.objectContaining({
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: [expect.objectContaining({ usedPercent: 65 })],
      }),
    });
  });
});
