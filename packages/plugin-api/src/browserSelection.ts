import * as Schema from "effect/Schema";

import {
  BrowserProviderRelease,
  ProviderPluginSelection,
  validateRemoteProviderUrl,
} from "./release.ts";

export const BrowserProviderSelection = Schema.Union([
  ProviderPluginSelection,
  Schema.Struct({
    format: Schema.Literal(2),
    plugins: Schema.Array(
      Schema.Struct({ enabled: Schema.Boolean, release: BrowserProviderRelease }),
    ),
  }),
]);
export type BrowserProviderSelection = typeof BrowserProviderSelection.Type;

export const decodeBrowserProviderSelection = Schema.decodeUnknownSync(BrowserProviderSelection, {
  onExcessProperty: "error",
});

export function remoteWebEntry(entry: string): string | undefined {
  if (entry.startsWith("/federation/installed/")) return undefined;
  if (validateRemoteProviderUrl(entry) !== entry) {
    throw new Error("Remote provider web entries must be normalized absolute URLs.");
  }
  return entry;
}

export function projectBrowserSelection(
  selection: ProviderPluginSelection,
): BrowserProviderSelection {
  if (!selection.plugins.some(({ release }) => remoteWebEntry(release.artifacts.web.entry))) {
    return selection;
  }
  return {
    format: 2,
    plugins: selection.plugins.map(({ enabled, release: { artifacts, ...release } }) => ({
      enabled,
      release: { ...release, artifacts: { web: artifacts.web } },
    })),
  };
}

export function remoteWebOrigins(selection: BrowserProviderSelection): ReadonlyArray<string> {
  const origins = new Set<string>();
  for (const { enabled, release } of selection.plugins) {
    const entry = enabled ? remoteWebEntry(release.artifacts.web.entry) : undefined;
    if (entry) origins.add(new URL(entry).origin);
  }
  return [...origins];
}
