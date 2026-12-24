import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, part, plural } from "gt-i18n";

export const modelCountLabel = (count: number) =>
  msg`${plural(
    { count },
    {
      one: part`${{ count }} model`,
      other: part`${{ count }} models`,
    },
  )}`;

export function sameModel(left: ModelSelection, right: ModelSelection) {
  return left.instanceId === right.instanceId && left.model === right.model;
}

export function includesModel(selections: ReadonlyArray<ModelSelection>, model: ModelSelection) {
  return selections.some((item) => sameModel(item, model));
}

export function toggleModelSelection(
  selections: ReadonlyArray<ModelSelection>,
  model: ModelSelection,
) {
  if (!includesModel(selections, model)) return [...selections, model];
  return selections.length === 1
    ? selections
    : selections.filter((item) => !sameModel(item, model));
}

/** Instance IDs are environment-local. A comparison must never silently use a fallback model. */
export function matchSandboxModel(
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  selection: ModelSelection,
): ModelSelection | null {
  const matches = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.driver === driver &&
      provider.status === "ready" &&
      provider.models.some((model) => model.slug === selection.model),
  );
  const match =
    matches.find((provider) => provider.instanceId === selection.instanceId) ?? matches[0];
  return match ? { ...selection, instanceId: match.instanceId } : null;
}
