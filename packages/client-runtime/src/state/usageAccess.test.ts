import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  mayAskForUsageAccess,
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
    { instanceId: codex, driver: ProviderDriverKind.make("codex"), enabled: true },
    { instanceId: custom, driver: ProviderDriverKind.make("codex"), enabled: true },
  ];

  it("asks about live agents that have no saved answer", () => {
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: config({}, live) }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([codex, custom]);
  });

  it("asks only about instances whose usage access can be changed", () => {
    const managed = {
      ...config({ codex: { driver: "codex" } }, live),
      managedPolicy: { organization: "Acme", lockedSettings: ["providerInstances.codex"] },
    };
    expect(unansweredUsageAccessRequests({ canAnswer: true, summary, config: managed })).toEqual([
      request(custom),
    ]);
    expect(mayAskForUsageAccess(managed)).toBe(true);
    const locked = {
      ...managed,
      managedPolicy: { organization: "Acme", lockedSettings: ["providerInstances"] },
    };
    expect(unansweredUsageAccessRequests({ canAnswer: true, summary, config: locked })).toEqual([]);
    expect(mayAskForUsageAccess(locked)).toBe(false);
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
