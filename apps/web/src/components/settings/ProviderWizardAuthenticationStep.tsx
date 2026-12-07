import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Text } from "../ui/text";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { ProviderSetupSection } from "./ProviderSetupSection";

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
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const query = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const auth = query.data;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    provider?.auth.status === "authenticated" ||
    (provider?.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering = !signedIn && !query.error && auth?.methods === undefined;
  const canAuthenticate = (auth?.methods?.length ?? 0) > 0;

  return (
    <>
      <WizardPanel>
        {provider?.setup?.canInstall ? (
          // Installs the provider's CLI first when it is missing, then signs in.
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={provider}
            enabled={provider.enabled}
            readOnly={false}
            onEnable={() => undefined}
            displayName={provider.displayName ?? provider.driver}
          />
        ) : provider && (canAuthenticate || signedIn) ? (
          <ProviderAuthenticationSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={{
              ...provider,
              setup: {
                ...provider.setup,
                canInstall: provider.setup?.canInstall ?? false,
                canAuthenticate,
              },
            }}
            readOnly={false}
            presentation="inline"
          />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-card surface-card p-4">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {isDiscovering ? <Spinner size="sm" tone="muted" /> : null}
              <div className="min-w-0 space-y-0.5">
                <Text variant="label" tone="strong" render={<p />}>
                  {gt`Account`}
                </Text>
                <p className="text-meta text-muted-foreground">
                  {isDiscovering
                    ? gt`Discovering sign-in methods…`
                    : (query.error ??
                      auth?.message ??
                      gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`)}
                </p>
              </div>
            </div>
            {!isDiscovering && provider?.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="secondary"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                <T>Open docs</T>
              </Button>
            ) : null}
          </div>
        )}
      </WizardPanel>
      <WizardFooter>
        <Button
          size="sm"
          variant={signedIn ? "default" : "secondary"}
          disabled={active}
          onClick={onFinish}
        >
          {signedIn ? gt`Done` : gt`Skip for now`}
        </Button>
      </WizardFooter>
    </>
  );
}
