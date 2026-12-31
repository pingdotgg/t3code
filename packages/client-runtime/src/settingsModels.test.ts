import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  describeModelSetting,
  type ModelSettingTarget,
  isPickedModelSuperseded,
  offersPickedModel,
  pickModel,
  pickTargetId,
  skipTargetsWithoutModel,
  withPickedModel,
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

  it("shows a picked model until the settings move past it, and never again after", () => {
    const key = "defaultModelSelection";
    const id = ({ environmentId, projectId }: ModelSettingTarget) =>
      pickTargetId(environmentId, projectId);
    const sonnet: ModelSelection = { instanceId: claude, model: "sonnet" };
    const models = (targets: ReadonlyArray<ModelSettingTarget>) =>
      targets.map(({ settings }) => settings[key]?.model ?? null);
    const both = (laptop: ModelSelection | null) => [
      target("Laptop", { [key]: laptop }),
      target("Studio", { [key]: selection }),
    ];
    const before = both(null);
    const sent = pickModel(before, key, id, sonnet, ({ label }) => label === "Studio");

    expect(models(withPickedModel(before, key, id, sent))).toEqual(["sonnet", "opus"]);
    expect(withPickedModel(before, key, id, null)).toBe(before);
    // Made for other environments than the ones selected now.
    expect(models(withPickedModel([before[0]!], key, id, sent))).toEqual([null]);
    // An unsaved pick stays over whatever arrives meanwhile.
    expect(models(withPickedModel(both(selection), key, id, sent))).toEqual(["sonnet", "opus"]);
    expect(isPickedModelSuperseded(sent, both(selection), key, id)).toBe(false);

    // What a holder does on each new settings: null, the pick, then null again from elsewhere.
    let held: typeof sent | null = { ...sent, landed: true };
    const shown = (laptop: ModelSelection | null) => {
      const targets = both(laptop);
      if (isPickedModelSuperseded(held, targets, key, id)) held = null;
      return models(withPickedModel(targets, key, id, held));
    };
    expect(shown(null)).toEqual(["sonnet", "opus"]);
    expect(shown(sonnet)).toEqual(["sonnet", "opus"]);
    expect(held).toBeNull();
    expect(shown(null)).toEqual([null, "opus"]);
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
