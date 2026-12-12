import { type EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { msg } from "gt-react";

import {
  getDisplayModelName,
  getTriggerDisplayModelName,
} from "~/components/chat/providerIconUtils";
import { m, type MessageResolver } from "~/i18n/messages";
import { useEnvironmentProviders } from "~/state/environments";

export interface AgentModelRef {
  readonly engine: string | null;
  readonly model: string | null;
}

export interface AgentModelCatalogEntry {
  readonly driverKind: ProviderDriverKind;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly shortName?: string | undefined;
    readonly subProvider?: string | undefined;
    readonly aliases?: ReadonlyArray<string> | undefined;
  }>;
}

export type AgentModelCatalog = ReadonlyArray<AgentModelCatalogEntry>;

const EMPTY_CATALOG: AgentModelCatalog = [];

export function engineDriverKind(engine: string | null): ProviderDriverKind | null {
  switch (engine) {
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "codex":
      return ProviderDriverKind.make("codex");
    default:
      return null;
  }
}

function normalizeModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/(?:\[\d+[km]\]|-\d{8})+$/, "");
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function humanizeModelId(modelId: string): string {
  return modelId
    .replace(/^claude-/, "")
    .replace(/(\d)-(?=\d)/g, "$1.")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(capitalize)
    .join(" ")
    .replace(/^Gpt (?=\d)/, "GPT-");
}

export function agentModelName(
  ref: AgentModelRef,
  catalog: AgentModelCatalog,
  resolve: MessageResolver = m,
): string {
  const modelId = normalizeModelId(ref.model ?? "");
  if (modelId) {
    const driverKind = engineDriverKind(ref.engine);
    for (const entry of catalog) {
      if (entry.driverKind !== driverKind) continue;
      const model = entry.models.find(
        ({ slug, aliases }) =>
          normalizeModelId(slug) === modelId ||
          aliases?.some((alias) => normalizeModelId(alias) === modelId),
      );
      if (!model) continue;
      const name = getTriggerDisplayModelName(model, driverKind);
      return /^\d/.test(name) ? getDisplayModelName(model) : name;
    }
    const name = humanizeModelId(modelId);
    if (name) return name;
  }
  const engine = ref.engine?.trim();
  return engine ? capitalize(engine) : resolve(msg("Model not recorded"));
}

export function agentModelFamily(
  ref: AgentModelRef,
  catalog: AgentModelCatalog,
  resolve: MessageResolver = m,
): string {
  const name = agentModelName(ref, catalog, resolve);
  const family = name
    .split(/\s+/)
    .filter((word) => word && !/\d|^(?:claude|gpt)$/i.test(word))
    .join(" ");
  return family || name;
}

export function groupByModel<T extends AgentModelRef>(
  items: ReadonlyArray<T>,
): ReadonlyArray<{ readonly ref: AgentModelRef; readonly items: ReadonlyArray<T> }> {
  const groups = new Map<string, { ref: AgentModelRef; items: T[] }>();
  for (const item of items) {
    const { engine, model } = item;
    const key = JSON.stringify([engine, model]);
    const group = groups.get(key);
    if (group) {
      group.items.push(item);
    } else {
      groups.set(key, { ref: { engine, model }, items: [item] });
    }
  }
  return [...groups.values()].sort((left, right) => {
    const leftModel = left.ref.model;
    const rightModel = right.ref.model;
    const countOrder = right.items.length - left.items.length;
    if (leftModel === rightModel) return countOrder;
    if (leftModel === null) return 1;
    if (rightModel === null) return -1;
    return countOrder || (leftModel < rightModel ? -1 : 1);
  });
}

export function useAgentModelCatalog(environmentId: EnvironmentId): AgentModelCatalog {
  const providers = useEnvironmentProviders().get(environmentId);
  return providers?.map(({ driver, models }) => ({ driverKind: driver, models })) ?? EMPTY_CATALOG;
}
