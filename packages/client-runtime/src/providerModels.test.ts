import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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
import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";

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

  describe("a star in a model picker", () => {
    const provider = ProviderInstanceId.make("codex");
    const star = (model: string, favorite = true) => ({
      setModelFavorites: [{ provider, model, favorite }],
    });
    type Reply = AsyncResult.Success<void, unknown> | AsyncResult.Failure<void, unknown>;
    const offline = (): Reply =>
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: EnvironmentId.make("env"),
            message: "not connected",
          }),
        ),
      );
    const phase = (name: string) => AsyncResult.success({ phase: name });

    function setup() {
      const registry = AtomRegistry.make();
      const connection = Atom.make(phase("connected")).pipe(Atom.keepAlive);
      const state = { settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] } as ServerSettings };
      const sent: ServerSettingsPatch[] = [];
      let reply = (_patch: ServerSettingsPatch): Promise<Reply> =>
        Promise.resolve(AsyncResult.success(undefined));
      const target = {
        environmentId: "env",
        connection,
        readSettings: () => state.settings,
        send: (patch: ServerSettingsPatch) => {
          sent.push(patch);
          return reply(patch);
        },
      };
      return {
        registry,
        state,
        sent,
        tap: (patch: ServerSettingsPatch) => showModelWrite(registry, target, patch),
        answer: (next: typeof reply) => {
          reply = next;
        },
        connect: (name: string) => registry.set(connection, phase(name)),
        writes: () => registry.get(modelPickerWritesAtom("env")),
        shown: () =>
          applyModelWrites(state.settings, registry.get(modelPickerWritesAtom("env"))).favorites,
      };
    }

    it("shows while it saves, is sent once, and is taken back when refused", async () => {
      const { tap, answer, sent, shown, writes, state } = setup();
      const reply = Promise.withResolvers<Reply>();
      answer(() => reply.promise);
      const refused = tap(star("a"));
      expect(shown()).toEqual([{ provider, model: "a" }]);
      reply.resolve(AsyncResult.failure(Cause.fail(new Error("settings:write required"))));
      await refused;
      expect(sent).toHaveLength(1);
      expect(writes()).toEqual([]);

      answer(() => Promise.resolve(AsyncResult.success(undefined)));
      await tap(star("a"));
      expect(shown()).toEqual([{ provider, model: "a" }]);
      // Another client's later change shows once the settings stream moves on.
      state.settings = { ...state.settings, favorites: [] };
      expect(shown()).toEqual([]);
    });

    it("shows the last of two answered choices while the settings lag behind", async () => {
      for (const starred of [false, true]) {
        const { tap, sent, shown, state } = setup();
        const saved = [{ provider, model: "a" }];
        state.settings = { ...state.settings, favorites: starred ? saved : [] };
        await tap(star("a", !starred));
        expect(shown()).toEqual(starred ? [] : saved);
        await tap(star("a", starred));
        expect(shown()).toEqual(starred ? saved : []);
        expect(sent).toHaveLength(2);
      }
    });

    it("keeps no stand-in once the settings already show it", async () => {
      const { tap, answer, writes, state } = setup();
      answer((patch) => {
        state.settings = applyServerSettingsPatch(state.settings, patch);
        return Promise.resolve(AsyncResult.success(undefined));
      });
      await tap(star("a"));
      expect(writes()).toEqual([]);
      expect(applyModelWrites(state.settings, writes())).toBe(state.settings);
    });

    it("sends the last choice made without a connection once, when it connects", async () => {
      const { tap, answer, connect, sent, shown, writes, state } = setup();
      connect("disconnected");
      answer(() => Promise.resolve(offline()));
      await tap(star("a"));
      await tap(star("b"));
      await tap(star("a", false));
      await tap(star("a"));
      expect(sent).toHaveLength(4);
      expect(shown()).toEqual([
        { provider, model: "b" },
        { provider, model: "a" },
      ]);
      expect(writes()).toHaveLength(2);

      // Another device starred b meanwhile, so only a is still to be sent.
      state.settings = { ...state.settings, favorites: [{ provider, model: "b" }] };
      answer((patch) => {
        state.settings = applyServerSettingsPatch(state.settings, patch);
        return Promise.resolve(AsyncResult.success(undefined));
      });
      connect("connected");
      await Promise.resolve();
      await Promise.resolve();
      expect(sent.slice(4)).toEqual([
        { setModelFavorites: [{ provider, model: "a", favorite: true }] },
      ]);
      expect(writes()).toEqual([]);
      expect(state.settings.favorites).toEqual([
        { provider, model: "b" },
        { provider, model: "a" },
      ]);
      // Later connections have nothing left to send.
      connect("disconnected");
      connect("connected");
      await Promise.resolve();
      expect(sent).toHaveLength(5);
    });

    it("never sends again a request that may have reached the server", async () => {
      const { tap, answer, connect, sent, writes } = setup();
      answer(() => Promise.resolve(AsyncResult.failure(Cause.fail(new Error("socket closed")))));
      await tap(star("a"));
      expect(writes()).toEqual([]);
      connect("disconnected");
      connect("connected");
      await Promise.resolve();
      expect(sent).toHaveLength(1);
    });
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
