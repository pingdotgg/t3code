import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  ACCOUNT_DRIVERS,
  accountDisplayName,
  accountDriver,
  canAddAccount,
  newAccountInstance,
} from "@t3tools/client-runtime/provider-accounts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthProvidersManageScope,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { setUpInstance, welcomeSetupStep } from "../../onboarding/welcomeSetup.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { SetupAgentRow, useWelcomeSetup } from "../onboarding/WelcomeAgentSetup";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { ProviderOptionGrid } from "./AddProviderInstanceDialog";
import { closeAddAccount, useAccountServer, type AddAccountRequest } from "./addAccountDialogStore";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { providerClients } from "./providerDriverMeta";

const FORM_ID = "add-account";

/** Adds another Claude, ChatGPT, or Antigravity account and signs it in, in one dialog. */
export function AddAccountDialog({ request }: { readonly request: AddAccountRequest }) {
  const { environmentId } = request;
  const gt = useGT();
  const environmentLabel = useEnvironment(environmentId)?.label ?? "";
  const accountServer = useAccountServer(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const options = ACCOUNT_DRIVERS.filter((account) =>
    canAddAccount(accountServer, account.driver),
  ).flatMap((account) => {
    const definition = providerClients.definitions.find(
      (candidate) => candidate.driverKind === account.driver,
    );
    return definition ? [{ ...definition, label: account.name }] : [];
  });
  const [driver, setDriver] = useState(
    () =>
      options.find((option) => option.driverKind === request.driver)?.driverKind ??
      options[0]?.driverKind,
  );
  const account = driver ? accountDriver(driver) : undefined;
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);

  const setup = useWelcomeSetup({
    environmentId,
    // Accounts added here sign in with the CLI, so Set up never moves them to another mode.
    setupModeLocked: () => true,
    turnOn: async (provider) => {
      const instance = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
        ?.settings.providerInstances[provider.instanceId];
      if (instance === undefined) return false;
      const result = await persist({
        operation: "upsert",
        instanceId: provider.instanceId,
        instance: setUpInstance(instance, true),
      });
      return result._tag === "Success";
    },
    // The dialog shows one account, and closing it keeps the account to finish in Settings.
    finished: () => false,
    onCancel: () => undefined,
  });

  const create = async () => {
    if (pending || driver === undefined || name.trim().length === 0) return;
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setPending(true);
    const account = newAccountInstance({ driver, name, uniqueId: randomUUID() });
    const result = await persist({ operation: "create", ...account });
    setPending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not add the account`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`The settings update failed.`,
      });
      return;
    }
    request.onCreated?.(account.instanceId);
    setInstanceId(account.instanceId);
    setup.start([account.instanceId]);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeAddAccount();
      }}
    >
      <WizardPopup size="wide">
        {instanceId === null ? (
          <>
            <WizardHeader
              title={gt`Add account`}
              description={
                <T>
                  Add another account on <Var>{environmentLabel}</Var>. Your other accounts stay
                  signed in.
                </T>
              }
            />
            <WizardPanel>
              <form
                id={FORM_ID}
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void create();
                }}
              >
                <div className="grid gap-2">
                  <div id="add-account-provider" className="text-sm font-medium text-foreground">
                    {gt({ context: "wizard step" })`Provider`}
                  </div>
                  <ProviderOptionGrid
                    options={options}
                    value={driver ?? ProviderDriverKind.make("claudeAgent")}
                    disabled={pending}
                    columns={options.length === 3 ? 3 : 2}
                    onValueChange={(value) =>
                      setDriver(options.find((option) => option.driverKind === value)?.driverKind)
                    }
                    aria-labelledby="add-account-provider"
                  />
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                  <div className="grid min-w-0 gap-1">
                    <Label htmlFor="add-account-name">{gt`Account name`}</Label>
                    <p id="add-account-name-hint" className="text-xs text-muted-foreground">
                      {account && name.trim()
                        ? gt`Shows as ${{ name: accountDisplayName(account.name, name) }} in the model picker.`
                        : gt`Shown in the provider list and model picker.`}
                    </p>
                  </div>
                  <div className="w-full shrink-0 sm:w-64">
                    <Input
                      id="add-account-name"
                      autoFocus
                      aria-describedby="add-account-name-hint"
                      value={name}
                      disabled={pending}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={gt`e.g. Personal or Work`}
                    />
                  </div>
                </div>
                {driver ? (
                  <MultipleAccountsNote environmentId={environmentId} driver={driver} />
                ) : null}
              </form>
            </WizardPanel>
            <WizardFooter>
              <Button variant="outline" disabled={pending} onClick={closeAddAccount}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                form={FORM_ID}
                disabled={pending || !driver || name.trim().length === 0 || !canManageProviders}
              >
                {pending ? gt`Adding account…` : gt`Continue`}
              </Button>
            </WizardFooter>
          </>
        ) : (
          <AccountSignIn
            environmentId={environmentId}
            instanceId={instanceId}
            canSetUp={canManageProviders}
            setup={setup}
          />
        )}
      </WizardPopup>
    </Dialog>
  );
}

function AccountSignIn({
  environmentId,
  instanceId,
  canSetUp,
  setup,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly canSetUp: boolean;
  readonly setup: ReturnType<typeof useWelcomeSetup>;
}) {
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const phase = provider
    ? welcomeSetupStep(provider, serverConfig?.settings, true)
    : ("wait" as const);
  const ready = provider?.auth.status === "authenticated" && phase === "done";
  const name = provider ? resolveProviderInstanceDisplayName(provider) : "";

  return (
    <>
      <WizardHeader
        title={gt`Add account`}
        description={
          ready
            ? undefined
            : gt`Sign in with the account you want to use as ${{ account: name }}. If your browser is signed in to a different one, switch accounts on the sign-in page.`
        }
      />
      <WizardPanel className="min-h-56">
        {ready && provider ? (
          <AccountReady
            provider={provider}
            name={name}
            sameAccount={providers?.find(
              (other) =>
                other.instanceId !== provider.instanceId &&
                other.driver === provider.driver &&
                other.auth.status === "authenticated" &&
                sameEmail(other.auth.email, provider.auth.email),
            )}
          />
        ) : provider ? (
          <SetupAgentRow
            environmentId={environmentId}
            provider={provider}
            settings={serverConfig?.settings}
            phase={phase}
            open={phase !== "done"}
            waiting={false}
            primary
            canSetUp={canSetUp}
            terminalAvailable={false}
            platform={serverConfig?.environment.platform.os ?? "unknown"}
            setup={setup}
            onOpenTerminal={() => undefined}
            settingsLink={(label) => accountSettingsLink(environmentId, instanceId, label)}
          />
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Preparing the account…</T>
          </p>
        )}
      </WizardPanel>
      <WizardFooter>
        {ready ? (
          <Button onClick={closeAddAccount}>{gt`Done`}</Button>
        ) : (
          <Button variant="outline" onClick={closeAddAccount}>
            <T>Finish later</T>
          </Button>
        )}
      </WizardFooter>
    </>
  );
}

const accountSettingsLink = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  label: string,
) => (
  <Button
    size="xs"
    variant="outline"
    render={<Link to="/settings/providers" search={{ environmentId, instanceId }} />}
    onClick={closeAddAccount}
  >
    {label}
  </Button>
);

const sameEmail = (left: string | undefined, right: string | undefined) =>
  Boolean(left?.trim()) && left?.trim().toLowerCase() === right?.trim().toLowerCase();

function AccountReady({
  provider,
  name,
  sameAccount,
}: {
  readonly provider: ServerProvider;
  readonly name: string;
  readonly sameAccount: ServerProvider | undefined;
}) {
  const gt = useGT();
  const email = provider.auth.email?.trim();
  return (
    <div className="grid gap-4">
      <Empty size="compact" role="status">
        <EmptyMedia variant="icon">
          <ProviderInstanceIcon driverKind={provider.driver} displayName={name} />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Account added</T>
          </EmptyTitle>
          <EmptyDescription>
            {email ? (
              <T>
                Signed in as{" "}
                <RedactedSensitiveText
                  key={email}
                  value={email}
                  ariaLabel={gt`Toggle account email visibility`}
                  revealTooltip={gt`Click to reveal email`}
                  hideTooltip={gt`Click to hide email`}
                />
                . Pick <Var>{name}</Var> in the model picker to use it.
              </T>
            ) : (
              <T>
                Signed in. Pick <Var>{name}</Var> in the model picker to use it.
              </T>
            )}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
      {sameAccount ? (
        <Alert variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>
            <T>
              This is the same account as{" "}
              <Var>{resolveProviderInstanceDisplayName(sameAccount)}</Var>. To add a different one,
              sign out of it in your browser, then use Change account in Settings.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
