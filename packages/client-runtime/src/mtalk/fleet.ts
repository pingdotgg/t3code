import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export function createMtalkFleetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    search: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:search",
      tag: WS_METHODS.mtalkFleetSearch,
    }),
    searchCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:search-command",
      tag: WS_METHODS.mtalkFleetSearch,
    }),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:status",
      tag: WS_METHODS.mtalkFleetStatus,
    }),
    statusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:status-command",
      tag: WS_METHODS.mtalkFleetStatus,
    }),
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:update-config",
      tag: WS_METHODS.mtalkFleetUpdateConfig,
    }),
    syncNow: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:sync-now",
      tag: WS_METHODS.mtalkFleetSyncNow,
    }),
    listRepos: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:list-repos",
      tag: WS_METHODS.mtalkFleetListRepos,
    }),
    listReposCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:list-repos-command",
      tag: WS_METHODS.mtalkFleetListRepos,
    }),
    upsertRepo: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:upsert-repo",
      tag: WS_METHODS.mtalkFleetUpsertRepo,
    }),
    importReposJson: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:import-repos-json",
      tag: WS_METHODS.mtalkFleetImportReposJson,
    }),
    ensureRepo: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:ensure-repo",
      tag: WS_METHODS.mtalkFleetEnsureRepo,
    }),
  };
}
