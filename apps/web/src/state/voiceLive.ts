import { createVoiceLiveEnvironmentAtoms } from "@t3tools/client-runtime/voice-live";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const voiceLiveEnvironment = createVoiceLiveEnvironmentAtoms(connectionAtomRuntime);

/** Connected environment with Labs voice agent enabled, preferring the focused environment, then primary. */
export const voiceLiveEnvironmentIdAtom = Atom.family((preferredId: EnvironmentId | null) =>
  Atom.make((get) => {
    const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
    const configs = get(environmentPresentations.serverConfigsAtom);
    const primaryId = get(primaryEnvironmentIdAtom);
    const ordered: Array<EnvironmentId> = [];
    if (preferredId !== null && connectedIds.includes(preferredId)) ordered.push(preferredId);
    if (primaryId !== null && connectedIds.includes(primaryId) && !ordered.includes(primaryId)) {
      ordered.push(primaryId);
    }
    for (const id of connectedIds) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    for (const id of ordered) {
      const config = configs.get(id);
      if (
        config?.settings.voiceLiveEnabled === true &&
        config.environment.capabilities.voiceLive === true
      ) {
        return id;
      }
    }
    return null;
  }).pipe(Atom.withLabel("web-voice-live-environment-id")),
);
