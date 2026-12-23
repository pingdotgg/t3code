import { createVoiceLiveEnvironmentAtoms } from "@t3tools/client-runtime/voice-live";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const voiceLiveEnvironment = createVoiceLiveEnvironmentAtoms(connectionAtomRuntime);

/** Never route a focused thread's voice commands to a different environment. */
export const voiceLiveEnvironmentIdAtom = Atom.family((preferredId: EnvironmentId | null) =>
  Atom.make((get) => {
    const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
    const id = preferredId ?? get(primaryEnvironmentIdAtom);
    if (id === null || !connectedIds.includes(id)) return null;
    const config = get(environmentPresentations.serverConfigsAtom).get(id);
    return config?.settings.voiceLiveEnabled === true &&
      config.environment.capabilities.voiceLive === true
      ? id
      : null;
  }).pipe(Atom.withLabel("web-voice-live-environment-id")),
);
