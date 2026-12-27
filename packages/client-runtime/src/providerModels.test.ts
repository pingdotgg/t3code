import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  bulkHideModels,
  foldProviderModels,
  droppedModelIndex,
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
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

  it("drops a model where the screen showed it when the list changed during the drag", () => {
    const rows = (slugs: ReadonlyArray<string>, favoriteModels: ReadonlyArray<string> = []) =>
      listProviderModels(
        {
          models: slugs.map((slug) => model(slug)),
          hiddenModels: [],
          favoriteModels,
          modelOrder: slugs,
        },
        new Map(),
        "",
      ).rows;
    const shown = rows(["a", "b", "c", "d"]);
    const drop = (now: ReturnType<typeof rows>, to: number) => {
      const target = droppedModelIndex(shown, now, "b", to);
      return target === null ? null : moveProviderModel(now, "b", target);
    };
    expect(drop(shown, 2)).toEqual(["a", "c", "b", "d"]);
    expect(drop(rows(["b", "c", "d"]), 2)).toEqual(["c", "b", "d"]);
    expect(drop(rows(["a", "b", "d"]), 2)).toBeNull();
    expect(drop(rows(["new", "a", "b", "c", "d"]), 3)).toEqual(["new", "a", "c", "d", "b"]);
    expect(drop(rows(["a", "c", "d"]), 2)).toBeNull();
    expect(drop(rows(["a", "b", "c", "d"], ["b"]), 2)).toBeNull();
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
});
