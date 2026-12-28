import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

export type RuntimeModeSendDecision =
  | {
      readonly kind: "deliver";
      readonly runtimeMode: RuntimeMode;
      readonly expectedRuntimeMode: RuntimeMode;
    }
  | {
      readonly kind: "save";
      readonly runtimeMode: RuntimeMode;
      readonly expectedRuntimeMode: RuntimeMode;
    };

/** Decides whether a send can go out now or needs an idle thread-mode save first. */
export function resolveRuntimeModeSend(input: {
  readonly pick: RuntimeMode | undefined;
  readonly threadMode: RuntimeMode;
  readonly running: boolean;
  readonly dispatchMode: ActiveTurnComposerAction | "auto";
}): RuntimeModeSendDecision {
  const runtimeMode = input.pick ?? input.threadMode;
  if (
    input.dispatchMode === "steer" ||
    input.pick === undefined ||
    input.pick === input.threadMode ||
    input.running
  ) {
    return { kind: "deliver", runtimeMode, expectedRuntimeMode: input.threadMode };
  }
  return { kind: "save", runtimeMode, expectedRuntimeMode: input.threadMode };
}
