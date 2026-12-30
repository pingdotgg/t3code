import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  describeModelSetting,
  type ModelSettingTarget,
  offersPickedModel,
  skipTargetsWithoutModel,
} from "./settingsModels.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const selection: ModelSelection = { instanceId: claude, model: "opus" };
const provider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  models: [{ slug: "opus", name: "Claude Opus", isCustom: false, capabilities: null }],
} as unknown as ServerProvider;

const target = (
  label: string,
  settings: Partial<ServerSettings> = {},
  providers: ModelSettingTarget["providers"] = [provider],
): ModelSettingTarget => ({
  environmentId: EnvironmentId.make(label),
  label,
  projectId: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  providers,
});

const skipped = (targets: ReadonlyArray<ModelSettingTarget>, model = "opus") =>
  skipTargetsWithoutModel(
    targets,
    offersPickedModel({ shown: targets[0]!, selection: { instanceId: claude, model } }),
  ).note;

describe("a model setting over several environments", () => {
  it("skips and names the ones that cannot run a picked model", () => {
    const off = target("Studio", {
      providerInstances: { [claude]: { driver: provider.driver, enabled: false } },
    });
    const hidden = target("Studio", {
      providerModelPreferences: { [claude]: { hiddenModels: ["opus"], modelOrder: [] } },
    });
    const custom = target("Studio", {
      providerInstances: {
        [claude]: { driver: provider.driver, config: { customModels: ["my-model"] } },
      },
    });

    expect(skipped([target("Laptop"), target("Studio")])).toBeNull();
    expect(skipped([target("Laptop"), target("Studio", {}, null)])).toBeNull();
    for (const other of [off, hidden, target("Studio", {}, [])]) {
      expect(skipped([target("Laptop"), other])).toContain("unavailable on Studio");
    }
    expect(skipped([custom, target("Laptop")], "my-model")).toContain("unavailable on Laptop");
  });

  it("shows one value only when they all have it", () => {
    const chosen = target("Laptop", { defaultModelSelection: selection });
    const describeDefault = (targets: ReadonlyArray<ModelSettingTarget>) =>
      describeModelSetting(targets, "defaultModelSelection");

    expect(describeDefault([target("Laptop"), target("Studio")])).toMatchObject({
      unset: true,
      value: "Automatic",
    });
    expect(describeDefault([chosen, target("Studio")])).toMatchObject({
      selection: null,
      unset: false,
      value: "Mixed",
    });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: { ...selection } })]),
    ).toMatchObject({ selection, value: "Claude Opus", note: null });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: selection }, [])]).note,
    ).toMatch(/^Studio: /);
  });

  it("resolves the model display name across targets when the first lacks it", () => {
    const withProvider = target("Studio", { defaultModelSelection: selection });
    const loading = target("Laptop", { defaultModelSelection: selection }, null);
    const missing = target("Laptop", { defaultModelSelection: selection }, []);
    const withoutModel = target("Laptop", { defaultModelSelection: selection }, [
      { ...provider, models: [] },
    ]);

    expect(describeModelSetting([loading, withProvider], "defaultModelSelection")).toMatchObject({
      value: "Claude Opus",
      note: null,
    });
    expect(describeModelSetting([missing, withProvider], "defaultModelSelection")).toMatchObject({
      value: "Claude Opus",
      note: "Laptop: This provider is not available on this environment.",
    });
    expect(
      describeModelSetting([withoutModel, withProvider], "defaultModelSelection"),
    ).toMatchObject({
      value: "Claude Opus",
      note: null,
    });
  });

  it("reports every failing target and labels differing failure reasons", () => {
    const ok = target("Laptop", { defaultModelSelection: selection });
    const disabled = (label: string) =>
      target(label, {
        defaultModelSelection: selection,
        providerInstances: { [claude]: { driver: provider.driver, enabled: false } },
      });
    const missing = (label: string) => target(label, { defaultModelSelection: selection }, []);
    const describeDefault = (targets: ReadonlyArray<ModelSettingTarget>) =>
      describeModelSetting(targets, "defaultModelSelection");

    // Subset fails for the same reason -> group labels concisely.
    expect(describeDefault([ok, disabled("Studio"), disabled("Mini")]).note).toBe(
      "Studio, Mini: Claude is turned off.",
    );
    // Duplicate labels for the same reason (e.g. two checkouts on one host) deduplicate.
    expect(describeDefault([ok, disabled("Studio"), disabled("Studio")]).note).toBe(
      "Studio: Claude is turned off.",
    );
    // Subset fails for different reasons -> keep every target and reason inline.
    expect(describeDefault([ok, disabled("Studio"), missing("Mini")]).note).toBe(
      "Studio: Claude is turned off. · Mini: This provider is not available on this environment.",
    );
    // All targets fail for different reasons -> keep labels and every reason.
    expect(describeDefault([disabled("Laptop"), missing("Studio")]).note).toBe(
      "Laptop: Claude is turned off. · Studio: This provider is not available on this environment.",
    );
    // Shared and distinct reasons across targets -> group shared labels while keeping each reason.
    expect(describeDefault([disabled("Laptop"), missing("Studio"), disabled("Mini")]).note).toBe(
      "Laptop, Mini: Claude is turned off. · Studio: This provider is not available on this environment.",
    );
    // All targets fail for the same reason -> omit redundant labels.
    expect(describeDefault([disabled("Laptop"), disabled("Studio")]).note).toBe(
      "Claude is turned off.",
    );
  });
});
