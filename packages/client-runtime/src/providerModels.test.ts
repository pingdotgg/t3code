import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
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
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

import {
  bulkHideModels,
  createModelFavoriteWrites,
  foldProviderModels,
  forgetModelPatch,
  hideModelsPatch,
  listProviderModels,
  mirrorModelFavoritePatches,
  mirrorModelFavorites,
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

  describe("picker stars", () => {
    const [environmentId, otherId] = [EnvironmentId.make("one"), EnvironmentId.make("two")];
    const provider = ProviderInstanceId.make("codex");
    const notConnected = AsyncResult.failure<ServerSettings, unknown>(
      Cause.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "not connected" })),
    );
    const lostOnItsWay = AsyncResult.failure<ServerSettings, unknown>(Cause.interrupt());

    function setup() {
      const registry = AtomRegistry.make();
      onTestFinished(() => registry.dispose());
      const settings = Atom.make<ServerSettings>({ ...DEFAULT_SERVER_SETTINGS, favorites: [] });
      const sessions = Atom.make(1);
      const newSession = () => registry.update(sessions, (count) => count + 1);
      const writes = createModelFavoriteWrites();
      // The environment: it keeps what it is sent and reports it only when told to.
      let server = registry.get(settings);
      const sent: boolean[] = [];
      let reply: AtomCommandResult<ServerSettings, unknown> | null = null;
      return {
        newSession,
        sent,
        fail: (result: typeof reply) => (reply = result),
        report: () => registry.set(settings, server),
        shown: (id = environmentId) =>
          shownModelFavorites(writes.read(), id, registry.get(settings)).map(({ model }) => model),
        star: (favorite: boolean) =>
          writes.save({
            environmentId,
            registry,
            settings,
            sessions,
            patch: { setModelFavorites: [{ provider, model: "a", favorite }] },
            send: async (patch) => {
              if (reply !== null) return reply;
              sent.push(favorite);
              server = applyServerSettingsPatch(server, patch);
              return AsyncResult.success(server);
            },
          }),
      };
    }

    it("shows a star at once, and the saved list when its save is lost on the way", async () => {
      const { star, shown, fail, report, sent } = setup();
      const starred = star(true);
      expect(shown()).toEqual(["a"]);
      expect(shown(otherId)).toEqual([]);
      await starred;
      expect(shown()).toEqual(["a"]);
      report();

      fail(lostOnItsWay);
      const unstarred = star(false);
      expect(shown()).toEqual([]);
      // Its outcome is unknown, so it is not sent again: the settings say what was saved.
      expect(await unstarred).toBe(lostOnItsWay);
      expect(shown()).toEqual(["a"]);
      expect(sent).toEqual([true]);
    });

    it("sends a star removed with no session on the environment's next one", async () => {
      const { star, shown, fail, report, newSession, sent } = setup();
      await star(true);
      report();

      fail(notConnected);
      expect(await star(false)).toBeNull();
      expect(shown()).toEqual([]);
      expect(sent).toEqual([true]);

      // The environment still has the star, and no other client touches it.
      fail(null);
      newSession();
      expect(sent).toEqual([true, false]);
      report();
      expect(shown()).toEqual([]);
    });

    it("sends it at once when the next session is up before the failure returns", async () => {
      const { star, shown, fail, report, newSession, sent } = setup();
      await star(true);
      report();

      fail(notConnected);
      const unstarred = star(false);
      fail(null);
      newSession();
      expect(await unstarred).toBeNull();
      expect(sent).toEqual([true, false]);
      report();
      expect(shown()).toEqual([]);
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

  describe("mirroring favorites across environments", () => {
    const primary = EnvironmentId.make("primary");
    const mini = EnvironmentId.make("mini");
    const readonlyEnv = EnvironmentId.make("readonly");
    const managedEnv = EnvironmentId.make("managed");
    const differentProviderEnv = EnvironmentId.make("other-provider");
    const codex = ProviderInstanceId.make("codex");
    const claude = ProviderInstanceId.make("claudeAgent");

    const providerFixture = (instanceId: ProviderInstanceId): ServerProvider =>
      ({
        instanceId,
        driver: instanceId === claude ? "claudeAgent" : "codex",
        models: [model("gpt-6.3-astra")],
      }) as unknown as ServerProvider;

    it("mirrors only to writable, unlocked environments that share the provider and differ", () => {
      const patches = mirrorModelFavoritePatches(
        primary,
        [{ provider: codex, model: "gpt-6.3-astra", favorite: true }],
        [
          {
            environmentId: primary,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
            providers: [providerFixture(codex)],
            canWriteSettings: true,
          },
          {
            environmentId: mini,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
            providers: [providerFixture(codex)],
            canWriteSettings: true,
          },
          {
            environmentId: readonlyEnv,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
            providers: [providerFixture(codex)],
            canWriteSettings: false,
          },
          {
            environmentId: managedEnv,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
            providers: [providerFixture(codex)],
            managedPolicy: { organization: "Acme", lockedSettings: ["favorites"] } as never,
            canWriteSettings: true,
          },
          {
            environmentId: differentProviderEnv,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
            providers: [providerFixture(claude)],
            canWriteSettings: true,
          },
        ],
      );
      expect(patches).toEqual([
        {
          environmentId: mini,
          patch: {
            setModelFavorites: [{ provider: codex, model: "gpt-6.3-astra", favorite: true }],
          },
        },
      ]);
    });

    it("carries legacy favorites for unmigrated targets and leaves those with unread ones alone", () => {
      const legacy = [{ provider: claude, model: "claude-opus-5-6" }];
      const patches = mirrorModelFavoritePatches(
        primary,
        [{ provider: codex, model: "gpt-6.3-astra", favorite: true }],
        [
          {
            environmentId: mini,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: null },
            providers: [providerFixture(codex)],
            canWriteSettings: true,
            legacyFavorites: null,
          },
          {
            environmentId: differentProviderEnv,
            settings: { ...DEFAULT_SERVER_SETTINGS, favorites: null },
            providers: [providerFixture(codex)],
            canWriteSettings: true,
            legacyFavorites: legacy,
          },
        ],
      );
      expect(patches).toEqual([
        {
          environmentId: differentProviderEnv,
          patch: {
            migrateModelPreferences: { favorites: legacy },
            setModelFavorites: [{ provider: codex, model: "gpt-6.3-astra", favorite: true }],
          },
        },
      ]);
    });

    it("sends an unstar before the target's settings show the star it takes back", () => {
      const target = {
        environmentId: mini,
        settings: { ...DEFAULT_SERVER_SETTINGS, favorites: [] },
        providers: [providerFixture(codex)],
        canWriteSettings: true,
      };
      const unstar = [{ provider: codex, model: "gpt-6.3-astra", favorite: false }];
      expect(mirrorModelFavoritePatches(primary, unstar, [target])).toEqual([
        { environmentId: mini, patch: { setModelFavorites: unstar } },
      ]);
    });

    it("unstars the target's own slug when the source names the model by an alias", () => {
      const provider = {
        ...providerFixture(codex),
        models: [{ ...model("gpt-6.3-astra"), aliases: ["astra"] }],
      };
      const patches = mirrorModelFavoritePatches(
        primary,
        [{ provider: codex, model: "astra", favorite: false }],
        [
          {
            environmentId: mini,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              favorites: [{ provider: codex, model: "gpt-6.3-astra" }],
            },
            providers: [provider],
            canWriteSettings: true,
          },
        ],
      );
      expect(patches[0]?.patch.setModelFavorites).toEqual([
        { provider: codex, model: "gpt-6.3-astra", favorite: false },
      ]);
    });

    it("keeps a target's model when the source's alias for another one names it there", () => {
      const catalog = (aliased: string, other: string) => [
        {
          ...providerFixture(codex),
          models: [{ ...model(aliased), aliases: ["default"] }, model(other)],
        },
      ];
      const sent: Array<ServerSettingsPatch["setModelFavorites"]> = [];
      mirrorModelFavorites({
        sourceEnvironmentId: primary,
        changes: [
          { provider: codex, model: "model-old", favorite: false },
          { provider: codex, model: "default", favorite: false },
        ],
        environmentIds: [primary, mini],
        isConnected: () => true,
        readConfig: (id) => ({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            favorites: ["model-old", "model-new"].map((slug) => ({ provider: codex, model: slug })),
          },
          providers:
            id === primary ? catalog("model-old", "model-new") : catalog("model-new", "model-old"),
        }),
        canWriteSettings: () => true,
        send: (_environmentId, patch) => void sent.push(patch.setModelFavorites),
      });
      expect(sent).toEqual([[{ provider: codex, model: "model-old", favorite: false }]]);
    });

    it("sends only to connected environments with loaded configs", () => {
      const sent: Array<{ environmentId: EnvironmentId; favorite: boolean }> = [];
      mirrorModelFavorites({
        sourceEnvironmentId: primary,
        changes: [{ provider: codex, model: "gpt-6.3-astra", favorite: false }],
        environmentIds: [primary, mini, readonlyEnv],
        isConnected: (id) => id === mini,
        readConfig: () => ({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            favorites: [{ provider: codex, model: "gpt-6.3-astra" }],
          },
          providers: [providerFixture(codex)],
        }),
        canWriteSettings: () => true,
        send: (environmentId, patch) => {
          sent.push({ environmentId, favorite: patch.setModelFavorites?.[0]?.favorite ?? true });
        },
      });
      expect(sent).toEqual([{ environmentId: mini, favorite: false }]);
    });
  });
});
