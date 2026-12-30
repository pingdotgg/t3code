import { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { inheritedModelSelection, withoutUltracode } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";

/** The options last set for each model, by provider instance and model slug. */
export const ModelOptionMemory = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
);
export type ModelOptionMemory = typeof ModelOptionMemory.Type;

export function rememberModelOptions(
  memory: ModelOptionMemory,
  { instanceId, model, options: picked }: ModelSelection,
): ModelOptionMemory {
  const options = withoutUltracode(picked);
  if (!options?.length) return memory;
  return { ...memory, [instanceId]: { ...memory[instanceId], [model]: options } };
}

export function withRememberedModelOptions<T extends ModelSelection>(
  memory: ModelOptionMemory,
  selection: T,
): T {
  const remembered = withoutUltracode(memory[selection.instanceId]?.[selection.model]);
  return !remembered?.length ||
    // Only a saved default brings Ultracode here, and it wins over the memory.
    withoutUltracode(selection.options) !== selection.options ||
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
    ? inheritedModelSelection(stored)
    : selection;
}
