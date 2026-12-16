import { useAtomValue } from "@effect/atom-react";
import { createPublicAccessAtoms } from "@t3tools/client-runtime/state/public-access";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentPresentations } from "./presentation";

const { publicAccessAtom, publicAccessSettingsAtom } = createPublicAccessAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
});

/** The host's Public access: its URL, tunnel status and the policy that may refuse it. */
export function usePublicAccess(environmentId: EnvironmentId) {
  return useAtomValue(publicAccessAtom(environmentId));
}

/** What the user saved, which a form edits; undefined while Public access is off. */
export function usePublicAccessSettings(environmentId: EnvironmentId) {
  return useAtomValue(publicAccessSettingsAtom(environmentId));
}
