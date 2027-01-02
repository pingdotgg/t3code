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
import { SAVED_CHOICE_HOLD_MS } from "@t3tools/client-runtime/settings-save-queue";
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
  connections: new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<SupervisorConnectionState>>
  >(),
  persist: vi.fn(),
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
      getClientSettings: async () => ({ favorites: [{ provider, model }] }),
    },
  }),
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const Effect = await import("effect/Effect");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: ((id: EnvironmentId) => state.settings.get(id)) as never,
      updateSettings: {
        ...actual.serverEnvironment.updateSettings,
        run: (_registry: unknown, input: unknown) =>
          Effect.promise(
            () =>
              state.persist(input) as Promise<
                AsyncResult.Success<ServerSettings> | AsyncResult.Failure<ServerSettings, Error>
              >,
          ).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure"
                ? Effect.failCause(result.cause)
                : Effect.succeed(result.value),
            ),
          ),
      } as never,
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.persist) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ensureClientSettingsHydrated,
  startModelPreferencesMigration,
  useToggleEnvironmentModelFavorite,
  useEnvironmentModelPreferences,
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
  const toggle = useToggleEnvironmentModelFavorite(environmentId);
  const { favorites } = useEnvironmentModelPreferences(environmentId);
  const favorite = favorites.some((row) => row.provider === provider && row.model === model);
  const onClick = () => toggle(provider, model);
  toggles.push(onClick);
  return (
    <button aria-pressed={favorite} onClick={() => onClicked(onClick())}>
      Toggle favorite
    </button>
  );
}

function connectionState(phase: "offline" | "connected", generation: number) {
  return AsyncResult.success<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
    generation,
  });
}

async function setup() {
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (registry) => registry.dispose());
  state.settings.clear();
  state.connections.clear();
  const durable = new Map<EnvironmentId, ServerSettings>();
  const toggles: Array<() => Promise<void>> = [];
  const writes: Write[] = [];
  let pendingClick: Promise<void> | undefined;
  for (const id of [primaryId, remoteId]) {
    state.settings.set(id, Atom.make<ServerSettings | null>(initialSettings));
    state.connections.set(
      id,
      Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(
        connectionState("connected", 1),
      ),
    );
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
    starred: () =>
      screen!.container.querySelector("button")!.getAttribute("aria-pressed") === "true",
    click(): Promise<void> {
      screen!.container.querySelector("button")!.click();
      return pendingClick!;
    },
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

describe("environment favorite toggles", () => {
  it("shows a star before the reply and keeps it until the config catches up", async () => {
    await using fixture = await setup();
    await fixture.mount();
    const save = fixture.click();
    await act(async () => {});
    expect(fixture.starred()).toBe(true);
    fixture.writes[0]!.finish();
    await save;
    await fixture.mount(remoteId);
    expect(fixture.starred()).toBe(false);
    await fixture.mount();
    expect(fixture.starred()).toBe(true);
    await act(() => fixture.registry.set(settingsAtom(primaryId), fixture.durable.get(primaryId)!));
    await act(() => fixture.registry.set(settingsAtom(primaryId), initialSettings));
    expect(fixture.starred()).toBe(false);
  });

  it("replays only the last choice after a disconnect even with the picker closed", async () => {
    await using fixture = await setup();
    const { registry, click, mount, writes, durable } = fixture;
    const connection = state.connections.get(primaryId)!;
    const setPhase = (phase: "offline" | "connected", generation: number) =>
      registry.set(connection, connectionState(phase, generation));
    await mount();
    state.persist.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await act(click);
    expect(fixture.starred()).toBe(true);
    setPhase("offline", 1);
    await act(click);
    expect(fixture.starred()).toBe(false);
    expect(state.persist).toHaveBeenCalledTimes(1);
    await fixture.show(null);

    // The server received the first press but its response never made it back.
    const other = { provider, model: "another" };
    const snapshot = { ...initialSettings, favorites: [{ provider, model }, other] };
    durable.set(primaryId, snapshot);
    registry.set(settingsAtom(primaryId), snapshot);
    await act(() => setPhase("connected", 2));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.patch.setModelFavorites).toEqual([{ provider, model, favorite: false }]);
    await mount();
    expect(fixture.starred()).toBe(false);
    await act(() => writes[0]!.finish());
    expect(durable.get(primaryId)!.favorites).toEqual([other]);
    await act(() => registry.set(settingsAtom(primaryId), durable.get(primaryId)!));
    await act(() => setPhase("connected", 3));
    expect(writes).toHaveLength(1);
  });

  it("keeps the third tap selected through all three delayed echoes", async () => {
    await using fixture = await setup();
    const { registry, durable, writes, mount, click } = fixture;
    await mount();
    const saves = [click(), click(), click()];
    await act(async () => {});
    const echoes: ServerSettings[] = [];
    for (const [index, save] of saves.entries()) {
      writes[index]!.finish();
      await save;
      echoes.push(durable.get(primaryId)!);
    }
    for (const settings of echoes) {
      await act(() => registry.set(settingsAtom(primaryId), settings));
      expect(fixture.starred()).toBe(true);
    }
    // A later change from another client must be visible.
    await act(() => registry.set(settingsAtom(primaryId), initialSettings));
    expect(fixture.starred()).toBe(false);
  });

  it("gives way to another client when its own updates were merged into one", async () => {
    await using fixture = await setup();
    const { registry, durable, writes, mount, click } = fixture;
    await mount();
    const saves = [click(), click(), click()];
    await act(async () => {});
    using timers = vi.spyOn(globalThis, "setTimeout");
    for (const [index, save] of saves.entries()) {
      writes[index]!.finish();
      await save;
    }
    const release = timers.mock.calls.find(([, delay]) => delay === SAVED_CHOICE_HOLD_MS)![0];
    await act(() => registry.set(settingsAtom(primaryId), durable.get(primaryId)!));
    await act(() => registry.set(settingsAtom(primaryId), initialSettings));
    await act(() => (release as () => void)());
    await vi.waitFor(() => expect(fixture.starred()).toBe(false));
  });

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
