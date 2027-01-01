import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import type { ThreadListSettings } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { HomeShells } from "../connection/environment-cache-store";
import { appAtomRegistry } from "./atom-registry";

/** The list rows of the last launch, until each environment's own shell is read. */
export const startupShellsAtom = Atom.make(new Map<EnvironmentId, EnvironmentShellState>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-startup-shells"),
);
/** The settings that say which rows to hide, while an environment's config is not read. */
export const startupListSettingsAtom = Atom.make(new Map<EnvironmentId, ThreadListSettings>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-startup-list-settings"),
);

export function showStartupShells(shells: HomeShells): void {
  if (shells.size === 0) return;
  // Together, so that no reader sees the rows without what hides some of them.
  Atom.batch(() => {
    appAtomRegistry.set(
      startupListSettingsAtom,
      new Map(Array.from(shells).flatMap(([id, home]) => (home ? [[id, home.settings]] : []))),
    );
    appAtomRegistry.set(
      startupShellsAtom,
      new Map(
        // The state each environment's own shell starts in, once it is read.
        Array.from(shells, ([id, home]) => [
          id,
          {
            ...EMPTY_SHELL_STATE,
            snapshot: Option.fromNullishOr(home?.snapshot),
            status: "synchronizing",
          },
        ]),
      ),
    );
  });
}

/**
 * For an environment that is removed or whose cache is cleared; all of them without an id. Its own
 * shell may not have been read yet, and the rows would return when it is added again.
 */
export function dropStartupShells(environmentId?: EnvironmentId): void {
  const without = <A>(states: ReadonlyMap<EnvironmentId, A>) =>
    new Map(environmentId === undefined ? [] : [...states].filter(([id]) => id !== environmentId));
  Atom.batch(() => {
    appAtomRegistry.update(startupShellsAtom, without);
    appAtomRegistry.update(startupListSettingsAtom, without);
  });
}
