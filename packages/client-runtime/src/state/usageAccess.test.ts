import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  hasPendingUsageAccessPrompt,
  resolveUsageAccess,
  unansweredUsageAccessRequests,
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

  it.each(["connecting", "reconnecting"] as const)(
    "marks expected-offline %s machines non-pending immediately",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({
          connectionPhase,
          session: null,
          hasSessionError: false,
          isExpectedOffline: true,
        }),
      ).toEqual({
        canReadDiagnostics: false,
        isPending: false,
        error: "This environment is not connected.",
      });
    },
  );

  it("still waits for a session check once an expected-offline machine is connected", () => {
    expect(
      resolveUsageAccess({
        connectionPhase: "connected",
        session: null,
        hasSessionError: false,
        isExpectedOffline: true,
      }),
    ).toEqual({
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

describe("hasPendingUsageAccessPrompt", () => {
  const codex = ProviderInstanceId.make("codex");
  const fullSession = {
    authenticated: true,
    scopes: [AuthDiagnosticsReadScope, AuthProvidersManageScope],
    auth: { serverUpdateScope: "environment:maintain" },
  };
  const readOnlySession = {
    authenticated: true,
    scopes: [AuthDiagnosticsReadScope],
    auth: { serverUpdateScope: "environment:maintain" },
  };
  const makeConfig = (usageAccess?: "allowed" | "denied") =>
    ({
      settings: {
        providerInstances:
          usageAccess === undefined ? {} : { [codex]: { driver: "codex", usageAccess } },
      },
      providers: [{ instanceId: codex, driver: ProviderDriverKind.make("codex"), enabled: true }],
    }) as unknown as ServerConfig;

  it("returns true only for a connected environment with read + manage scopes and an unanswered provider", () => {
    expect(
      hasPendingUsageAccessPrompt([
        { connectionPhase: "offline", session: fullSession, config: makeConfig() },
        { connectionPhase: "connected", session: readOnlySession, config: makeConfig() },
        { connectionPhase: "connected", session: fullSession, config: makeConfig("allowed") },
      ]),
    ).toBe(false);

    expect(
      hasPendingUsageAccessPrompt([
        { connectionPhase: "connected", session: fullSession, config: makeConfig() },
      ]),
    ).toBe(true);
  });
});
