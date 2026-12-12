import type { SourceControlDefinition } from "../shared/definition.ts";

import type { SourceControlDriver } from "./driver.ts";

/** The plugin interface this build loads. A plugin written for another version is skipped. */
export const SOURCE_CONTROL_PLUGIN_API_VERSION = 1;

/**
 * One source control host. T3 Code bundles a plugin for each host it ships with and loads the
 * same shape from the server's plugin directory, so both register and run the same way.
 */
export interface SourceControlPlugin {
  readonly apiVersion: typeof SOURCE_CONTROL_PLUGIN_API_VERSION;
  /** Read at startup to recognize remotes and links, so it must not pull in the driver. */
  readonly definition: SourceControlDefinition;
  /** Called on first use: most servers only ever talk to one host. */
  readonly loadDriver: () => Promise<SourceControlDriver>;
}

export const defineSourceControlPlugin = (plugin: SourceControlPlugin): SourceControlPlugin =>
  plugin;
