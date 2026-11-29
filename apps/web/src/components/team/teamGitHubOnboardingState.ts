import { Atom } from "effect/reactivity";
import type { EnvironmentId } from "@t3tools/contracts";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export const teamGitHubOnboardingAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);
export function openTeamGitHubOnboarding(environmentId: EnvironmentId) {
  appAtomRegistry.set(teamGitHubOnboardingAtom, environmentId);
}
export function closeTeamGitHubOnboarding() {
  appAtomRegistry.set(teamGitHubOnboardingAtom, null);
}
