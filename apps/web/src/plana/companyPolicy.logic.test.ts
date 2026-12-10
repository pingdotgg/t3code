import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { describe, expect, it } from "vite-plus/test";

import {
  clientSettingPathsForRow,
  hiddenSettingRowIds,
  policyDocumentProblem,
  policyEntry,
  toggleAllowedDriver,
  withLimits,
  withPolicyEntry,
  withProviderInstance,
  withUi,
} from "./companyPolicy.logic";

describe("company policy logic", () => {
  it("sets, reads, and clears policy entries including nested overrides", () => {
    const start: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Acme Fastigheter",
      clientSettings: {
        "sidebarRowLayout.top": { value: ["title"], locked: false },
      },
    };
    const updated = withPolicyEntry(
      start,
      { scope: "client", key: "sidebarRowLayout" },
      { value: { top: ["title", "spacer", "time"], hidden: ["branch"] }, locked: true },
    );
    expect(updated.clientSettings).toEqual({
      sidebarRowLayout: {
        value: { top: ["title", "spacer", "time"], hidden: ["branch"] },
        locked: true,
      },
    });
    expect(policyEntry(updated, { scope: "client", key: "sidebarRowLayout" })).toEqual({
      value: { top: ["title", "spacer", "time"], hidden: ["branch"] },
      locked: true,
    });
    expect(
      withPolicyEntry(updated, { scope: "client", key: "sidebarRowLayout" }, undefined)
        .clientSettings,
    ).toBeUndefined();
  });

  it("maps client setting rows and hidden setting row ids", () => {
    expect(clientSettingPathsForRow("interface-font")).toEqual(["fontFamilySans"]);
    expect(clientSettingPathsForRow(undefined)).toEqual([]);
    expect([...hiddenSettingRowIds(["chatWidth", "defaultRuntimeMode"])]).toEqual([
      "chat-width",
      "default-permissions",
    ]);
  });

  it("validates limits.providers for unknown drivers and duplicate env var names", () => {
    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            allowedDrivers: [ProviderDriverKind.make("not-a-driver")],
          },
        },
      }),
    ).toContain("not a known provider");

    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            instances: {
              [ProviderDriverKind.make("not-a-driver")]: { locked: true },
            },
          },
        },
      }),
    ).toContain("not a known provider");

    expect(
      policyDocumentProblem({
        schemaVersion: 1,
        organization: "Acme",
        limits: {
          providers: {
            instances: {
              [ProviderDriverKind.make("claudeAgent")]: {
                locked: true,
                environment: [
                  { name: "HTTPS_PROXY", value: "https://a.example" },
                  { name: "https_proxy", value: "https://b.example" },
                ],
              },
            },
          },
        },
      }),
    ).toContain("repeats a variable");
  });

  it("patches and compacts ui, limits, and provider instances cleanly", () => {
    const base: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
    const withBrand = withUi(base, { appName: "Plana" });
    expect(withBrand.ui).toEqual({ appName: "Plana" });
    expect(withUi(withBrand, { appName: undefined }).ui).toBeUndefined();

    const pinned = withProviderInstance(base, "claudeAgent", { locked: true });
    expect(pinned.limits?.providers?.instances).toEqual({ claudeAgent: { locked: true } });
    expect(withProviderInstance(pinned, "claudeAgent", undefined).limits).toBeUndefined();

    const limited = withLimits(base, { telemetry: false });
    expect(limited.limits).toEqual({ telemetry: false });
    expect(withLimits(limited, { telemetry: undefined }).limits).toBeUndefined();
  });

  it("defaults STARTING_ORG_POLICY allowedDrivers to claudeAgent and toggles cleanly", () => {
    expect(STARTING_ORG_POLICY.limits.providers.allowedDrivers).toEqual(["claudeAgent"]);
    expect(policyDocumentProblem(STARTING_ORG_POLICY)).toBeUndefined();

    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const cursor = ProviderDriverKind.make("cursor");
    const all = [claude, codex, cursor];
    const base: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };

    // Disabling one from unrestricted sets explicit remaining drivers.
    const withoutCodex = toggleAllowedDriver(base, codex, false, all);
    expect(withoutCodex.limits?.providers?.allowedDrivers).toEqual(["claudeAgent", "cursor"]);

    // Disabling down to one keeps that driver; trying to disable the last is a no-op.
    const onlyClaude = toggleAllowedDriver(withoutCodex, cursor, false, all);
    expect(onlyClaude.limits?.providers?.allowedDrivers).toEqual(["claudeAgent"]);
    expect(toggleAllowedDriver(onlyClaude, claude, false, all)).toBe(onlyClaude);

    // Re-enabling all known drivers clears allowedDrivers and compacts limits.
    const withCodex = toggleAllowedDriver(onlyClaude, codex, true, all);
    expect(withCodex.limits?.providers?.allowedDrivers).toEqual(["claudeAgent", "codex"]);
    const allAgain = toggleAllowedDriver(withCodex, cursor, true, all);
    expect(allAgain.limits).toBeUndefined();
  });
});
