import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import {
  parseRoutingPriority,
  planAccountFieldMutation,
  planClaudeAccountSave,
  resolveAccountBillingState,
  withAccountApiSpending,
  withAccountAutoRouting,
  withAccountBilling,
  withAccountRoutingPriority,
} from "./claudeAccounts.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const work = ProviderInstanceId.make("claudeAgent_work");

describe("planClaudeAccountSave", () => {
  it("adds a signed-in config folder as a new Claude instance with a free id", () => {
    const providerInstances: ServerSettings["providerInstances"] = {
      [work]: { driver: claude, config: { homePath: "~/.claude-work" } },
    };
    const plan = (name: string, configDir: string) =>
      planClaudeAccountSave(
        {
          providerInstances,
          policy: undefined,
          instanceId: null,
          draft: { name, configDir },
        },
        mFallback,
      );

    expect(plan(" Work ", " ~/.claude-willy ")).toEqual({
      mutation: {
        operation: "create",
        instanceId: "claudeAgent_work_2",
        instance: {
          driver: "claudeAgent",
          enabled: true,
          displayName: "Work",
          config: { homePath: "~/.claude-willy" },
        },
      },
    });
    expect(plan("", "~/.claude-willy")).toHaveProperty("error");
    expect(plan("Willy", " ")).toHaveProperty("error");
  });

  it("edits the name and folder without dropping the instance's other settings", () => {
    const providerInstances: ServerSettings["providerInstances"] = {
      [work]: {
        driver: claude,
        displayName: "Work",
        accentColor: "#ff0000",
        enabled: false,
        environment: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
        config: { homePath: "~/.claude-work", binaryPath: "/opt/claude", launchArgs: "--chrome" },
      },
    };
    const edit = (name: string, configDir: string) =>
      planClaudeAccountSave(
        {
          providerInstances,
          policy: undefined,
          instanceId: work,
          draft: { name, configDir },
        },
        mFallback,
      );

    expect(edit("Willy", "~/.claude-willy")).toEqual({
      mutation: {
        operation: "upsert",
        instanceId: work,
        instance: {
          ...providerInstances[work],
          displayName: "Willy",
          config: {
            binaryPath: "/opt/claude",
            launchArgs: "--chrome",
            homePath: "~/.claude-willy",
          },
        },
      },
    });
    // Clearing both falls back to the driver's label and the default ~/.claude folder.
    expect(edit("", "")).toEqual({
      mutation: {
        operation: "upsert",
        instanceId: work,
        instance: {
          driver: claude,
          accentColor: "#ff0000",
          enabled: false,
          environment: providerInstances[work]!.environment,
          config: { binaryPath: "/opt/claude", launchArgs: "--chrome" },
        },
      },
    });
    expect(
      planClaudeAccountSave(
        {
          providerInstances: { [work]: { driver: claude, config: { homePath: "~/.claude-work" } } },
          policy: undefined,
          instanceId: work,
          draft: { name: "", configDir: "" },
        },
        mFallback,
      ),
    ).toEqual({
      mutation: { operation: "upsert", instanceId: work, instance: { driver: claude } },
    });
  });

  it("refuses instances the managed policy pins", () => {
    const policy: ManagedPolicySummary = {
      organization: "Example Corp",
      lockedSettings: ["providerInstances.claudeAgent_work.config.homePath"],
    };
    expect(
      planClaudeAccountSave(
        {
          providerInstances: { [work]: { driver: claude } },
          policy,
          instanceId: work,
          draft: { name: "Work", configDir: "~/.claude-other" },
        },
        mFallback,
      ),
    ).toEqual({ error: "Managed by Example Corp." });
  });

  it("keeps billing and routing fields when editing the account name or config folder", () => {
    const existing: ProviderInstanceConfig = {
      driver: claude,
      displayName: "Work",
      billing: "api",
      routingPriority: 2,
      autoRouting: true,
      apiSpendingAuthorized: true,
      config: { homePath: "~/.claude-work" },
    };

    expect(
      planClaudeAccountSave(
        {
          providerInstances: { [work]: existing },
          policy: undefined,
          instanceId: work,
          draft: { name: "Work API", configDir: "~/.claude-api" },
        },
        mFallback,
      ),
    ).toEqual({
      mutation: {
        operation: "upsert",
        instanceId: work,
        instance: {
          driver: claude,
          displayName: "Work API",
          billing: "api",
          routingPriority: 2,
          autoRouting: true,
          apiSpendingAuthorized: true,
          config: { homePath: "~/.claude-api" },
        },
      },
    });
  });
});

describe("resolveAccountBillingState", () => {
  it("hides automated spending for subscription and unknown billing and defaults off", () => {
    const subscriptionState = resolveAccountBillingState({
      driver: claude,
      snapshot: { auth: { status: "authenticated", type: "max" } },
      config: { driver: claude },
    });
    expect(subscriptionState.billing).toEqual({ billing: "subscription", source: "detected" });
    expect(subscriptionState.billingEditable).toBe(false);
    expect(subscriptionState.showAutomatedSpending).toBe(false);
    expect(subscriptionState.apiSpendingAuthorized).toBe(false);
    expect(subscriptionState.autoRouting).toBe(false);
    expect(subscriptionState.routingPriorityText).toBe("");

    const unknownState = resolveAccountBillingState({
      driver: claude,
      snapshot: { auth: { status: "authenticated", type: "customEndpoint" } },
      config: { driver: claude },
    });
    expect(unknownState.billing).toEqual({ billing: "unknown" });
    expect(unknownState.billingEditable).toBe(true);
    expect(unknownState.showAutomatedSpending).toBe(false);
    expect(unknownState.apiSpendingAuthorized).toBe(false);
  });

  it("shows automated spending off by default for detected or declared API billing", () => {
    const detectedApi = resolveAccountBillingState({
      driver: claude,
      snapshot: { auth: { status: "authenticated", type: "apiKey" } },
      config: { driver: claude },
    });
    expect(detectedApi.billing).toEqual({ billing: "api", source: "detected" });
    expect(detectedApi.billingEditable).toBe(false);
    expect(detectedApi.showAutomatedSpending).toBe(true);
    expect(detectedApi.apiSpendingAuthorized).toBe(false);

    const declaredApi = resolveAccountBillingState({
      driver: claude,
      snapshot: { auth: { status: "authenticated", type: "customEndpoint" } },
      config: { driver: claude, billing: "api", routingPriority: 0, autoRouting: true },
    });
    expect(declaredApi.billing).toEqual({ billing: "api", source: "declared" });
    expect(declaredApi.billingEditable).toBe(true);
    expect(declaredApi.showAutomatedSpending).toBe(true);
    expect(declaredApi.apiSpendingAuthorized).toBe(false);
    expect(declaredApi.autoRouting).toBe(true);
    expect(declaredApi.routingPriorityText).toBe("0");
  });
});

describe("billing and routing field builders", () => {
  it("authorizing and revoking spending only touches apiSpendingAuthorized", () => {
    const base: ProviderInstanceConfig = {
      driver: claude,
      displayName: "Work API",
      billing: "api",
      autoRouting: true,
      routingPriority: 1,
    };

    const authorized = withAccountApiSpending(base, claude, true);
    expect(authorized).toEqual({ ...base, apiSpendingAuthorized: true });

    const revoked = withAccountApiSpending(authorized, claude, false);
    expect(revoked).toEqual(base);
    expect("apiSpendingAuthorized" in revoked).toBe(false);
  });

  it("toggling autoRouting is independent of apiSpendingAuthorized", () => {
    const base: ProviderInstanceConfig = {
      driver: claude,
      displayName: "Work API",
      billing: "api",
    };

    const enabled = withAccountAutoRouting(base, claude, true);
    expect(enabled).toEqual({ ...base, autoRouting: true });
    expect("apiSpendingAuthorized" in enabled).toBe(false);

    const withSpending: ProviderInstanceConfig = { ...enabled, apiSpendingAuthorized: true };
    const disabled = withAccountAutoRouting(withSpending, claude, false);
    expect(disabled).toEqual({ ...base, apiSpendingAuthorized: true });
    expect("autoRouting" in disabled).toBe(false);
  });

  it("parses and updates routingPriority while rejecting negative or non-integer input", () => {
    expect(parseRoutingPriority("")).toEqual({ valid: true, value: undefined });
    expect(parseRoutingPriority("   ")).toEqual({ valid: true, value: undefined });
    expect(parseRoutingPriority("0")).toEqual({ valid: true, value: 0 });
    expect(parseRoutingPriority(" 4 ")).toEqual({ valid: true, value: 4 });
    expect(parseRoutingPriority("-1")).toEqual({ valid: false });
    expect(parseRoutingPriority("1.5")).toEqual({ valid: false });
    expect(parseRoutingPriority("abc")).toEqual({ valid: false });
    expect(parseRoutingPriority("1e2")).toEqual({ valid: false });

    const base: ProviderInstanceConfig = {
      driver: claude,
      displayName: "Work",
      routingPriority: 3,
      autoRouting: true,
    };
    const cleared = withAccountRoutingPriority(base, claude, "  ");
    expect(cleared).toEqual({ driver: claude, displayName: "Work", autoRouting: true });
    expect(cleared !== null && "routingPriority" in cleared).toBe(false);

    expect(withAccountRoutingPriority(base, claude, "0")).toEqual({ ...base, routingPriority: 0 });
    expect(withAccountRoutingPriority(base, claude, "-1")).toBeNull();
    expect(withAccountRoutingPriority(base, claude, "2.5")).toBeNull();
  });

  it("updates billing choice and removes billing when set to unknown", () => {
    const base: ProviderInstanceConfig = {
      driver: claude,
      displayName: "Custom",
      autoRouting: true,
    };
    const asApi = withAccountBilling(base, claude, "api");
    expect(asApi).toEqual({ ...base, billing: "api" });

    const cleared = withAccountBilling(asApi, claude, "unknown");
    expect(cleared).toEqual(base);
    expect("billing" in cleared).toBe(false);
  });

  it("builds whole-instance upsert mutations and enforces managed policy", () => {
    expect(
      planAccountFieldMutation(
        {
          providerInstances: {},
          policy: undefined,
          instanceId: work,
          driver: claude,
          next: (current) => withAccountAutoRouting(current, claude, true),
        },
        mFallback,
      ),
    ).toEqual({
      mutation: {
        operation: "upsert",
        instanceId: work,
        instance: { driver: claude, autoRouting: true },
      },
    });

    expect(
      planAccountFieldMutation(
        {
          providerInstances: { [work]: { driver: claude } },
          policy: undefined,
          instanceId: work,
          driver: claude,
          next: (current) => withAccountRoutingPriority(current, claude, "-3"),
        },
        mFallback,
      ),
    ).toBeNull();

    const policy: ManagedPolicySummary = {
      organization: "Example Corp",
      lockedSettings: ["providerInstances.claudeAgent_work"],
    };
    expect(
      planAccountFieldMutation(
        {
          providerInstances: { [work]: { driver: claude } },
          policy,
          instanceId: work,
          driver: claude,
          next: (current) => withAccountAutoRouting(current, claude, true),
        },
        mFallback,
      ),
    ).toEqual({ error: "Managed by Example Corp." });
  });
});
