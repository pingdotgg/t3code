import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { SecretProviderConfig } from "@t3tools/contracts/settings";
import { KeyRoundIcon, PencilIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentSessionState } from "../../state/session";
import { OnePasswordIcon, type Icon } from "../Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import { SecretProviderDialog } from "./SecretProviderDialog";
import { classifySecretProvider } from "./SecretProviderDialog.logic";
import { secretProviderUses } from "./SecretsSettings.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "@t3tools/client-runtime/provider-instance-settings";
import { EachMachine } from "./EachMachine";
import { SettingsListIntro } from "./SettingsListIntro";
import { useSettingsScope } from "./SettingsScopeContext";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsLoadingNotice, SettingsPageContainer, SettingsSection } from "./settingsLayout";

const SECRET_PROVIDER_KINDS: Readonly<
  Record<string, { readonly name: string; readonly icon: Icon }>
> = {
  one_password: { name: "1Password", icon: OnePasswordIcon },
};

export function SecretsSettingsPanel() {
  const gt = useGT();
  return (
    <EachMachine
      intro={
        <SettingsListIntro
          icon={<KeyRoundIcon />}
          title={gt`Keep keys in your password manager`}
          description={gt`Connect one here, then use it as the source of a provider's keys.`}
        />
      }
    >
      <MachineSecrets />
    </EachMachine>
  );
}

function MachineSecrets() {
  const { scope, environment, configPending } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  if (
    connected &&
    (environment.serverConfig === null || environment.serverConfig.secretProviderSettings === true)
  ) {
    return (
      <EnvironmentSecretProviders
        key={environment.environmentId}
        environment={environment}
        projectScoped={scope.kind === "project" || scope.kind === "checkout"}
      />
    );
  }
  return (
    <SecretProvidersPage>
      {connected ? (
        <SettingsEmpty>
          <T>
            Update T3 Code on <Var>{environment.label}</Var> to manage its secret providers.
          </T>
        </SettingsEmpty>
      ) : configPending ? (
        <div className="py-3.5">
          <SettingsLoadingNotice />
        </div>
      ) : (
        <SettingsEmpty>
          <T>Connect an environment to manage its secret providers.</T>
        </SettingsEmpty>
      )}
    </SecretProvidersPage>
  );
}

function SecretProvidersPage({
  action,
  banner,
  children,
}: {
  readonly action?: ReactNode;
  readonly banner?: ReactNode;
  readonly children: ReactNode;
}) {
  const setting = useSearchableSetting();
  return (
    <SettingsPageContainer action={action} banner={banner}>
      <SettingsSection {...setting("secret-providers")} hideTitle>
        {children}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function EnvironmentSecretProviders({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  // The server requires the same grant for secret providers as for provider settings.
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  const providers = useEnvironmentSettings(environmentId, (settings) => settings.secretProviders);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [dialog, setDialog] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly id: SecretProviderId }
  >(null);
  const [removing, setRemoving] = useState<{
    readonly id: SecretProviderId;
    readonly label: string;
  } | null>(null);
  const entries = Object.entries(providers) as Array<[SecretProviderId, SecretProviderConfig]>;
  const editingConfig = dialog?.mode === "edit" ? providers[dialog.id] : undefined;
  const editing =
    dialog?.mode === "edit" && editingConfig !== undefined
      ? { id: dialog.id, config: editingConfig }
      : undefined;
  return (
    <SecretProvidersPage
      action={
        readOnly ? undefined : (
          <Button size="sm" variant="outline" onClick={() => setDialog({ mode: "add" })}>
            <PlusIcon aria-hidden />
            <T>Add provider</T>
          </Button>
        )
      }
      banner={
        projectScoped ? (
          <SettingsNote>
            <T>Environment-wide setting. Select All projects to change it.</T>
          </SettingsNote>
        ) : access.kind === "read-only" ? (
          <SettingsNote>
            <T>
              Your session on <Var>{environment.label}</Var> can view secret providers, not change
              them.
            </T>
          </SettingsNote>
        ) : undefined
      }
    >
      {entries.length === 0 ? (
        <SettingsEmpty>
          <T>
            No secret providers yet. Add a 1Password account, then pick it as the source of a
            provider variable.
          </T>
        </SettingsEmpty>
      ) : (
        entries.map(([id, config]) => {
          const classified = classifySecretProvider(config);
          const kind =
            classified.kind === "unsupported" ? undefined : SECRET_PROVIDER_KINDS[classified.kind];
          return (
            <SettingsItem
              key={id}
              icon={kind ? <kind.icon aria-hidden /> : <KeyRoundIcon aria-hidden />}
              name={config.label}
              detail={
                classified.kind === "one_password" && kind ? (
                  <span className="flex min-w-0 items-center gap-1">
                    <span className="shrink-0">{kind.name},</span>
                    <RedactedSensitiveText
                      value={classified.account}
                      ariaLabel={gt`Toggle account visibility`}
                      revealTooltip={gt`Click to reveal account`}
                      hideTooltip={gt`Click to hide account`}
                      className="max-w-full truncate"
                    />
                  </span>
                ) : (
                  gt`Unsupported provider (${{ kind: config.kind }})`
                )
              }
              menu={
                readOnly ? undefined : (
                  <>
                    {kind ? (
                      <>
                        <MenuItem onClick={() => setDialog({ mode: "edit", id })}>
                          <PencilIcon />
                          <T>Edit…</T>
                        </MenuItem>
                        <MenuSeparator />
                      </>
                    ) : null}
                    <MenuItem
                      variant="destructive"
                      onClick={() => setRemoving({ id, label: config.label })}
                    >
                      <T>Remove…</T>
                    </MenuItem>
                  </>
                )
              }
            />
          );
        })
      )}
      {dialog !== null && !readOnly && (dialog.mode === "add" || editing !== undefined) ? (
        <SecretProviderDialog
          onClose={() => setDialog(null)}
          environmentId={environmentId}
          environmentLabel={environment.label}
          existingIds={new Set(Object.keys(providers))}
          {...(editing === undefined ? {} : { existing: editing })}
        />
      ) : null}
      <AlertDialog
        open={removing !== null && !readOnly}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
      >
        {removing === null ? null : (
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>
                  Remove <Var>{removing.label}</Var>?
                </T>
              </AlertDialogTitle>
              <SecretProviderUses
                environmentId={environmentId}
                id={removing.id}
                label={removing.label}
              />
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="ghost" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  setRemoving(null);
                  updateSettings({ secretProviders: { [removing.id]: null } });
                }}
              >
                <T>Remove provider</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        )}
      </AlertDialog>
    </SecretProvidersPage>
  );
}

function SecretProviderUses({
  environmentId,
  id,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: SecretProviderId;
  readonly label: string;
}) {
  const messages = useMessages();
  const uses = secretProviderUses(useEnvironmentSettings(environmentId), id, messages);
  if (uses.length === 0) {
    return (
      <AlertDialogDescription>
        <T>
          Nothing reads from <Var>{label}</Var>. The secrets themselves are untouched.
        </T>
      </AlertDialogDescription>
    );
  }
  return (
    <>
      <AlertDialogDescription>
        <T>
          These read from <Var>{label}</Var> and will be unset. The secrets themselves are
          untouched.
        </T>
      </AlertDialogDescription>
      <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto ps-5 text-sm wrap-anywhere">
        {uses.map((use) => (
          <li key={use.id}>{use.label}</li>
        ))}
      </ul>
    </>
  );
}
