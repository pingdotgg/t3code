import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t2code/client-runtime/state/runtime";
import { spaceDriveErrorMessage, spacesFeature } from "@t2code/client-runtime/state/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceDriveAccount } from "@t2code/contracts/spaces";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState, type FormEvent } from "react";

import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment, useSpacesDriveAccess } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScopedSwitch } from "./ScopedSwitch";
import { SecretInput } from "./SecretInput";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const GOOGLE_DRIVE_GUIDE_URL =
  "https://github.com/ashutoshpw/t2code/blob/main/docs/user/spaces.md#google-drive";

export function GoogleDriveRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  const spacesOn =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((environment) => environment.serverConfig?.settings.spacesEnabled);
  const supported = connectedEnvironments.every((environment) =>
    spacesFeature(environment.serverConfig?.environment.capabilities.spaces, "googleDrive"),
  );
  // Saved settings, not pending ones: a server refuses Drive requests until the switch has landed.
  const scopedIds = new Set(connectedEnvironments.map((environment) => environment.environmentId));
  const active =
    scope.kind === "project" || scope.kind === "checkout"
      ? []
      : environments.filter(
          (environment) =>
            scopedIds.has(environment.environmentId) &&
            environment.serverConfig?.settings.spacesEnabled === true &&
            environment.serverConfig.settings.googleDriveEnabled,
        );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("google-drive")}
      settingKeys={["googleDriveEnabled"]}
      description={
        <>
          {!spacesOn
            ? gt`Turn on Spaces to use Google Drive.`
            : !supported
              ? gt`Update every selected environment to use Google Drive.`
              : gt`Experimental. Bring files you pick from Google Drive into Spaces. Google Docs stay in sync both ways, so T2 Code can edit the Docs you pick. Turning it off stops sync and keeps your pages.`}{" "}
          <a
            href={GOOGLE_DRIVE_GUIDE_URL}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            <T>Setup guide</T>
          </a>
        </>
      }
      control={
        <ScopedSwitch
          settingKeys={["googleDriveEnabled"]}
          checked={settings.googleDriveEnabled}
          disabled={!spacesOn || !supported}
          aria-label={gt`Google Drive`}
          onCheckedChange={(checked) => updateSettings({ googleDriveEnabled: Boolean(checked) })}
        />
      }
    >
      {active.length > 0 ? (
        <div className="mt-2 mb-2 flex flex-col gap-4 border-l-2 border-border/60 ps-3">
          {active.map((environment) => (
            <GoogleDriveEnvironment
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={connectedEnvironments.length > 1 ? environment.label : null}
            />
          ))}
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** Runs a Drive command, keeping its failure here so credentials are never logged. */
function useDriveAction() {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async <A, E>(command: () => Promise<AtomCommandResult<A, E>>) => {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setError(spaceDriveErrorMessage(squashAtomCommandFailure(result), m));
    }
    return false;
  };
  return { pending, error, run };
}

function GoogleDriveEnvironment({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const m = useMessages();
  const access = useSpacesDriveAccess(environmentId);
  const status = useEnvironmentQuery(
    access.supported && access.canRead
      ? spacesEnvironment.drive.status({ environmentId, input: { environmentId } })
      : null,
  );
  if (!access.supported) return null;
  return (
    <section className="flex flex-col gap-3 text-xs">
      {label === null ? null : <h4 className="font-medium text-foreground">{label}</h4>}
      {!access.canRead ? (
        <p className="text-muted-foreground">
          <T>Your connection can't see Google Drive here.</T>
        </p>
      ) : status.data === null ? (
        status.error === null ? (
          <p className="text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-destructive-foreground">
              {spaceDriveErrorMessage(status.failure, m)}
            </p>
            <Button size="xs" variant="outline" onClick={status.refresh}>
              <T>Try again</T>
            </Button>
          </div>
        )
      ) : (
        <>
          <GoogleAppSettings
            environmentId={environmentId}
            configured={status.data.appConfigured}
            canManage={access.canManage}
          />
          <GoogleAccounts
            environmentId={environmentId}
            accounts={status.data.accounts}
            canManage={access.canManage}
          />
          {access.canManage ? null : (
            <p className="text-muted-foreground">
              <T>Your connection can't change the Google app or accounts.</T>
            </p>
          )}
        </>
      )}
    </section>
  );
}

function GoogleAppSettings({
  environmentId,
  configured,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly configured: boolean;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const configureApp = useAtomCommand(spacesEnvironment.drive.configureApp, {
    reportFailure: false,
  });
  const clearApp = useAtomCommand(spacesEnvironment.drive.clearApp, { reportFailure: false });
  const { pending, error, run } = useDriveAction();

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const saved = await run(() =>
      configureApp({
        environmentId,
        input: {
          environmentId,
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
        },
      }),
    );
    if (!saved) return;
    setClientId("");
    setClientSecret("");
  };

  return (
    <div className="flex flex-col gap-2">
      <h5 className="font-medium text-foreground">
        <T>Google app</T>
      </h5>
      {configured ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted-foreground">
            <T>A client ID and secret are saved. They are never shown again.</T>
          </p>
          {canManage ? (
            <ConfirmButton
              label={gt`Remove Google app`}
              title={gt`Remove this Google app?`}
              description={gt`Sync stops until you add a Google app again, and your accounts may need to reconnect. Your pages and Docs are kept.`}
              confirmLabel={gt`Remove`}
              disabled={pending}
              onConfirm={() =>
                void run(() => clearApp({ environmentId, input: { environmentId } }))
              }
            />
          ) : null}
        </div>
      ) : canManage ? (
        <form className="flex max-w-md flex-col gap-2" onSubmit={(event) => void save(event)}>
          <p className="text-muted-foreground">
            <T>Enter the client ID and secret of your own Google “Desktop app” client.</T>
          </p>
          <Input
            aria-label={gt`Google client ID`}
            placeholder={gt`Client ID`}
            value={clientId}
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            onChange={(event) => setClientId(event.target.value)}
          />
          <SecretInput
            aria-label={gt`Google client secret`}
            placeholder={gt`Client secret`}
            value={clientSecret}
            dir="ltr"
            onChange={(event) => setClientSecret(event.target.value)}
          />
          <div>
            <Button
              type="submit"
              size="sm"
              disabled={pending || clientId.trim() === "" || clientSecret.trim() === ""}
            >
              <T>Save Google app</T>
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-muted-foreground">
          <T>No Google app has been added yet.</T>
        </p>
      )}
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground">
          {error}
        </p>
      )}
    </div>
  );
}

function GoogleAccounts({
  environmentId,
  accounts,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly accounts: ReadonlyArray<SpaceDriveAccount>;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const disconnect = useAtomCommand(spacesEnvironment.drive.disconnectAccount, {
    reportFailure: false,
  });
  const { pending, error, run } = useDriveAction();
  return (
    <div className="flex flex-col gap-2">
      <h5 className="font-medium text-foreground">
        <T>Connected accounts</T>
      </h5>
      {accounts.length === 0 ? (
        <p className="text-muted-foreground">
          <T>None yet. You sign in the first time you import from Google Drive.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {accounts.map((account) => (
            <li key={account.accountId} className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-foreground" dir="auto">
                    {account.label}
                  </span>
                  {account.needsReconnect ? (
                    <Badge variant="warning">
                      <T>Reconnect needed</T>
                    </Badge>
                  ) : null}
                </div>
                <p className="text-muted-foreground">
                  {account.needsReconnect
                    ? gt`The sign-in expired and sync is paused. Reconnect from a linked page or when importing from Google Drive.`
                    : gt`${plural(
                        { count: account.linkCount },
                        {
                          "=0": "No synced pages",
                          "=1": "1 synced page",
                          other: part`${{ count: account.linkCount }} synced pages`,
                        },
                      )}`}
                </p>
              </div>
              {canManage ? (
                <ConfirmButton
                  label={gt`Disconnect`}
                  title={gt`Disconnect ${{ account: account.label }}?`}
                  description={gt`T2 Code gives up its access to this account and stops syncing its pages. This also signs out every other environment that uses the same Google app and account. Your pages and Docs are kept.`}
                  confirmLabel={gt`Disconnect`}
                  disabled={pending}
                  onConfirm={() =>
                    void run(() =>
                      disconnect({
                        environmentId,
                        input: { environmentId, accountId: account.accountId },
                      }),
                    )
                  }
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground">
          {error}
        </p>
      )}
    </div>
  );
}

function ConfirmButton({
  label,
  title,
  description,
  confirmLabel,
  disabled,
  onConfirm,
}: {
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly disabled: boolean;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <AlertDialogClose render={<Button variant="destructive" />} onClick={onConfirm}>
            {confirmLabel}
          </AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
