import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { SECRET_REQUEST_PERSISTENCE_CHOICES } from "@t3tools/client-runtime/secret-request";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_SECRET_REQUEST_PERSISTENCE,
  effectiveSecretRequestPersistence,
  SecretRequestPersistence,
} from "@t3tools/contracts/settings";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SavedSecretRequestSummary } from "@t3tools/contracts/secretRequest";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const isSecretRequestPersistence = Schema.is(SecretRequestPersistence);
const NO_SAVED_SECRETS: ReadonlyArray<SavedSecretRequestSummary> = [];

export function SecretRequestPersistenceSection() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["secretRequestPersistence"]);
  const { environment, connectedEnvironments } = useSettingsScope();

  const envOverridden = connectedEnvironments.some(
    (target) => target.serverConfig?.secretRequestPersistenceOverride !== undefined,
  );
  const singleEnvironment = connectedEnvironments.length === 1 ? environment : null;
  const singleOverride = singleEnvironment?.serverConfig?.secretRequestPersistenceOverride;
  const currentValue = effectiveSecretRequestPersistence({
    settings,
    override: singleOverride,
  });
  const selectedChoice =
    SECRET_REQUEST_PERSISTENCE_CHOICES.find((choice) => choice.value === currentValue) ??
    SECRET_REQUEST_PERSISTENCE_CHOICES[0]!;
  const canListSaved =
    singleEnvironment !== null &&
    singleEnvironment.connection.phase === "connected" &&
    singleEnvironment.serverConfig?.secretRequestCachedReuse === true;

  return (
    <SettingsSection id="secret-request-persistence-section" title={gt`Secure entry`}>
      <SettingsRow
        serverScoped
        {...setting("secret-request-persistence")}
        settingKeys={["secretRequestPersistence"]}
        description={
          envOverridden
            ? gt`Set by T3CODE_SECRET_REQUEST_PERSISTENCE on this server.`
            : messages(selectedChoice.description)
        }
        resetAction={
          !envOverridden &&
          (mixed || settings.secretRequestPersistence !== DEFAULT_SECRET_REQUEST_PERSISTENCE) ? (
            <SettingResetButton
              ariaLabel={gt`Reset secure entry secret retention to default`}
              onClick={() =>
                updateSettings({
                  secretRequestPersistence: DEFAULT_SECRET_REQUEST_PERSISTENCE,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={mixed && !envOverridden ? "" : currentValue}
            disabled={envOverridden}
            onValueChange={(value) => {
              if (isSecretRequestPersistence(value)) {
                updateSettings({ secretRequestPersistence: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-64"
              aria-label={gt`Secure entry secrets`}
            >
              <SelectValue>
                {mixed && !envOverridden ? gt`Mixed` : messages(selectedChoice.title)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {SECRET_REQUEST_PERSISTENCE_CHOICES.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {messages(choice.title)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {canListSaved && singleEnvironment !== null ? (
        <SavedSecretRequestsList
          environmentId={singleEnvironment.environmentId}
          reuseEnabled={currentValue === "reuse"}
        />
      ) : null}
    </SettingsSection>
  );
}

function SavedSecretRequestsList(props: {
  readonly environmentId: EnvironmentId;
  readonly reuseEnabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const projects = useProjects();
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const queryAtom = serverEnvironment.savedSecretRequests({
    environmentId: props.environmentId,
    input: {},
  });
  const savedResult = useAtomValue(queryAtom);
  const refreshSaved = useAtomRefresh(queryAtom);
  const deleteSaved = useAtomCommand(serverEnvironment.deleteSavedSecretRequest, {
    label: "delete saved secret request",
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const savedSecrets = selectEnvironmentQueryData(savedResult)?.secrets ?? NO_SAVED_SECRETS;
  if (!props.reuseEnabled && savedSecrets.length === 0) return null;

  const projectTitleById = new Map(
    projects
      .filter((project) => project.environmentId === props.environmentId)
      .map((project) => [project.id, project.title]),
  );

  const removeOne = async (id: string) => {
    if (busyKey !== null) return;
    setBusyKey(id);
    const result = await deleteSaved({
      environmentId: props.environmentId,
      input: { id },
    });
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  const clearAll = async () => {
    if (busyKey !== null) return;
    setBusyKey("__all__");
    const result = await deleteSaved({
      environmentId: props.environmentId,
      input: { all: true },
    });
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border/60 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          <T>Saved secrets</T>
        </p>
        {savedSecrets.length > 1 && canWriteSettings ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busyKey !== null}
            onClick={() => void clearAll()}
          >
            <T>Clear all</T>
          </Button>
        ) : null}
      </div>
      {savedSecrets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No saved secrets yet.</T>
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border/50">
          {savedSecrets.map((entry) => {
            const projectTitle = projectTitleById.get(entry.projectId);
            const savedLabel = formatRelativeTimeLabel(
              new Date(entry.savedAt).toISOString(),
              messages,
            );
            const detailParts = [
              ...(entry.fieldNames && entry.fieldNames.length > 0
                ? [entry.fieldNames.join(", ")]
                : []),
              ...(projectTitle ? [projectTitle] : []),
              ...(savedLabel ? [savedLabel] : []),
            ];
            return (
              <div key={entry.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{entry.label}</p>
                  {detailParts.length > 0 ? (
                    <p className="truncate text-xs text-muted-foreground">
                      {detailParts.join(" · ")}
                    </p>
                  ) : null}
                </div>
                {canWriteSettings ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busyKey !== null}
                    aria-label={gt`Remove ${{ label: entry.label }}`}
                    onClick={() => void removeOne(entry.id)}
                  >
                    <T>Remove</T>
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
