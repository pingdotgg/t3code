import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, type Screen } from "../../test/render";

const state = vi.hoisted(() => ({
  catalog: null as unknown as Atom.Writable<{
    readonly isReady: boolean;
    readonly entries: ReadonlyMap<string, unknown>;
  }>,
  settings: new Map<string, unknown>(),
  configs: new Map<string, unknown>(),
  permissions: new Map<string, unknown>(),
  connections: new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<SupervisorConnectionState>>
  >(),
  persist: vi.fn(),
  readClientSettings: vi.fn(),
}));

vi.mock(import("~/connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  state.catalog = Atom.keepAlive(
    Atom.make<{ readonly isReady: boolean; readonly entries: ReadonlyMap<string, unknown> }>({
      isReady: true,
      entries: new Map(),
    }),
  );
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: state.catalog as never,
      stateAtom: ((id: EnvironmentId) => state.connections.get(id)) as never,
    },
  };
});
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({
    persistence: {
      getClientSettings: state.readClientSettings,
    },
  }),
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: ((id: EnvironmentId) => state.settings.get(id)) as never,
      configValueAtom: ((id: EnvironmentId) => state.configs.get(id) ?? Atom.make(null)) as never,
      updateSettings: {
        ...actual.serverEnvironment.updateSettings,
        permissionAtom: ((id: EnvironmentId) =>
          state.permissions.get(id) ?? Atom.make(true)) as never,
      } as never,
    },
  };
});
vi.mock("~/state/settingsWriter", () => ({
  saveEnvironmentSettings: (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
    state.persist({ environmentId, input: { patch } }),
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
  startModelPreferencesMigration,
  useEnvironmentModelFavorites,
} from "./useSettings";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const provider = ProviderInstanceId.make("codex_work");
const model = "gpt-6.1-sol";
const initialSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  favorites: [],
  providerModelPreferences: {},
} satisfies ServerSettings;
interface Write {
  environmentId: EnvironmentId;
  patch: ServerSettingsPatch;
  finish: (success?: boolean) => void;
}

const settingsAtom = (id: EnvironmentId) =>
  state.settings.get(id) as Atom.Writable<ServerSettings | null>;

function FavoriteEditor({
  environmentId,
  toggles,
  onClicked,
}: {
  environmentId: EnvironmentId;
  toggles: Array<() => Promise<void>>;
  onClicked: (pending: Promise<void>) => void;
}) {
  const { favorites, toggle } = useEnvironmentModelFavorites(environmentId);
  const onClick = () => toggle(provider, model);
  toggles.push(onClick);
  return (
    <button aria-pressed={favorites.length > 0} onClick={() => onClicked(onClick())}>
      Toggle favorite
    </button>
  );
}

async function setup() {
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (registry) => registry.dispose());
  state.readClientSettings.mockReset().mockResolvedValue({ favorites: [{ provider, model }] });
  __resetClientSettingsPersistenceForTests();
  state.settings.clear();
  state.configs.clear();
  state.permissions.clear();
  state.connections.clear();
  registry.set(state.catalog, { isReady: true, entries: new Map() });
  const durable = new Map<EnvironmentId, ServerSettings>();
  const toggles: Array<() => Promise<void>> = [];
  const writes: Write[] = [];
  let pendingClick: Promise<void> | undefined;
  for (const id of [primaryId, remoteId]) {
    state.settings.set(id, Atom.make<ServerSettings | null>(initialSettings));
    durable.set(id, initialSettings);
  }
  state.persist.mockReset().mockImplementation(
    ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { patch: ServerSettingsPatch };
    }) =>
      new Promise((resolve) => {
        writes.push({
          environmentId,
          patch: input.patch,
          finish: (success = true) => {
            if (!success) {
              resolve(AsyncResult.failure(Cause.fail(new Error("save failed"))));
              return;
            }
            const settings = applyServerSettingsPatch(durable.get(environmentId)!, input.patch);
            durable.set(environmentId, settings);
            resolve(AsyncResult.success(settings));
          },
        });
      }),
  );

  const environment = stack.move();
  let screen: Screen | undefined;
  const show = async (ui: ReactNode) => {
    const tree = <RegistryContext.Provider value={registry}>{ui}</RegistryContext.Provider>;
    if (screen) await screen.rerender(tree);
    else screen = environment.use(await render(tree));
  };

  return {
    registry,
    durable,
    toggles,
    writes,
    show,
    mount: (environmentId = primaryId) =>
      show(
        <FavoriteEditor
          environmentId={environmentId}
          toggles={toggles}
          onClicked={(pending) => {
            pendingClick = pending;
          }}
        />,
      ),
    click(): Promise<void> {
      screen!.container.querySelector("button")!.click();
      return pendingClick!;
    },
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

/** Connects both environments, each with `provider` and its own settings. */
function connectBoth(registry: AtomRegistry.AtomRegistry, remoteSettings: ServerSettings) {
  const providerEntry = { instanceId: provider, models: [{ slug: model, name: model }] };
  for (const id of [primaryId, remoteId]) {
    state.configs.set(
      id,
      Atom.make({
        settings: id === remoteId ? remoteSettings : initialSettings,
        providers: [providerEntry],
      }),
    );
    state.permissions.set(id, Atom.make(true));
    state.connections.set(
      id,
      Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(
        AsyncResult.success({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          generation: 1,
          phase: "connected" as const,
        }),
      ),
    );
  }
  registry.set(state.catalog, {
    isReady: true,
    entries: new Map([
      [primaryId, {}],
      [remoteId, {}],
    ]),
  });
}

describe("environment favorite toggles", () => {
  it.each([false])(
    "toggles twice before any server echo when initially favorited=%s",
    async (initiallyFavorited) => {
      await using fixture = await setup();
      const { registry, durable, writes, mount, click } = fixture;
      const favorites = initiallyFavorited ? [{ provider, model }] : [];
      const settings = { ...initialSettings, favorites };
      registry.set(settingsAtom(primaryId), settings);
      durable.set(primaryId, settings);
      await mount();
      const first = click();
      const second = click();
      await act(async () => {});
      expect(writes.map((write) => write.patch.setModelFavorites?.[0]?.favorite)).toEqual([
        !initiallyFavorited,
        initiallyFavorited,
      ]);
      writes[0]!.finish();
      await first;
      writes[1]!.finish();
      await second;
      expect(durable.get(primaryId)!.favorites).toEqual(favorites);
    },
  );

  it("shows a star while it saves and takes it back when the save fails", async () => {
    await using fixture = await setup();
    const { registry, durable, writes, mount, click } = fixture;
    await mount();
    const starred = () => document.querySelector("button")!.getAttribute("aria-pressed") === "true";

    const first = click();
    await act(async () => {});
    expect(starred()).toBe(true);
    writes[0]!.finish();
    await act(() => first);
    // The reply is in and the settings update is not: the star stays.
    expect(starred()).toBe(true);
    await act(async () => registry.set(settingsAtom(primaryId), durable.get(primaryId)!));
    expect(starred()).toBe(true);

    const second = click();
    await act(async () => {});
    expect(starred()).toBe(false);
    writes[1]!.finish(false);
    await act(() => second);
    expect(starred()).toBe(true);
  });

  it("mirrors a saved favorite toggle onto other connected writable environments", async () => {
    await using fixture = await setup();
    const { registry, writes, mount, click } = fixture;
    connectBoth(registry, initialSettings);

    await mount(primaryId);
    const pending = click();
    await act(async () => {});
    expect(writes).toHaveLength(1);
    expect(writes[0]!.environmentId).toBe(primaryId);

    writes[0]!.finish(true);
    await act(() => pending);
    await act(async () => {});

    expect(writes).toHaveLength(2);
    expect(writes[1]!.environmentId).toBe(remoteId);
    expect(writes[1]!.patch.setModelFavorites).toEqual([{ provider, model, favorite: true }]);
  });

  it("waits for the favorites this client kept before it claims another environment's list", async () => {
    await using fixture = await setup();
    const { registry, writes, mount, click } = fixture;
    const kept = Promise.withResolvers<{ favorites: ServerSettings["favorites"] }>();
    state.readClientSettings.mockReturnValueOnce(kept.promise);
    connectBoth(registry, { ...initialSettings, favorites: null });
    // Its own list, so a star an earlier test left behind is not shown here.
    registry.set(settingsAtom(primaryId), { ...initialSettings, favorites: [] });

    await mount(primaryId);
    const pending = click();
    await act(async () => {});
    writes[0]!.finish(true);
    await act(() => pending);
    expect(writes).toHaveLength(1);

    const favorites = [{ provider, model: "older-star" }];
    await act(async () => kept.resolve({ favorites }));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({
      environmentId: remoteId,
      patch: {
        migrateModelPreferences: { favorites },
        setModelFavorites: [{ provider, model, favorite: true }],
      },
    });
  });
});

describe("legacy model preferences migration", () => {
  it.each(["succeeds", "fails"] as const)(
    "waits for connection and retries only after reconnect when the first save %s",
    async (outcome) => {
      await using _fixture = await setup();
      const environmentId = EnvironmentId.make(`migration-${outcome}`);
      const otherId = EnvironmentId.make(`other-${outcome}`);
      for (const id of [environmentId, otherId]) {
        state.settings.set(
          id,
          Atom.keepAlive(Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS)),
        );
        state.connections.set(
          id,
          Atom.keepAlive(
            Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(
              AsyncResult.success(AVAILABLE_CONNECTION_STATE),
            ),
          ),
        );
      }
      let finishFirstSave = () => {};
      const firstSave = new Promise((resolve) => {
        finishFirstSave = () =>
          resolve(
            outcome === "succeeds"
              ? AsyncResult.success(DEFAULT_SERVER_SETTINGS)
              : AsyncResult.failure(Cause.fail(new Error("save failed"))),
          );
      });
      state.persist
        .mockReturnValueOnce(firstSave)
        .mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
      const connect = (id: EnvironmentId, generation: number) =>
        appAtomRegistry.set(
          state.connections.get(id)!,
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            generation,
            phase: "connected",
          }),
        );
      const pushSettings = (id = environmentId) =>
        appAtomRegistry.set(settingsAtom(id), { ...DEFAULT_SERVER_SETTINGS });
      const migration = (id: EnvironmentId) => ({
        environmentId: id,
        input: { patch: { migrateModelPreferences: { favorites: [{ provider, model }] } } },
      });

      appAtomRegistry.set(state.catalog, {
        isReady: true,
        entries: new Map([
          [environmentId, {}],
          [otherId, {}],
        ]),
      });
      using _migration = { [Symbol.dispose]: startModelPreferencesMigration() };
      await ensureClientSettingsHydrated();
      pushSettings();
      expect(state.persist).not.toHaveBeenCalled();

      connect(environmentId, 1);
      expect(state.persist).toHaveBeenCalledExactlyOnceWith(migration(environmentId));
      pushSettings();
      expect(state.persist).toHaveBeenCalledTimes(1);
      finishFirstSave();
      await firstSave;
      pushSettings();
      pushSettings();
      expect(state.persist).toHaveBeenCalledTimes(1);

      connect(otherId, 7);
      expect(state.persist).toHaveBeenLastCalledWith(migration(otherId));
      pushSettings(otherId);
      expect(state.persist).toHaveBeenCalledTimes(2);

      appAtomRegistry.set(
        state.connections.get(environmentId)!,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, generation: 1 }),
      );
      pushSettings();
      expect(state.persist).toHaveBeenCalledTimes(2);
      connect(environmentId, 2);
      pushSettings();
      expect(state.persist.mock.calls).toEqual([
        [migration(environmentId)],
        [migration(otherId)],
        [migration(environmentId)],
      ]);
    },
  );
});
