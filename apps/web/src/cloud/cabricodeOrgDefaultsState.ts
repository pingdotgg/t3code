/**
 * The active organization's workspace defaults as this browser knows them. Kept apart from what
 * applies them, because the theme code reads them for the first paint.
 */
import {
  lockedOrgThemeId,
  orgModelsOf,
  orgThemeDefinitions,
} from "@t3tools/client-runtime/cabricode-org-workspace-defaults";
import { decodeOrgWorkspaceDefaults } from "@t3tools/client-runtime/state/cabricodeOrgWorkspaceDefaults";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

export const ORG_DEFAULTS_STORAGE_KEY = "cabricode:org-workspace-defaults:v1";

function readStorage(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(ORG_DEFAULTS_STORAGE_KEY);
  } catch {
    return null;
  }
}

const storedOrgDefaultsAtom = Atom.make(readStorage()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:stored-org-workspace-defaults"),
);

export const readStoredOrgDefaults = () => appAtomRegistry.get(storedOrgDefaultsAtom);

/** Null once the person signs out or changes organization, so nothing of the last one stays. */
export function storeOrgDefaults(stored: string | null): void {
  try {
    if (stored === null) window.localStorage.removeItem(ORG_DEFAULTS_STORAGE_KEY);
    else window.localStorage.setItem(ORG_DEFAULTS_STORAGE_KEY, stored);
  } catch {
    // Without the stored copy the next start paints the person's own theme until the cloud answers.
  }
  appAtomRegistry.set(storedOrgDefaultsAtom, stored);
}

export const syncOrgDefaultsFromStorage = () =>
  appAtomRegistry.set(storedOrgDefaultsAtom, readStorage());

export const orgDefaultsAtom = Atom.make((get) =>
  decodeOrgWorkspaceDefaults(get(storedOrgDefaultsAtom)),
).pipe(Atom.keepAlive, Atom.withLabel("web:org-workspace-defaults"));

export const orgThemeDefinitionsAtom = Atom.make((get) =>
  orgThemeDefinitions(get(orgDefaultsAtom)),
).pipe(Atom.keepAlive, Atom.withLabel("web:org-theme-definitions"));

/** The theme the org enforces, or null. Empty is the stock theme. */
export const enforcedThemeId = (): string | null =>
  lockedOrgThemeId(appAtomRegistry.get(orgDefaultsAtom));

export const orgModelsAtom = Atom.make((get) => orgModelsOf(get(orgDefaultsAtom))).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:org-models"),
);

export const orgModels = () => appAtomRegistry.get(orgModelsAtom);
