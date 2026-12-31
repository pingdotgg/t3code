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

  it("names the model and every environment that cannot run it", () => {
    const saved = { defaultModelSelection: selection };
    const off = (label: string) =>
      target(label, {
        ...saved,
        providerInstances: { [claude]: { driver: provider.driver, enabled: false } },
      });
    const missing = target("Studio", saved, []);
    const describeDefault = (targets: ReadonlyArray<ModelSettingTarget>) =>
      describeModelSetting(targets, "defaultModelSelection");

    expect(describeDefault([missing, target("Laptop", saved)])).toMatchObject({
      value: "Claude Opus",
      note: "Studio: This provider is not available on this environment.",
    });
    expect(describeDefault([off("Laptop"), missing, off("Mini")]).note).toBe(
      "Laptop, Mini: Claude is turned off. · Studio: This provider is not available on this environment.",
    );
    expect(describeDefault([off("Laptop"), off("Mini")]).note).toBe("Claude is turned off.");
  });
});
