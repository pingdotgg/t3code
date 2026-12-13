import { AuthProvidersManageScope, isManagedDriverAllowed } from "@t3tools/contracts";
import type { ForkSignInTarget } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { ProviderAccount } from "../settings/ProvidersScreen.tsx";
export function ForkInboxSignIn(inbox: ForkSignInTarget) {
  const { environmentId } = inbox.threadRef;
  const environment = useAtomValue(settingsTargetsAtom).find(
    (t) => t.environmentId === environmentId,
  );
  const provider = useAtomValue(environmentPresentations.providersByEnvironmentAtom)
    .get(environmentId)
    ?.find((p) => p.instanceId === inbox.instanceId);
  const permitted = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  if (
    !permitted ||
    !environment?.serverConfig ||
    !provider ||
    !isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver)
  )
    return null;
  return (
    <ProviderAccount
      key={inbox.instanceId}
      provider={provider}
      inbox={inbox}
      environmentId={environmentId}
      environmentLabel={environment.label}
    />
  );
}
