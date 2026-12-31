import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  applyModelWrites,
  bulkHideModels,
  foldProviderModels,
  forgetModelPatch,
  hideModelsPatch,
  listProviderModels,
  modelPickerWritesAtom,
  moveProviderModel,
  outstandingModelWrites,
  settleModelWrite,
  showModelWrite,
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

  it("shows a picker's star while it saves, sends it once, and takes back a refused one", async () => {
    const registry = AtomRegistry.make();
    const provider = ProviderInstanceId.make("codex");
    const patch = { setModelFavorites: [{ provider, model: "a", favorite: true }] };
    let settings = { ...DEFAULT_SERVER_SETTINGS, favorites: [] };
    const shown = () =>
      applyModelWrites(settings, registry.get(modelPickerWritesAtom("env"))).favorites;
    const send = (tag: "Success" | "Failure") => {
      let sends = 0;
      const reply = Promise.withResolvers<{ readonly _tag: string }>();
      const done = showModelWrite(
        registry,
        "env",
        () => settings,
        patch,
        () => {
          sends += 1;
          return reply.promise;
        },
      );
      return {
        sends: () => sends,
        finish: async () => {
          reply.resolve({ _tag: tag });
          await done;
        },
      };
    };

    const refused = send("Failure");
    expect(shown()).toEqual([{ provider, model: "a" }]);
    await refused.finish();
    expect(refused.sends()).toBe(1);
    expect(shown()).toEqual([]);
    expect(applyModelWrites(settings, registry.get(modelPickerWritesAtom("env")))).toBe(settings);

    const saved = send("Success");
    await saved.finish();
    expect(shown()).toEqual([{ provider, model: "a" }]);
    // Another client's later change shows once the settings stream moves on.
    settings = { ...settings, favorites: [] };
    expect(shown()).toEqual([]);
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
