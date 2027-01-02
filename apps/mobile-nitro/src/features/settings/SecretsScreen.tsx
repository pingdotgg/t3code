import { useAtomValue } from "@effect/atom-react";
import { environmentFormProblem } from "@t3tools/client-runtime/environment-form";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  hasSecretProviderInput,
  removeSecretProvider,
  saveSecretProvider,
  type SecretProviderDraft,
  secretProviderEnvironmentNote,
  secretProviderEnvironments,
  type SecretProviderForm,
  secretProviderForm,
  secretProviderLock,
  secretProviderNote,
  secretProviderRemoval,
  secretProviderRemovalText,
  secretProviderRows,
  secretProviderView,
  toggleSecretProviderEnvironment,
  withPendingSecretProviders,
} from "@t3tools/client-runtime/secret-providers";
import { pendingScopedWritesAtom } from "@t3tools/client-runtime/state/scoped-settings-writer";
import * as Result from "effect/Result";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import onePassword from "../../assets/one-password.svg";
import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentMatrix } from "./EnvironmentMatrix.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { FormEnvironments } from "./FormEnvironments.tsx";
import { useProvidersEnvironments } from "./providers.ts";
import { saveEnvironmentSettings } from "./settingsWrites.ts";
import { sheetForm, useCloseWithForm } from "./sheetForm.ts";

const providerForm = sheetForm<SecretProviderForm>("nitro:secret-provider-form");

/** Settings → Secrets: every 1Password account that settings can read from, once. */
export function SecretsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { scopeConfigPending } = useSettingsScopeFilter();
  const { environments, projectSelected } = useProvidersEnvironments();
  const known = secretProviderEnvironments(environments);
  const online = withPendingSecretProviders(known, useAtomValue(pendingScopedWritesAtom)).filter(
    (environment) => environment.online,
  );
  const rows = secretProviderRows(online);
  const open = (row: (typeof rows)[number] | null) => {
    providerForm.start(secretProviderForm(known, row));
    navigation.navigate("SecretProvider");
  };
  const canAdd =
    !projectSelected && online.some((environment) => secretProviderLock(environment) === null);
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(msg("Secrets"))} />
      <SettingsPage lazy>
        {online.length === 0 ? (
          <Note>
            {scopeConfigPending ? m(msg("Loading…")) : m(msg("Select a connected environment."))}
          </Note>
        ) : (
          <EnvironmentMatrix
            rows={rows}
            environments={online}
            renderIcon={() => (
              <Image
                image={onePassword}
                resizeMode="contain"
                layout={{ width: 22, height: 22 }}
                style={{ tintColor: theme.foreground }}
              />
            )}
            note={(row) => {
              const text = secretProviderNote(row);
              return text === null ? null : { tone: "warning", text };
            }}
            onOpen={open}
            footer={
              projectSelected
                ? m(msg("Environment-wide setting. Select All projects to change it."))
                : m(msg("Tokens and provider variables can read their values from these accounts."))
            }
          >
            {rows.length > 0 ? null : (
              <Text
                fontSize={17}
                color={theme.muted}
                numberOfLines={0}
                layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
              >
                {m(msg("No secret providers configured."))}
              </Text>
            )}
            {canAdd ? (
              <ActionRow
                icon="plus"
                title={m(msg({ context: "verb, adds a provider" })`Add provider`)}
                onPress={() => open(null)}
              />
            ) : null}
          </EnvironmentMatrix>
        )}
      </SettingsPage>
    </View>
  );
}

/** Adds a 1Password account, or edits or removes the one the form was opened with. */
export function SecretProviderScreen() {
  const current = useAtomValue(providerForm.atom);
  useCloseWithForm(current !== null);
  return current === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <ProviderForm key={current.id} {...current} />
  );
}

function ProviderForm({ id, form }: { readonly id: number; readonly form: SecretProviderForm }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environments: selected, projectSelected } = useProvidersEnvironments();
  const environments = secretProviderEnvironments(selected);
  const { row, draft } = form;
  const { targets, result } = secretProviderView(form, environments, m);
  const [removing, setRemoving] = useState(false);
  const editable = !projectSelected && row?.unsupported == null;
  const saving = form.choice.saving.size > 0;
  const busy = saving || removing;
  const several = targets.listed.length > 1;
  const locked = !editable || (targets.fixed && !saving);
  const issues = form.attempted && Result.isFailure(result) ? result.failure : {};
  const problem =
    [issues.name, issues.account].filter(Boolean).join("\n") ||
    (several ? undefined : environmentFormProblem(targets, form.attempted && !saving, m));
  const change = (patch: Partial<SecretProviderDraft>) =>
    providerForm.update(id, (now) => ({ ...now, draft: { ...now.draft, ...patch } }));
  const present = () => navigation.navigate("SecretProvider");

  const closed = useRef(false);
  const leave = useEffectEvent((event: { readonly closed: boolean; preventDefault(): void }) => {
    if (providerForm.read(id) === null) return;
    const asks = editable && hasSecretProviderInput(form) && !targets.complete;
    // Discarding can't stop a save that has started. One that fails brings the form back.
    if ((busy || asks) && !event.closed) event.preventDefault();
    if (busy) closed.current = event.closed;
    else void providerForm.leave(id, asks, event.closed ? present : () => {});
  });
  useEffect(
    () =>
      navigation.addListener("beforeRemove", (event) =>
        // A swipe or the system's Back is reported only once the sheet is gone.
        leave({
          closed: event.data.action.type === "POP",
          preventDefault: () => event.preventDefault(),
        }),
      ),
    [navigation],
  );
  // The sheet closes once its form is gone, also one that was opened again.
  const finish = () => providerForm.drop(id);

  const save = async () => {
    dismissKeyboard();
    if (busy) return;
    const { done, outcome } = await saveSecretProvider({
      form,
      environments,
      update: (apply) => providerForm.update(id, apply),
      save: saveEnvironmentSettings,
    });
    if (done) finish();
    else if (providerForm.read(id) === null) {
      // Another form took its place meanwhile, so nothing else says what was missed.
      const failure = outcome && environmentWriteFailure(outcome, m);
      if (failure) void showAlert(failure.title, failure.message);
    } else if (closed.current) present();
  };

  const removal = row === null ? null : secretProviderRemoval(row, environments);
  const remove = async (from: ReadonlyArray<ProvidersEnvironment>) => {
    if (row === null || busy) return;
    const confirmed = await confirmAlert({
      title:
        from.length === 1
          ? m(msg`Remove ${{ provider: row.name }} from ${{ environment: from[0]!.label }}?`)
          : m(msg`Remove ${{ provider: row.name }} from ${{ count: from.length }} environments?`),
      message: secretProviderRemovalText(row, from, m),
      confirmTitle: m(msg("Remove provider")),
      destructive: true,
    });
    if (!confirmed) return;
    setRemoving(true);
    const failure = environmentWriteFailure(
      await removeSecretProvider(row, from, saveEnvironmentSettings),
      m,
    );
    setRemoving(false);
    if (failure === null) {
      finish();
      return;
    }
    await showAlert(failure.title, failure.message);
    if (closed.current && providerForm.read(id) !== null) present();
  };
  return (
    // No edit gets in while it saves that the closing form would lose, and nothing dims.
    <View layout={{ flex: 1 }} isUserInteractionEnabled={!busy}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: row === null ? m(msg("Add 1Password")) : row.name }}
        {...(editable
          ? {
              confirm: {
                label:
                  row === null
                    ? m(msg({ context: "verb, adds a provider" })`Add provider`)
                    : m(msg("Save")),
                disabled: !busy && targets.chosen.length === 0 && targets.waiting.length > 0,
                busyLabel: saving ? m(msg("Saving…")) : undefined,
                onPress: () => void save(),
              },
            }
          : {})}
      />
      <SettingsPage lazy>
        {row?.unsupported != null ? null : (
          <GroupedSection
            key="details"
            separated
            // In the explanation's place, so the rows below stay where they are.
            problem={problem}
            {...(problem
              ? {}
              : {
                  footer: row?.accountsDiffer
                    ? m(msg("Their accounts differ. Saving uses this one on all you choose."))
                    : m(
                        msg`The account's shorthand, sign-in address or ID, as ${{ command: "op account list" }} shows it.`,
                      ),
                })}
          >
            <FieldRow
              label={m(msg("Name"))}
              defaultValue={draft.name}
              placeholder={m(msg("Personal"))}
              verbatim
              disabled={locked}
              onChange={(name) => change({ name })}
            />
            <FieldRow
              label={m(msg("Account"))}
              defaultValue={draft.account}
              placeholder="my.1password.com"
              verbatim
              disabled={locked}
              onChange={(account) => change({ account })}
            />
          </GroupedSection>
        )}
        {several && editable ? (
          <FormEnvironments
            key="environments"
            targets={targets}
            attempted={form.attempted && !saving}
            saving={false}
            note={(entry) => secretProviderEnvironmentNote(form, entry)}
            onToggle={(environmentId) =>
              providerForm.update(id, (now) => toggleSecretProviderEnvironment(now, environmentId))
            }
          />
        ) : null}
        {projectSelected || removal === null || removal.from.length === 0 ? null : (
          <GroupedSection
            key="remove"
            {...(row?.unsupported == null
              ? {}
              : { footer: m(msg`Unsupported provider (${{ kind: row.unsupported }})`) })}
          >
            <View>
              <ActionRow
                icon="trash"
                destructive
                title={m(msg("Remove provider"))}
                line={removal.note === null ? undefined : m(removal.note)}
                busy={removing}
                busyTitle={m(msg("Removing…"))}
                spinner
                onPress={() => void remove(removal.from)}
              />
              {removal.from.length === 1 ? null : (
                <MenuOverlay
                  accessibilityTitle={m(msg("Remove provider"))}
                  items={[
                    { id: "all", title: m(msg("All environments")), group: "", on: false },
                    ...removal.from.map(({ environmentId, label }) => ({
                      id: environmentId as string,
                      title: label,
                      group: "",
                      on: false,
                    })),
                  ]}
                  onSelect={(picked) =>
                    void remove(
                      picked === "all"
                        ? removal.from
                        : removal.from.filter(({ environmentId }) => environmentId === picked),
                    )
                  }
                />
              )}
            </View>
          </GroupedSection>
        )}
      </SettingsPage>
    </View>
  );
}
