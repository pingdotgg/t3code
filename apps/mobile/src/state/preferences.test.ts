import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("../lib/runtime", async () => {
  const Layer = await import("effect/Layer");
  return {
    runtime: { runPromise: vi.fn() },
    layer: Layer.empty,
  };
});

import { createMobilePreferencesState } from "./preferences";
import { useAtomCommand } from "./use-atom-command";
import * as MobilePreferences from "../persistence/mobile-preferences";

function makePreferencesState(
  service: Omit<MobilePreferences.MobilePreferencesStore["Service"], "update"> &
    Partial<Pick<MobilePreferences.MobilePreferencesStore["Service"], "update">>,
) {
  const completeService = MobilePreferences.MobilePreferencesStore.of({
    ...service,
    update:
      service.update ??
      ((transform) =>
        service.load.pipe(
          Effect.flatMap((current) => service.savePatch(transform(current))),
          Effect.mapError((cause) =>
            cause._tag === "MobilePreferencesSaveError"
              ? cause
              : new MobilePreferences.MobilePreferencesSaveError({ cause }),
          ),
        )),
  });
  return createMobilePreferencesState(
    Atom.runtime(Layer.succeed(MobilePreferences.MobilePreferencesStore, completeService)),
  );
}

describe("mobile preferences state", () => {
  it.effect("keeps both favorites when the React command sends updates before a render", () =>
    Effect.gen(function* () {
      let persisted: MobilePreferences.Preferences = { modelFavorites: [] };
      const state = makePreferencesState({
        load: Effect.succeed(persisted),
        savePatch: (patch) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...patch };
            return persisted;
          }),
        update: (transform) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...transform(persisted) };
            return persisted;
          }),
      });
      const registry = AtomRegistry.make();
      const unmountPreferences = registry.mount(state.preferencesAtom);
      yield* AtomRegistry.getResult(registry, state.preferencesAtom, { suspendOnWaiting: true });

      function useSavePreferences() {
        return useAtomCommand(state.savePreferences, { reportFailure: false });
      }
      const setters: Array<ReturnType<typeof useSavePreferences>> = [];
      function CaptureSetter() {
        setters.push(useSavePreferences());
        return null;
      }
      renderToString(
        createElement(RegistryContext.Provider, { value: registry }, createElement(CaptureSetter)),
      );
      const savePreferences = setters[0]!;
      const provider = ProviderInstanceId.make("codex");
      const first = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "astra" }],
        }),
      });
      const second = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "sol" }],
        }),
      });
      yield* Effect.promise(() => Promise.all([first, second]));

      expect(persisted.modelFavorites).toEqual([
        { provider, model: "astra" },
        { provider, model: "sol" },
      ]);

      yield* Effect.promise(() =>
        savePreferences({
          transform: (current) => ({
            modelFavorites: (current.modelFavorites ?? []).filter(
              (favorite) => favorite.model !== "astra",
            ),
          }),
        }),
      );
      expect(persisted.modelFavorites).toEqual([{ provider, model: "sol" }]);

      unmountPreferences();
      registry.dispose();
    }),
  );

  it.effect("keeps a cleared optional preference unset after later saves", () =>
    Effect.gen(function* () {
      let storedJson = JSON.stringify({
        workflowQuestionKind: "approval",
        themeMode: "dark",
      } satisfies MobilePreferences.Preferences);
      const clearStarted = yield* Deferred.make<void>();
      const finishClear = yield* Deferred.make<void>();
      const state = makePreferencesState({
        load: Effect.sync(() => JSON.parse(storedJson) as MobilePreferences.Preferences),
        savePatch: (patch) =>
          Effect.gen(function* () {
            if ("workflowQuestionKind" in patch && patch.workflowQuestionKind === undefined) {
              yield* Deferred.succeed(clearStarted, undefined);
              yield* Deferred.await(finishClear);
            }
            const current = JSON.parse(storedJson) as MobilePreferences.Preferences;
            const next: MobilePreferences.Preferences = { ...current, ...patch };
            storedJson = JSON.stringify(next);
            return next;
          }),
      });
      const registry = AtomRegistry.make();
      const unmountPreferences = registry.mount(state.preferencesAtom);
      const initial = yield* AtomRegistry.getResult(registry, state.preferencesAtom, {
        suspendOnWaiting: true,
      });
      expect(initial).toEqual({ workflowQuestionKind: "approval", themeMode: "dark" });

      const clearSave = runAtomCommand(
        registry,
        state.savePreferences,
        { workflowQuestionKind: undefined },
        { reportFailure: false },
      );
      yield* Deferred.await(clearStarted);
      const optimistic = registry.get(state.preferencesAtom);
      expect(AsyncResult.isSuccess(optimistic)).toBe(true);
      if (AsyncResult.isSuccess(optimistic)) {
        expect(optimistic.value.workflowQuestionKind).toBeUndefined();
      }

      yield* Deferred.succeed(finishClear, undefined);
      yield* Effect.promise(() => clearSave);
      yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          state.savePreferences,
          { codeWordBreak: true },
          { reportFailure: false },
        ),
      );

      const afterUnrelatedSave = registry.get(state.preferencesAtom);
      expect(AsyncResult.isSuccess(afterUnrelatedSave)).toBe(true);
      if (AsyncResult.isSuccess(afterUnrelatedSave)) {
        expect(afterUnrelatedSave.value).toEqual({
          themeMode: "dark",
          codeWordBreak: true,
        });
      }

      unmountPreferences();
      registry.dispose();
    }),
  );
});
