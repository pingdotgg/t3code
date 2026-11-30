import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ saves: [] as Array<() => void> }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: Atom.make(new Map()) }));
vi.mock("../../state/preferences", () => {
  const mobilePreferencesAtom = Atom.make(AsyncResult.success<object>({}));
  const run = (registry: AtomRegistry.AtomRegistry, input: { transform: (p: object) => object }) =>
    Effect.callback<void>((resume) => {
      const current = AsyncResult.getOrThrow(registry.get(mobilePreferencesAtom));
      const next = AsyncResult.success({ ...current, ...input.transform(current) });
      state.saves.push(() => (registry.set(mobilePreferencesAtom, next), resume(Effect.void)));
    });
  return { mobilePreferencesAtom, saveMobilePreferences: { label: "save", run } };
});

import { appAtomRegistry as registry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { installAgentThreadRowLayout as install } from "./agentThreadRowLayout";

const setConfigs = (...times: string[]) =>
  registry.set(
    environmentServerConfigsAtom as never,
    new Map(
      times.map((t) => [
        t,
        { settings: { defaultSidebarRowLayout: { top: [t] }, defaultSidebarRowLayoutSetAt: t } },
      ]),
    ),
  );
const saved = () => AsyncResult.getOrThrow(registry.get(mobilePreferencesAtom));

it("applies the newest set once, including one that arrives while an older one saves", async () => {
  setConfigs("2026-11-27", "2026-11-29", "2026-11-28");
  const dispose = install();
  setConfigs("2026-11-30");
  state.saves[0]!();
  expect(saved().threadRowLayout).toEqual({ top: ["2026-11-29"] });
  await vi.waitFor(() => expect(state.saves).toHaveLength(2));
  state.saves[1]!();
  expect(saved().threadRowLayoutSetAt).toBe("2026-11-30");
  dispose();
  install()();
  expect(state.saves).toHaveLength(2);
});
