import type { ProviderDriverKind } from "@t3tools/contracts";

import type { ModelEsque } from "./providerIconUtils";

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

/**
 * Shows each notice once however many instances raise it. If any of them is badged, it names all
 * of them, and it links to Provider settings if any of them can update there.
 */
export function groupUpdateRequiredNotices(
  notices: ReadonlyArray<{
    readonly notice: string;
    readonly instanceName: string;
    readonly badged: boolean;
    readonly canUpdateInSettings: boolean;
  }>,
) {
  const groups = new Map<
    string,
    { names: string[]; badged: boolean; canUpdateInSettings: boolean }
  >();
  for (const { notice, instanceName, badged, canUpdateInSettings } of notices) {
    const group = groups.get(notice) ?? { names: [], badged: false, canUpdateInSettings: false };
    group.names.push(instanceName);
    group.badged ||= badged;
    group.canUpdateInSettings ||= canUpdateInSettings;
    groups.set(notice, group);
  }
  return Array.from(groups, ([notice, { names, badged, canUpdateInSettings }]) => ({
    notice,
    instanceNames: badged ? names : [],
    canUpdateInSettings,
  }));
}
