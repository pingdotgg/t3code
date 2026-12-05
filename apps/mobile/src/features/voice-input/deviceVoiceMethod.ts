import { Atom } from "effect/reactivity";

import { parakeetModel, type ParakeetState } from "../../native/parakeet";

/** Stored in the `deviceVoiceModelId` preference, the key upstream uses for on-device models. */
export const PARAKEET_V3_MODEL_ID = "FluidInference/parakeet-tdt-0.6b-v3-coreml";

export type DeviceVoiceMethod = "apple-speech" | "parakeet";

/** Unset, null and unknown ids mean the system engine; nothing here ever starts a download. */
export function deviceVoiceMethod(modelId: string | null | undefined): DeviceVoiceMethod {
  return modelId === PARAKEET_V3_MODEL_ID ? "parakeet" : "apple-speech";
}

/** The on-device model as native reports it, or null on platforms without Parakeet. */
export const parakeetStateAtom = Atom.make((get): ParakeetState | null => {
  if (!parakeetModel) return null;
  get.addFinalizer(parakeetModel.subscribe((state) => get.setSelf(state)));
  return parakeetModel.getState();
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input:parakeet"));
