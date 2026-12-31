import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { newChatGptAccount, newChatGptAccountId } from "@t3tools/client-runtime/new-provider";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, type ReactNode } from "react";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";

import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SettingsRow } from "./settingsLayout";

export function AddCodexAccountDialog({
  environmentId,
  onClose,
  renderSetup,
  onAccountCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  // Told when the account is created; the dialog then runs its own sign-in.
  readonly onAccountCreated?:
    | ((instanceId: ProviderInstanceId, displayName: string) => void)
    | undefined;
  readonly renderSetup: (instanceId: ProviderInstanceId, provider: ServerProvider) => ReactNode;
}) {
  const gt = useGT();
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const m = useMessages();
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [name, setName] = useState(
    () => gt({ context: "default name for a ChatGPT account" })`Personal`,
  );
  const account = newChatGptAccount(name);
  const displayName = account.displayName!;
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Closing doesn't stop a save on its way, so its failure then goes to a toast.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    onClose();
  };
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    providers.find((candidate) => candidate.instanceId === instanceId),
  );
  // Closes itself once the new account connects; the owner unmounts it after
  // the close animation.
  const connected = usesChatGptSharing(provider);

  const createAccount = async () => {
    if (pending || !name.trim() || !readEnvironmentScope(environmentId, AuthProvidersManageScope))
      return;
    setPending(true);
    setError(null);
    const id = newChatGptAccountId(randomUUID());
    const result = await persistProviderInstance({
      operation: "create",
      instanceId: id,
      instance: account,
    });
    if (result._tag === "Success") {
      onAccountCreated?.(id, displayName);
      setInstanceId(id);
    } else {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`The settings update failed.`;
      if (closed.current) {
        toastManager.add({
          type: "error",
          title: gt`Could not add ${{ provider: displayName }}`,
          description: message,
        });
      } else {
        setError(message);
      }
    }
    setPending(false);
  };

  return (
    <Dialog
      open={!connected}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && connected) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={instanceId ? displayName : gt`Add ChatGPT account`}
          description={gt`base-layer installs its own copy of Codex, then signs in with your browser.`}
        />
        <WizardPanel>
          {instanceId ? (
            provider?.setup ? (
              renderSetup(instanceId, provider)
            ) : (
              <SettingsRow title={gt`ChatGPT account`} description={gt`Preparing sign-in.`} />
            )
          ) : (
            <form
              id="add-codex-account"
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void createAccount();
              }}
            >
              <SettingsRow
                title={gt`Account name`}
                description={gt`Shown in the provider list and model picker.`}
                control={
                  <Input
                    aria-label={gt`Account name`}
                    size="sm"
                    autoFocus
                    value={name}
                    disabled={pending}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={gt`e.g. Personal or Work`}
                  />
                }
              />
              {canManageProviders ? null : (
                <Alert variant="info" role="note">
                  <AlertDescription>
                    {gt`This session can view providers but can't change their settings.`}
                  </AlertDescription>
                </Alert>
              )}
              {error ? (
                <Alert variant="error">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
            </form>
          )}
        </WizardPanel>
        <WizardFooter>
          {instanceId ? (
            <Button size="sm" variant="ghost" onClick={close}>
              <T>Finish later</T>
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                type="submit"
                form="add-codex-account"
                disabled={pending || !name.trim() || !canManageProviders}
              >
                {pending ? (
                  <>
                    <Spinner aria-hidden />
                    <T>Adding…</T>
                  </>
                ) : (
                  <T>Add provider</T>
                )}
              </Button>
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
