import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderSignedIn,
  isProviderSignInActive,
  providerNames,
} from "@t3tools/client-runtime/provider-sign-in";
import {
  isProviderCheckPending,
  isProviderSnapshotHealthy,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { ProviderAuthenticationSection, SignInStatus } from "./ProviderAuthenticationSection";
import { ProviderSetupSection } from "./ProviderSetupSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function ProviderWizardAuthenticationStep({
  environmentId,
  environmentLabel,
  instanceId,
  onFinish,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly onFinish: () => void;
}) {
  const gt = useGT();
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    providers.find((candidate) => candidate.instanceId === instanceId),
  );
  const query = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const auth = query.data;
  const active = isProviderSignInActive(auth);
  const signedIn = provider !== undefined && isProviderSignedIn(provider, auth);
  const checking =
    provider === undefined ||
    isProviderCheckPending(provider) ||
    (provider.installed && !signedIn && !query.error && auth?.methods === undefined);
  const canAuthenticate = (auth?.methods?.length ?? 0) > 0;
  const needsAccount =
    provider !== undefined &&
    !checking &&
    (canAuthenticate ||
      active ||
      signedIn ||
      provider.auth.status === "unauthenticated" ||
      !isProviderSnapshotHealthy(provider));
  const done = signedIn || (!checking && !needsAccount);

  return (
    <>
      <WizardPanel className="min-h-72">
        <SettingsGroup variant="plain">
          {provider?.setup?.canInstall ? (
            // Installs the provider's CLI first when it is missing, then signs in.
            <ProviderSetupSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={instanceId}
              provider={provider}
              enabled={provider.enabled}
              readOnly={false}
              displayName={provider.displayName ?? provider.driver}
            />
          ) : provider && needsAccount ? (
            <ProviderAuthenticationSection
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={instanceId}
              provider={{
                ...provider,
                setup: {
                  ...provider.setup,
                  canInstall: provider.setup?.canInstall ?? false,
                  canAuthenticate:
                    canAuthenticate ||
                    (auth?.methods === undefined && provider.setup?.canAuthenticate === true),
                },
              }}
              readOnly={false}
            />
          ) : (
            <SettingsRow
              title={gt`Account`}
              description={
                checking ? (
                  <SignInStatus busy>{gt`Checking how to sign in…`}</SignInStatus>
                ) : (
                  gt`No sign-in needed. ${{ provider: providerNames(provider!).name }} is ready.`
                )
              }
            />
          )}
        </SettingsGroup>
      </WizardPanel>
      <WizardFooter>
        <Button
          size="sm"
          variant={done ? "default" : "outline"}
          disabled={active}
          onClick={onFinish}
        >
          {done ? gt`Done` : gt`Skip for now`}
        </Button>
      </WizardFooter>
    </>
  );
}
