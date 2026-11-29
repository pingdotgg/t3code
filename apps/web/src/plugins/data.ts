import type { PluginComposerData, PluginDataApi, PluginModulesApi } from "@t3tools/plugin-sdk/web";
import { createContext, use } from "react";

export type { PluginComposerData };

/** ChatView publishes the state it already resolved, so plugins never recompute it. */
export const PluginComposerDataContext = createContext<PluginComposerData | null>(null);

// The app's own state, hooks and helpers, loaded on demand under the ids the authoring catalog lists.
const appModules = import.meta.glob([
  "../state/**/*.ts",
  "../hooks/**/*.ts",
  "../lib/**/*.ts",
  "!**/*.test.ts",
]);
const sharedModules = import.meta.glob([
  "../../../../packages/shared/src/*.ts",
  "../../../../packages/client-runtime/src/state/*.ts",
  "!**/*.test.ts",
]);

const moduleId = (path: string) =>
  path
    .replace(/^\.\.\/\.\.\/\.\.\/\.\.\/packages\/shared\/src\//, "@t3tools/shared/")
    .replace(/^\.\.\/\.\.\/\.\.\/\.\.\/packages\/client-runtime\/src\//, "@t3tools/client-runtime/")
    .replace(/^\.\.\//, "")
    .replace(/\.ts$/, "");

const loaders = new Map(
  Object.entries({ ...appModules, ...sharedModules }).map(([path, load]) => [moduleId(path), load]),
);

export const pluginModules: PluginModulesApi = {
  /** Every loadable module id, such as "state/environments" or "@t3tools/shared/usageLimits". */
  ids: (): readonly string[] => [...loaders.keys()].toSorted(),
  /** Load in activate, then call its hooks from components like the app does. */
  load: async <Module>(id: string): Promise<Module> => {
    const load = loaders.get(id);
    if (!load) throw new Error(`Unknown app module "${id}". host.modules.ids() lists them.`);
    return (await load()) as Module;
  },
};

export const pluginData: PluginDataApi = {
  useComposer: () => use(PluginComposerDataContext),
};
