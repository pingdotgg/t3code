/** An organization's workspace defaults in the mobile apps, which keep them with their preferences. */
import type {
  CabriCodeActiveOrgState,
  CabriCodeOrgWorkspaceDefaults,
} from "@t3tools/contracts/cabricodeCloud";
import type { MobileThemeIds } from "@t3tools/shared/mobileTheme";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type MobileOrgDefaultsPatch,
  mobileOrgDefaultsPatch,
  mobileOrgThemes,
} from "../cabricodeMobileOrgDefaults.ts";
import {
  type AppliedOrgDefaults,
  orgModelsOf,
  setActiveOrgModels,
} from "../cabricodeOrgWorkspaceDefaults.ts";
import { decodeOrgWorkspaceDefaults, followOrgDefaults } from "./cabricodeOrgWorkspaceDefaults.ts";

/** What the mobile apps draw has no use for CSS or code colors. */
const withoutWebParts = (
  defaults: CabriCodeOrgWorkspaceDefaults,
): CabriCodeOrgWorkspaceDefaults => ({
  ...defaults,
  themes: defaults.themes.map(({ definition, ...theme }) => {
    const { css: _css, syntax: _syntax, ...drawn } = definition;
    return { ...theme, definition: drawn };
  }),
});

export function createMobileOrgDefaults(options: {
  readonly label: string;
  /** What `saveStored` saved, or null. */
  readonly storedAtom: Atom.Atom<string | null>;
}) {
  const defaultsAtom = Atom.make((get) => decodeOrgWorkspaceDefaults(get(options.storedAtom))).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${options.label}:org-defaults`),
  );
  const themesAtom = Atom.make((get) => mobileOrgThemes(get(defaultsAtom))).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${options.label}:org-themes`),
  );

  /** Applies them for as long as the app runs. */
  const install = (input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly remoteAtom: Atom.Atom<
      AsyncResult.AsyncResult<CabriCodeOrgWorkspaceDefaults | null, unknown>
    >;
    readonly activeOrgAtom: Atom.Atom<AsyncResult.AsyncResult<CabriCodeActiveOrgState, unknown>>;
    readonly saveStored: (stored: string | null) => void;
    /** Saves what `patchFor` gives for the preferences as they are at that moment. */
    readonly adopt: (
      patchFor: (current: {
        readonly themeIds: MobileThemeIds;
        readonly applied: AppliedOrgDefaults | undefined;
      }) => MobileOrgDefaultsPatch | null,
    ) => void;
    readonly onForeground: (listener: () => void) => () => void;
  }): (() => void) => {
    const { registry } = input;
    const unsubscribe = registry.subscribe(
      defaultsAtom,
      (defaults) => {
        setActiveOrgModels(orgModelsOf(defaults));
        if (defaults === null) return;
        input.adopt(({ themeIds, applied }) => mobileOrgDefaultsPatch(defaults, themeIds, applied));
      },
      { immediate: true },
    );
    const follower = followOrgDefaults({
      registry,
      remoteAtom: input.remoteAtom,
      activeOrgAtom: input.activeOrgAtom,
      keep: withoutWebParts,
      read: () => registry.get(options.storedAtom),
      save: input.saveStored,
    });
    const stopForeground = input.onForeground(follower.refreshIfOld);
    return () => {
      unsubscribe();
      follower.stop();
      stopForeground();
    };
  };

  return { themesAtom, install } as const;
}
