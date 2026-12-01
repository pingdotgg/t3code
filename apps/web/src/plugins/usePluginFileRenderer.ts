import { type EnvironmentId, resolvePluginFileRenderer } from "@t3tools/contracts";

import { usePluginPreferences } from "./usePluginPreference";

export function usePluginFileRenderer(environmentId: EnvironmentId | null, name: string | null) {
  const contributions = usePluginPreferences(name === null ? null : environmentId, "fileRenderers");
  if (name === null) return undefined;
  for (const { value } of contributions) {
    const renderer = resolvePluginFileRenderer(name, value);
    if (renderer !== undefined) return renderer;
  }
  return undefined;
}
