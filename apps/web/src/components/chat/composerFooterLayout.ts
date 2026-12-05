import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { presentCurrentValueLabel, presentDescriptorLabel } from "./traitsPresentation";

export type SelectTraitDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
export type BooleanTraitDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

/** Two descriptors fit as separate footer chips; the rest share one overflow menu. */
export const MAX_PRIMARY_TRAIT_CONTROLS = 2;

export interface TraitControlLayout {
  readonly primary: ReadonlyArray<SelectTraitDescriptor>;
  readonly overflowSelects: ReadonlyArray<SelectTraitDescriptor>;
  readonly overflowToggles: ReadonlyArray<BooleanTraitDescriptor>;
  readonly showOverflow: boolean;
}

export function planTraitControlLayout(
  selects: ReadonlyArray<SelectTraitDescriptor>,
  toggles: ReadonlyArray<BooleanTraitDescriptor>,
  maxPrimary: number = MAX_PRIMARY_TRAIT_CONTROLS,
): TraitControlLayout {
  const limit =
    Number.isInteger(maxPrimary) && maxPrimary > 0 ? maxPrimary : MAX_PRIMARY_TRAIT_CONTROLS;
  const primary = selects.slice(0, limit);
  const overflowSelects = selects.slice(limit);
  const overflowToggles = [...toggles];
  return {
    primary,
    overflowSelects,
    overflowToggles,
    showOverflow: overflowSelects.length > 0 || overflowToggles.length > 0,
  };
}

export interface TraitControlPresentation {
  readonly descriptorLabel: string;
  readonly valueLabel: string;
  readonly ariaLabel: string;
}

export function describeTraitControl(
  descriptor: SelectTraitDescriptor,
  rawValueLabel: string | null | undefined,
): TraitControlPresentation {
  const descriptorLabel = presentDescriptorLabel(descriptor);
  const valueLabel = presentCurrentValueLabel(descriptor, rawValueLabel) || descriptorLabel;
  return { descriptorLabel, valueLabel, ariaLabel: `${descriptorLabel}: ${valueLabel}` };
}
