import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import {
  environmentFormChoice,
  environmentFormFixedNote,
  environmentFormProblem,
  resumeForm,
  settleFormSave,
  startFormSave,
  toggleFormEnvironment,
} from "@t3tools/client-runtime/environment-form";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  draftFromSecretProvider,
  sameSecretProviderDraft,
  type SecretProviderDraft,
  secretProviderEnvironments,
  secretProviderForm,
  type SecretProviderFormChoice,
  secretProviderLock,
  secretProviderNote,
  secretProviderRemovalText,
  secretProviderRows,
  writeSecretProvider,
} from "@t3tools/client-runtime/secret-providers";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Result from "effect/Result";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import onePassword from "../../assets/one-password.svg";
import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentMatrix } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { useProvidersEnvironments } from "./providers.ts";
import { useGuardedDraft } from "./useGuardedDraft.ts";
import { saveEnvironmentSettings } from "./settingsWriter.ts";

const save = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  saveEnvironmentSettings(environmentId, patch);

/** Settings → Secrets: every 1Password account that settings can read from, once. */
export function SecretsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending } = useSettingsScopeFilter();
  const { environments, projectSelected } = useProvidersEnvironments();
  const online = secretProviderEnvironments(environments).filter(
    (environment) => environment.online,
  );
  const rows = secretProviderRows(online);
  const canAdd =
    !projectSelected && online.some((environment) => secretProviderLock(environment) === null);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Secrets")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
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
            onOpen={(row) => navigation.push("SecretProvider", { id: row.id })}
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
                onPress={() => navigation.push("SecretProvider", { id: null })}
              />
            ) : null}
          </EnvironmentMatrix>
        )}
      </SettingsPage>
    </View>
  );
}

const samePicks = (left: SecretProviderFormChoice, right: SecretProviderFormChoice) =>
  left.picked.size === right.picked.size &&
  [...left.picked].every((entry) => right.picked.has(entry));

/** Adds a 1Password account, or edits or removes the one with this id. */
export function SecretProviderScreen() {
  const { id } = useRoute().params as SettingsRoutes["SecretProvider"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environments: selected, projectSelected } = useProvidersEnvironments();
  const environments = secretProviderEnvironments(selected);
  // As it was opened: a save or a removal changes the settings under the form.
  const [row] = useState(
    () => secretProviderRows(environments).find((entry) => entry.id === id) ?? null,
  );
  const [opened] = useState<SecretProviderDraft>(() =>
    row === null ? { name: "", account: "" } : draftFromSecretProvider(row.config),
  );
  const editable = !projectSelected && row?.unsupported == null;
  const [openedChoice] = useState<SecretProviderFormChoice>(() =>
    environmentFormChoice(
      row === null
        ? environments.flatMap((environment) =>
            secretProviderLock(environment) === null ? [environment.environmentId] : [],
          )
        : [...row.added],
    ),
  );
  // Held together, so Keep editing brings back the environments and what was saved so far.
  const {
    draft: form,
    setDraft: setForm,
    leave,
  } = useGuardedDraft<{
    readonly draft: SecretProviderDraft;
    readonly choice: SecretProviderFormChoice;
    readonly sentId: SecretProviderId | null;
  }>({
    key: `secret-provider:${id ?? ""}`,
    initial: { draft: opened, choice: openedChoice, sentId: null },
    changed: (next) =>
      editable &&
      (!sameSecretProviderDraft(next.draft, opened) || !samePicks(next.choice, openedChoice)),
    reopen: () => navigation.push("SecretProvider", { id }),
  });
  const [resumed, setResumed] = useState(false);
  if (!resumed) {
    setResumed(true);
    setForm((now) => ({ ...now, choice: resumeForm(now.choice, now.draft, environments) }));
  }
  const { draft, choice, sentId } = form;
  const setDraft = (change: (current: SecretProviderDraft) => SecretProviderDraft) =>
    setForm((now) => ({ ...now, draft: change(now.draft) }));
  const setChoice = (next: SecretProviderFormChoice) =>
    setForm((now) => ({ ...now, choice: next }));
  const [attempted, setAttempted] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeProblem, setRemoveProblem] = useState<string | undefined>();
  const { targets, result } = secretProviderForm(id, environments, draft, choice, sentId, m);
  const { listed, chosen, waiting, fixed } = targets;
  const saving = choice.saving.size > 0;
  const several = listed.length > 1;
  const busy = saving || removing;
  const issues = attempted && Result.isFailure(result) ? result.failure : {};
  const environmentProblem = environmentFormProblem(targets, attempted && !saving, m);
  const fixedNote = environmentFormFixedNote(targets);

  const submit = async () => {
    setAttempted(true);
    dismissKeyboard();
    if (busy) return;
    if (targets.complete) {
      leave();
      return;
    }
    if (chosen.length === 0 || Result.isFailure(result)) return;
    setForm((now) => ({
      ...now,
      sentId: result.success.id,
      choice: startFormSave(choice, chosen),
    }));
    const outcome = await writeSecretProvider(
      chosen,
      result.success.id,
      result.success.config,
      save,
    );
    setChoice(settleFormSave(choice, draft, targets.reached, outcome, sameSecretProviderDraft));
    if (outcome.failed.length === 0 && waiting.length === 0) leave();
  };

  const symbolOf = useEnvironmentSymbol();
  const removable =
    row === null
      ? []
      : environments.filter(
          (environment) =>
            environment.online &&
            secretProviderLock(environment) === null &&
            environment.config?.settings.secretProviders[row.id] !== undefined,
        );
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
    setRemoveProblem(undefined);
    const failure = environmentWriteFailure(await writeSecretProvider(from, row.id, null, save), m);
    setRemoving(false);
    if (failure === null) leave();
    else setRemoveProblem(failure.message);
  };
  return (
    <View layout={{ flex: 1 }}>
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
                disabled: removing || (chosen.length === 0 && waiting.length > 0),
                busyLabel: saving ? m(msg("Saving…")) : undefined,
                onPress: () => void submit(),
              },
            }
          : {})}
      />
      <SettingsPage lazy>
        {row?.unsupported != null ? null : (
          <GroupedSection
            key="details"
            separated
            problem={
              [issues.name, issues.account].filter(Boolean).join("\n") ||
              (several ? undefined : environmentProblem)
            }
            footer={m(
              msg`The account's shorthand, sign-in address or ID, as ${{ command: "op account list" }} shows it.`,
            )}
          >
            <FieldRow
              label={m(msg("Name"))}
              defaultValue={draft.name}
              placeholder={m(msg("Personal"))}
              verbatim
              disabled={!editable || busy || fixed}
              onChange={(name) => setDraft((current) => ({ ...current, name }))}
            />
            <FieldRow
              label={m(msg("Account"))}
              defaultValue={draft.account}
              placeholder="my.1password.com"
              verbatim
              disabled={!editable || busy || fixed}
              onChange={(account) => setDraft((current) => ({ ...current, account }))}
            />
          </GroupedSection>
        )}
        {several && editable ? (
          <GroupedSection
            key="environments"
            title={m(msg("Environments"))}
            separated
            problem={environmentProblem}
            {...(fixedNote !== null
              ? { footer: m(fixedNote) }
              : row?.accountsDiffer
                ? {
                    footer: m(
                      msg("Their accounts differ. Saving uses this one on all you choose."),
                    ),
                  }
                : {})}
          >
            {listed.map(({ environment: { environmentId, label }, picked, saved, blocked }) => (
              <ChoiceRow
                key={environmentId}
                multiple
                title={label}
                icon={symbolOf(environmentId)}
                {...(saved
                  ? {
                      description: m(msg({ context: "an environment a form was saved on" })`Saved`),
                    }
                  : blocked === null
                    ? {}
                    : { description: m(blocked), dimmed: true })}
                selected={saved || picked}
                disabled={busy || saved}
                onPress={() => setChoice(toggleFormEnvironment(choice, environmentId))}
              />
            ))}
          </GroupedSection>
        ) : null}
        {projectSelected || removable.length === 0 ? null : (
          <GroupedSection
            key="remove"
            problem={removeProblem}
            {...(row?.unsupported == null
              ? {}
              : { footer: m(msg`Unsupported provider (${{ kind: row.unsupported }})`) })}
          >
            <View>
              <ActionRow
                icon="trash"
                destructive
                title={m(msg("Remove provider"))}
                busy={removing}
                busyTitle={m(msg("Removing…"))}
                disabled={saving}
                onPress={() => void remove(removable)}
              />
              {removable.length === 1 || busy ? null : (
                <MenuOverlay
                  accessibilityTitle={m(msg("Remove provider"))}
                  items={[
                    { id: "all", title: m(msg("All environments")), group: "", on: false },
                    ...removable.map(({ environmentId, label }) => ({
                      id: environmentId as string,
                      title: label,
                      systemImage: symbolOf(environmentId),
                      group: "",
                      on: false,
                    })),
                  ]}
                  onSelect={(picked) =>
                    void remove(
                      picked === "all"
                        ? removable
                        : removable.filter(({ environmentId }) => environmentId === picked),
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
