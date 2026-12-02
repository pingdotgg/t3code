import { Atom } from "effect/reactivity";
import { EnvironmentId } from "@t3tools/contracts";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export const teamGitHubOnboardingAtom = Atom.make<EnvironmentId | null>(
  typeof sessionStorage !== "undefined" && sessionStorage.getItem("team.github.onboarding")
    ? EnvironmentId.make(sessionStorage.getItem("team.github.onboarding")!)
    : null,
).pipe(Atom.keepAlive);
export function openTeamGitHubOnboarding(environmentId: EnvironmentId) {
  sessionStorage.setItem("team.github.onboarding", environmentId);
  appAtomRegistry.set(teamGitHubOnboardingAtom, environmentId);
}
export function closeTeamGitHubOnboarding() {
  sessionStorage.removeItem("team.github.onboarding");
  appAtomRegistry.set(teamGitHubOnboardingAtom, null);
}
