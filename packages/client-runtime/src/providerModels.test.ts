import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  bulkHideModels,
  createModelFavoriteWrites,
  foldProviderModels,
  forgetModelPatch,
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
  outstandingModelWrites,
  settleModelWrite,
  shownModelFavorites,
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
    // One that was just hidden keeps its place, so the others count it when they move.
    const held = listProviderModels(
      {
        models: ["a", "b", "c"].map((slug) => model(slug)),
        hiddenModels: ["b"],
        favoriteModels: [],
        modelOrder: [],
      },
      new Map([["b", false]]),
      "",
    );
    expect(moveProviderModel(held.rows, "a", 2)).toEqual(["b", "c", "a"]);
  });

  it("hides only what the filter leaves, and never folds away favorites or custom models", () => {
    const lists = {
      models: [
        ...Array.from({ length: 40 }, (_, index) => model(`m${index}`)),
        model("m-mine", true),
      ],
      hiddenModels: ["m31"],
      favoriteModels: ["m39", "m-gone"],
      modelOrder: [],
    };
    expect(bulkHideModels(listProviderModels(lists, new Map(), "m3"))).toEqual({
      hidden: true,
      slugs: ["m39", "m3", "m30", "m32", "m33", "m34", "m35", "m36", "m37", "m38"],
    });
    expect(bulkHideModels(listProviderModels(lists, new Map(), "m31"))).toEqual({
      hidden: false,
      slugs: ["m31"],
    });

    const { rows } = listProviderModels(lists, new Map(), "");
    const folded = foldProviderModels(rows, new Set(["m30"])).map(({ model: { slug } }) => slug);
    expect(folded).toHaveLength(22);
    expect(folded).toEqual(expect.arrayContaining(["m39", "m-gone", "m30", "m-mine"]));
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

  it("shows a picker's stars at once and ends on the saved list when a save is lost", () => {
    const [environmentId, otherId] = [EnvironmentId.make("one"), EnvironmentId.make("two")];
    const provider = ProviderInstanceId.make("codex");
    const star = (favorite: boolean) => ({
      setModelFavorites: [{ provider, model: "a", favorite }],
    });
    const writes = createModelFavoriteWrites();
    const shown = (settings: typeof saved, id = environmentId) =>
      shownModelFavorites(writes.read(), id, settings).map((favorite) => favorite.model);
    const saved = { ...DEFAULT_SERVER_SETTINGS, favorites: [] };

    const starred = writes.add(environmentId, star(true), saved);
    expect(shown(saved)).toEqual(["a"]);
    expect(shown(saved, otherId)).toEqual([]);
    const unstarred = writes.add(environmentId, star(false), saved);
    expect(shown(saved)).toEqual([]);
    starred(saved);
    // The connection drops under the second tap. It is not sent again: the first one shows.
    unstarred(null);
    expect(shown(saved)).toEqual(["a"]);
    // Whatever the settings report next wins, here another client's removal.
    expect(shown({ ...saved, favorites: [] })).toEqual([]);
  });

  it("keeps the other favorites a device saved when a custom model is removed first", () => {
    const provider = ProviderInstanceId.make("opencode");
    const favorites = ["my-custom", "retained"].map((slug) => ({ provider, model: slug }));
    const settings = { ...DEFAULT_SERVER_SETTINGS, favorites: null };
    const patch = forgetModelPatch(
      settings,
      [],
      provider,
      {
        models: [model("retained")],
        hiddenModels: [],
        modelOrder: [],
        favoriteModels: ["my-custom", "retained"],
        favorites,
      },
      { lists: null, favorites: null },
      "my-custom",
    );
    const saved = applyServerSettingsPatch(settings, patch ?? {});
    expect(resolveModelPreferences(saved, { favorites }).favorites).toEqual([
      { provider, model: "retained" },
    ]);
  });
});
