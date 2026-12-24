import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  partitionUsageAccessPrompts,
  recordUsageAccessDefaults,
  resolveEffectiveUsageAccessDefaults,
  resolveUsageAccess,
  unansweredUsageAccessRequests,
  usageAccessPromptKey,
} from "./usageAccess.ts";

describe("resolveUsageAccess", () => {
  it.each(["offline"] as const)(
    "reports %s connections without a session instead of keeping totals pending",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false }),
      ).toEqual({
        canReadDiagnostics: false,
        isPending: false,
        error: "This environment is not connected.",
      });
    },
  );

  it.each(["connected"] as const)("waits for a session check while %s", (connectionPhase) => {
    expect(resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false })).toEqual({
      canReadDiagnostics: false,
      isPending: true,
      error: null,
    });
  });

  it("distinguishes a failed check from a resolved grant without diagnostics access", () => {
    const denied = resolveUsageAccess({
      connectionPhase: "connected",
      session: {
        authenticated: true,
        scopes: [AuthOrchestrationReadScope],
        auth: { serverUpdateScope: "environment:maintain" },
      },
      hasSessionError: false,
    });
    const failed = resolveUsageAccess({
      connectionPhase: "connected",
      session: null,
      hasSessionError: true,
    });

    expect(denied).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "This connection does not have access to diagnostics and usage.",
    });
    expect(failed).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "Could not check this connection's access to diagnostics and usage.",
    });
  });
});

describe("unansweredUsageAccessRequests", () => {
  const codex = ProviderInstanceId.make("codex");
  const custom = ProviderInstanceId.make("codex_work");
  const request = (instanceId: ProviderInstanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    provider: "codex" as const,
    paths: [],
  });
  const summary = { accessRequests: [request(codex), request(custom)] };
  const config = (
    providerInstances: Record<string, { driver: string; usageAccess?: "allowed" | "denied" }>,
    providers: ReadonlyArray<{ instanceId: ProviderInstanceId; enabled: boolean }>,
  ) => ({ settings: { providerInstances }, providers }) as unknown as ServerConfig;
  const live = [
    { instanceId: codex, enabled: true },
    { instanceId: custom, enabled: true },
  ];

  it("asks about live agents that have no saved answer", () => {
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: config({}, live) }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([codex, custom]);
  });

  it("drops an agent answered since the summary was scanned", () => {
    const answered = config({ codex: { driver: "codex", usageAccess: "denied" } }, live);
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: answered }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([custom]);
  });
});

describe("usage access defaults", () => {
  const codex = ProviderDriverKind.make("codex");
  const claude = ProviderDriverKind.make("claudeAgent");
  const pi = ProviderDriverKind.make("pi");
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const configWith = (
    providerInstances: Record<string, { driver: string; usageAccess?: "allowed" | "denied" }>,
  ) => ({ settings: { providerInstances } }) as unknown as ServerConfig;

  it("records unanimous answers per driver and leaves mixed answers untouched", () => {
    expect(recordUsageAccessDefaults(undefined, [])).toBeUndefined();
    expect(
      recordUsageAccessDefaults({ [pi]: "denied" }, [
        { driver: codex, access: "allowed" },
        { driver: codex, access: "allowed" },
        { driver: claude, access: "allowed" },
        { driver: claude, access: "denied" },
      ]),
    ).toEqual({
      [pi]: "denied",
      [codex]: "allowed",
    });
  });

  it("prefers stored defaults and infers only unanimous answers from connected configs", () => {
    expect(resolveEffectiveUsageAccessDefaults(undefined, [])).toEqual({});
    expect(
      resolveEffectiveUsageAccessDefaults({ [codex]: "denied" }, [
        null,
        configWith({
          codex: { driver: "codex", usageAccess: "allowed" },
          claudeAgent: { driver: "claudeAgent", usageAccess: "allowed" },
          pi: { driver: "pi", usageAccess: "allowed" },
        }),
        configWith({
          claudeAgent: { driver: "claudeAgent", usageAccess: "allowed" },
          pi: { driver: "pi", usageAccess: "denied" },
        }),
      ]),
    ).toEqual({
      [codex]: "denied",
      [claude]: "allowed",
    });
  });

  it("partitions prompts into auto-apply, manual, and skipped sets", () => {
    const prompts = [
      { environmentId: envA, instanceId: ProviderInstanceId.make("codex"), driver: codex },
      { environmentId: envA, instanceId: ProviderInstanceId.make("claudeAgent"), driver: claude },
      { environmentId: envB, instanceId: ProviderInstanceId.make("codex"), driver: codex },
    ];
    expect(
      partitionUsageAccessPrompts(
        prompts,
        { [codex]: "allowed" },
        new Set([usageAccessPromptKey(prompts[2]!)]),
      ),
    ).toEqual({
      autoApply: [{ ...prompts[0]!, access: "allowed" }],
      manual: [prompts[1]!],
    });
  });
});
