import type { ModelSelection, RuntimeMode } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

/** The composer's pending picks for a thread, as apps/mobile keeps them in its draft settings. */
export type ComposerSettings = {
  readonly modelSelection?: ModelSelection;
  /** The thread's model when `modelSelection` was picked. */
  readonly pickedOver?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
};

/**
 * The composer's pick while the thread is still on the model it was picked over. Once another
 * client, an agent or a seat move changes the thread, the pick is stale and the thread's model wins.
 */
export function livePick(
  settings: ComposerSettings,
  threadModelSelection: ModelSelection | undefined,
): ModelSelection | undefined {
  const { modelSelection, pickedOver } = settings;
  if (!modelSelection || !pickedOver || !threadModelSelection) return modelSelection;
  return modelSelectionsEqual(pickedOver, threadModelSelection) ? modelSelection : undefined;
}
