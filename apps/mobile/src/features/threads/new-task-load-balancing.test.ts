import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  automaticEnvironmentLabel,
  loadBalancingCandidates,
  type LoadBalancingMachine,
  nextAutomaticEnvironmentStep,
  resolveAutomaticEnvironment,
} from "./new-task-load-balancing";

const one = EnvironmentId.make("one");
const two = EnvironmentId.make("two");
const codex = ProviderDriverKind.make("codex");

function machine(
  environmentId: EnvironmentId,
  overrides: Partial<LoadBalancingMachine> & {
    readonly provider?: Record<string, unknown>;
  } = {},
): LoadBalancingMachine {
  return {
    environmentId,
    projectId: null,
    connectionState: "connected",
    serverConfig: {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          ...overrides.provider,
        },
      ],
    } as unknown as Pick<ServerConfig, "providers" | "settings">,
    ...overrides,
  };
}

describe("loadBalancingCandidates", () => {
  const candidates = (
    machines: LoadBalancingMachine[],
    input: Partial<Omit<Parameters<typeof loadBalancingCandidates>[0], "machines">> = {},
  ) =>
    loadBalancingCandidates({
      machines,
      weights: {},
      provider: { driver: codex, instanceId: null },
      referencedEnvironmentIds: [],
      ...input,
    });

  it("keeps connected machines with weight whose provider can run", () => {
    expect(candidates([machine(one), machine(two)])).toEqual([one, two]);
  });

  it("drops machines that are offline, weighted to never, or lack a working provider", () => {
    expect(candidates([machine(one, { connectionState: "connecting" }), machine(two)])).toEqual([
      two,
    ]);
    expect(candidates([machine(one), machine(two)], { weights: { one: 0 } })).toEqual([two]);
    for (const provider of [
      { enabled: false },
      { installed: false },
      { status: "error" },
      { auth: { status: "unauthenticated" } },
      { availability: "unavailable" },
    ]) {
      expect(candidates([machine(one, { provider }), machine(two)])).toEqual([two]);
    }
    expect(candidates([machine(one, { serverConfig: null }), machine(two)])).toEqual([two]);
  });

  it("requires the selected provider instance", () => {
    expect(
      candidates([machine(one), machine(two, { provider: { instanceId: "codex_work" } })], {
        provider: { driver: codex, instanceId: ProviderInstanceId.make("codex_work") },
      }),
    ).toEqual([two]);
  });

  it("needs no provider while the model is unknown", () => {
    expect(
      candidates([machine(one, { serverConfig: null }), machine(two)], { provider: null }),
    ).toEqual([one, two]);
  });

  it("keeps a draft that references another thread on that thread's machine", () => {
    expect(candidates([machine(one), machine(two)], { referencedEnvironmentIds: [two] })).toEqual([
      two,
    ]);
  });
});

describe("resolveAutomaticEnvironment", () => {
  const base = {
    enabled: true,
    mode: null,
    openedForDraft: false,
    resolvedEnvironmentId: null,
    hasAttachments: false,
    hasWorkspaceChoice: false,
    submitting: false,
  } as const;

  it("balances new drafts and keeps opened drafts on their machine until Automatic is picked", () => {
    expect(resolveAutomaticEnvironment(base)).toEqual({
      automatic: true,
      balancing: true,
      rechecksBeforeSend: true,
    });
    expect(resolveAutomaticEnvironment({ ...base, openedForDraft: true })).toEqual({
      automatic: false,
      balancing: false,
      rechecksBeforeSend: false,
    });
    expect(resolveAutomaticEnvironment({ ...base, openedForDraft: true, mode: "auto" })).toEqual({
      automatic: true,
      balancing: true,
      rechecksBeforeSend: true,
    });
  });

  it("turns off with the preference or a manual pick", () => {
    expect(resolveAutomaticEnvironment({ ...base, enabled: false }).automatic).toBe(false);
    expect(resolveAutomaticEnvironment({ ...base, mode: "manual" }).automatic).toBe(false);
  });

  it("stops balancing once resolved, but still rechecks the machine when the draft is sent", () => {
    for (const patch of [{ resolvedEnvironmentId: one }, { submitting: true }]) {
      expect(resolveAutomaticEnvironment({ ...base, ...patch })).toEqual({
        automatic: true,
        balancing: false,
        rechecksBeforeSend: true,
      });
    }
  });

  it("keeps a draft tied to its machine by attachments or a chosen workspace", () => {
    for (const patch of [{ hasAttachments: true }, { hasWorkspaceChoice: true }]) {
      expect(resolveAutomaticEnvironment({ ...base, ...patch })).toEqual({
        automatic: true,
        balancing: false,
        rechecksBeforeSend: false,
      });
    }
  });

  it("never rechecks a draft whose machine was picked by hand", () => {
    expect(
      resolveAutomaticEnvironment({ ...base, mode: "manual", resolvedEnvironmentId: one })
        .rechecksBeforeSend,
    ).toBe(false);
  });
});

describe("nextAutomaticEnvironmentStep", () => {
  const base = {
    balancing: true,
    pending: false,
    chosenEnvironmentId: null,
    currentEnvironmentId: one,
  } as const;

  it("moves to a better machine even while other samples are pending", () => {
    expect(
      nextAutomaticEnvironmentStep({ ...base, pending: true, chosenEnvironmentId: two }),
    ).toEqual({ kind: "move", environmentId: two });
  });

  it("waits for pending samples, then settles on the current machine", () => {
    expect(nextAutomaticEnvironmentStep({ ...base, pending: true })).toEqual({ kind: "wait" });
    expect(nextAutomaticEnvironmentStep(base)).toEqual({ kind: "settle", environmentId: one });
    expect(nextAutomaticEnvironmentStep({ ...base, chosenEnvironmentId: one })).toEqual({
      kind: "settle",
      environmentId: one,
    });
  });

  it("does nothing when not balancing or without a machine", () => {
    expect(nextAutomaticEnvironmentStep({ ...base, balancing: false })).toEqual({ kind: "wait" });
    expect(nextAutomaticEnvironmentStep({ ...base, currentEnvironmentId: null })).toEqual({
      kind: "wait",
    });
  });
});

describe("automaticEnvironmentLabel", () => {
  it("names the machine and shows when it is still checking", () => {
    const base = { automatic: true, balancing: true, pending: false, environmentLabel: "PC" };
    expect(automaticEnvironmentLabel(base)).toBe("Automatic · PC");
    expect(automaticEnvironmentLabel({ ...base, pending: true })).toBe(
      "Automatic · checking machines…",
    );
    expect(automaticEnvironmentLabel({ ...base, automatic: false })).toBe("PC");
  });
});
