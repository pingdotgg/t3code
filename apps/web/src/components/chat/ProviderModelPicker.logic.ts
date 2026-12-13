import type { ProviderDriverKind } from "@t3tools/contracts";

import type { ModelEsque } from "./providerIconUtils";

export interface ProviderModelPickerHeaderAction {
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}

export function triggerProviderModelPickerHeaderAction(
  action: ProviderModelPickerHeaderAction | undefined,
  disabled: boolean | undefined,
  closeMenu: () => void,
): boolean {
  if (!action || disabled) return false;
  action.onSelect();
  closeMenu();
  return true;
}

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "subProvider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return entry.models.find((candidate) => candidate.slug === model) ?? { slug: model, name: model };
}
