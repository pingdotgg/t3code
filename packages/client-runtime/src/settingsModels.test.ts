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
  savedModelSettings,
  skipTargetsWithoutModel,
  withPickedModelSetting,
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

  it("shows a picked model until the settings report it or a later change", () => {
    const key = "defaultModelSelection";
    const sonnet: ModelSelection = { instanceId: claude, model: "sonnet" };
    const before = [target("Laptop", { [key]: selection }), target("Studio", { [key]: selection })];
    const keeps = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
      environmentId === EnvironmentId.make("Studio");
    const sent = {
      selection: sonnet,
      keeps,
      from: savedModelSettings(before, key),
      landed: false,
    };
    const models = (targets: ReadonlyArray<ModelSettingTarget>) =>
      targets.map(({ settings }) => settings[key]?.model);

    expect(models(withPickedModelSetting(before, key, sent))).toEqual(["sonnet", "opus"]);
    expect(withPickedModelSetting(before, key, null)).toBe(before);
    // Made for other environments than the ones selected now.
    expect(withPickedModelSetting([before[0]!], key, sent)).toHaveLength(1);
    expect(models(withPickedModelSetting([before[0]!], key, sent))).toEqual(["opus"]);

    const landed = { ...sent, landed: true };
    expect(models(withPickedModelSetting(before, key, landed))).toEqual(["sonnet", "opus"]);
    const elsewhere = [target("Laptop", { [key]: null }), before[1]!];
    expect(withPickedModelSetting(elsewhere, key, landed)).toBe(elsewhere);
    // An unsaved pick stays over whatever arrives meanwhile.
    expect(models(withPickedModelSetting(elsewhere, key, sent))).toEqual(["sonnet", "opus"]);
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
});
