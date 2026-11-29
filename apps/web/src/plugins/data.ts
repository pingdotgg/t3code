import type { PluginComposerData, PluginDataApi, PluginModulesApi } from "@t3tools/plugin-sdk/web";
import { createContext, use } from "react";

import appModuleIds from "./appModuleIds.json";

export type { PluginComposerData };

/** ChatView publishes the state it already resolved, so plugins never recompute it. */
export const PluginComposerDataContext = createContext<PluginComposerData | null>(null);

export const pluginModules: PluginModulesApi = {
  /** Every loadable module id, such as "state/environments" or "@t3tools/shared/usageLimits". */
  ids: () => appModuleIds,
  /** Load in activate, then call its hooks from components like the app does. */
  load: async <Module>(id: string): Promise<Module> => {
    const module = (await import("./appModules")).appModules.get(id);
    if (!module) throw new Error(`Unknown app module "${id}". host.modules.ids() lists them.`);
    return module as Module;
  },
};

export const pluginData: PluginDataApi = {
  useComposer: () => use(PluginComposerDataContext),
};
