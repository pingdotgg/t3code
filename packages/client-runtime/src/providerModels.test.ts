import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
  moveShownModel,
  outstandingModelWrites,
  settleModelWrite,
} from "./providerModels.ts";

const model = (slug: string, isCustom = false): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom,
  capabilities: null,
});

describe("provider models", () => {
  it("moves a model only within its group and saves the whole order", () => {
    const { rows } = listProviderModels(
      {
        models: ["a", "b", "c", "d"].map((slug) => model(slug)),
        hiddenModels: ["b"],
        favoriteModels: ["d", "gone"],
        modelOrder: ["c"],
      },
      new Map(),
      "",
    );
    expect(rows.map(({ model: { slug }, group }) => [slug, group])).toEqual([
      ["d", "favorite"],
      ["gone", "favorite"],
      ["c", "visible"],
      ["a", "visible"],
      ["b", "hidden"],
    ]);
    expect(moveProviderModel(rows, "a", 0)).toEqual(["d", "gone", "a", "c", "b"]);
    expect(moveProviderModel(rows, "c", "up")).toBeNull();
    expect(moveProviderModel(rows, "a", "down")).toBeNull();
    // A page without the hidden ones counts only what it lists, and they keep their place.
    const listed = [
      { model: model("a"), group: "favorite", hidden: false },
      { model: model("b"), group: "favorite", hidden: true },
      { model: model("c"), group: "favorite", hidden: false },
    ] as const;
    expect(moveShownModel(listed, "a", "down")).toEqual(["c", "b", "a"]);
  });

  it("shows a change until the settings that follow its reply, and takes back a failed one", () => {
    const patch = hideModelsPatch(ProviderInstanceId.make("codex"), ["a"], true);
    const settings = DEFAULT_SERVER_SETTINGS;
    const sent = [{ patch, saved: null }];
    expect(outstandingModelWrites(sent, settings)).toBe(sent);
    expect(settleModelWrite(sent, patch, null)).toEqual([]);

    const answered = settleModelWrite(sent, patch, settings);
    expect(outstandingModelWrites(answered, settings)).toBe(answered);
    expect(outstandingModelWrites(answered, applyServerSettingsPatch(settings, patch))).toEqual([]);
  });
});
