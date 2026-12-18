import type { UiPlugin } from "./ui.ts";
import type { UiPluginRelease } from "./uiMetadata.ts";

export * from "./uiMetadata.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function validateUiPluginIdentity(module: unknown, release: UiPluginRelease): UiPlugin {
  if (!isRecord(module) || !isRecord(module.uiPlugin))
    throw new Error("A UI remote must export uiPlugin.");
  const plugin = module.uiPlugin;
  if (
    plugin.pluginId !== release.pluginId ||
    plugin.releaseId !== release.releaseId ||
    plugin.hostApiVersion !== release.hostApiVersion ||
    plugin.target !== "web"
  ) {
    throw new Error(`UI remote '${release.pluginId}' does not match its selected release.`);
  }
  if (
    !Array.isArray(plugin.contributions) ||
    plugin.contributions.length !== release.contributions.length ||
    (plugin.activate !== undefined && typeof plugin.activate !== "function")
  ) {
    throw new Error(`UI remote '${release.pluginId}' has invalid contributions or activation.`);
  }
  const localIds = new Set<string>();
  for (const contribution of plugin.contributions) {
    if (
      !isRecord(contribution) ||
      typeof contribution.localId !== "string" ||
      localIds.has(contribution.localId)
    )
      throw new Error("A UI remote has invalid or duplicate contribution identities.");
    localIds.add(contribution.localId);
    const declared = release.contributions.find((entry) => entry.localId === contribution.localId);
    if (!declared || contribution.kind !== declared.kind)
      throw new Error("A UI remote has an undeclared contribution.");
    if (declared.kind === "composer.intent.validate") {
      if (typeof contribution.validate !== "function") {
        throw new Error("A UI remote has an invalid contribution implementation.");
      }
    } else if (typeof contribution.Component !== "function") {
      throw new Error(
        "A UI remote has an invalid contribution implementation: export a function or class component; wrap memo, lazy, or forwardRef in a function.",
      );
    }
  }
  return plugin as unknown as UiPlugin;
}
