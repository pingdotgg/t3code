import { AuthProvidersManageScope, isManagedDriverAllowed } from "@t3tools/contracts";
import type { ForkSignInTarget } from "@t3tools/client-runtime/state/thread-requests";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { ProviderAuthenticationSection } from "../settings/ProviderAuthenticationSection";
export function ForkInboxSignIn(inbox: ForkSignInTarget) {
  const { environmentId } = inbox.threadRef;
  const environment = useEnvironment(environmentId);
  const provider = useEnvironmentProviders()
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
    <div className="my-2 rounded-lg border bg-background p-3 text-sm">
      <div className="font-medium">
        {provider.displayName ?? provider.driver} · {environment.label}
      </div>
      <ProviderAuthenticationSection
        key={inbox.instanceId}
        environmentId={environmentId}
        environmentLabel={environment.label}
        instanceId={provider.instanceId}
        provider={provider}
        readOnly={false}
        inbox={inbox}
      />
    </div>
  );
}
