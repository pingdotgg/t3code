export { createDraftSyncController } from "./pluginDraftSync.ts";
import {
  WS_METHODS,
  type PluginCollection,
  type PluginCollectionDocument,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export function createPluginEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    skills: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:plugins:skills",
      tag: WS_METHODS.pluginsSkillsList,
    }),
    setSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:set-skill",
      tag: WS_METHODS.pluginsSkillsSet,
    }),
    exportAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:export-account",
      tag: WS_METHODS.pluginsAccountExport,
    }),
    importAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:import-account",
      tag: WS_METHODS.pluginsAccountImport,
    }),
    inference: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:plugins:inference",
      tag: WS_METHODS.pluginsInferenceRead,
      staleTimeMs: 0,
    }),
    subscribe: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugins:subscribe",
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.pluginsSubscribe>) =>
        subscribe(WS_METHODS.pluginsSubscribe, input),
      idleTtlMs: 0,
    }),
    subscribeDraft: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugins:subscribe-draft",
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.pluginsSubscribeDraft>) =>
        subscribe(WS_METHODS.pluginsSubscribeDraft, input),
      idleTtlMs: 0,
    }),
    saveDraft: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:save-draft",
      tag: WS_METHODS.pluginsSaveDraft,
    }),
    collectionSubscribe: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugins:collection-subscribe",
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.pluginsCollectionSubscribe>) =>
        subscribe(WS_METHODS.pluginsCollectionSubscribe, input),
      idleTtlMs: 0,
    }),
    collectionMutate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:collection-mutate",
      tag: WS_METHODS.pluginsCollectionMutate,
    }),
    install: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:install",
      tag: WS_METHODS.pluginsInstall,
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:set-enabled",
      tag: WS_METHODS.pluginsSetEnabled,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugins:remove",
      tag: WS_METHODS.pluginsRemove,
    }),
  };
}

export function collectionGroups(
  definition: PluginCollection,
  documents: ReadonlyArray<PluginCollectionDocument>,
) {
  const { fields, groupBy, orderBy } = definition;
  const ordered =
    orderBy === undefined
      ? documents
      : [...documents].sort((a, b) =>
          (a.values[orderBy] || "9999-99-99").localeCompare(b.values[orderBy] || "9999-99-99"),
        );
  const groupField = fields.find(({ id }) => id === groupBy);
  if (groupField?.kind !== "select") return [{ label: undefined, documents: ordered }];
  const groups = new Map(
    groupField.options.map((label) => [label, [] as PluginCollectionDocument[]]),
  );
  const other: PluginCollectionDocument[] = [];
  for (const document of ordered) {
    (groups.get(document.values[groupField.id] ?? "") ?? other).push(document);
  }
  return [
    ...Array.from(groups, ([label, documents]) => ({ label, documents })),
    ...(other.length ? [{ label: undefined, documents: other }] : []),
  ];
}
