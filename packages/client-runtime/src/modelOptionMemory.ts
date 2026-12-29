import { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";

/** The options last set for each model, by provider instance and model slug. */
export const ModelOptionMemory = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
);
export type ModelOptionMemory = typeof ModelOptionMemory.Type;

/** Web's stored map may hold gaps where the mobile schema has none. */
type SparseModelOptionMemory = {
  readonly [instanceId: string]:
    | { readonly [model: string]: ReadonlyArray<ProviderOptionSelection> | undefined }
    | undefined;
};

export function rememberModelOptions<Memory extends SparseModelOptionMemory>(
  memory: Memory,
  { instanceId, model, options }: ModelSelection,
): Memory {
  if (!options?.length) return memory;
  return { ...memory, [instanceId]: { ...memory[instanceId], [model]: options } };
}

export function withRememberedModelOptions<T extends ModelSelection>(
  memory: ModelOptionMemory,
  selection: T,
): T {
  const remembered = memory[selection.instanceId]?.[selection.model];
  return remembered === undefined ||
    JSON.stringify(remembered) === JSON.stringify(selection.options ?? [])
    ? selection
    : { ...selection, options: remembered };
}

/** Picking the thread's own model again without options keeps the ones stored on the thread. */
export function withStoredModelOptions(
  selection: ModelSelection,
  stored: ModelSelection,
): ModelSelection {
  return !selection.options?.length &&
    selection.instanceId === stored.instanceId &&
    selection.model === stored.model
    ? stored
    : selection;
}
