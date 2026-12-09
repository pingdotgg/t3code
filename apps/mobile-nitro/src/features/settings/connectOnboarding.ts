import { openAppLink } from "../../navigation/rootNavigation.ts";
import { cloudAccountAtom } from "../../state/cloud.ts";
import { loadPreferences, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";

/**
 * apps/mobile's requestConnectOnboarding: after `accountId` signs in, offers its environments,
 * unless it opted out or another account took its place meanwhile.
 */
export async function requestConnectOnboarding(accountId: string): Promise<void> {
  await loadPreferences();
  if (readPreferences().connectOnboardingOptOutAccounts.includes(accountId)) return;
  if (appAtomRegistry.get(cloudAccountAtom)?.userId !== accountId) return;
  openAppLink({ kind: "settings", screen: { name: "ConnectOnboarding" } });
}

export async function optOutOfConnectOnboarding(accountId: string): Promise<void> {
  await loadPreferences();
  const optedOut = readPreferences().connectOnboardingOptOutAccounts;
  if (optedOut.includes(accountId)) return;
  await savePreferences({ connectOnboardingOptOutAccounts: [...optedOut, accountId] });
}
