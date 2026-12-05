import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, SecretProviderConfig, SecretProviderId } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import { useKeysCommand, useKeysServer } from "./keys-hooks";
import { KeysField, KeysMessage, Separated } from "./keys-parts";
import {
  BITWARDEN_LABEL,
  ONE_PASSWORD_LABEL,
  bitwardenDraft,
  bitwardenServerChanged,
  bitwardenTokenStored,
  onePasswordDraft,
  planBitwarden,
  planOnePassword,
  secretProviderForm,
  secretProvidersOnServer,
  secretProviderUses,
  type BitwardenDraft,
  type BitwardenRegion,
  type OnePasswordDraft,
  type SecretProviderTarget,
} from "./secret-providers";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

/** Adds a 1Password or Bitwarden provider (`form`), or edits or removes the one with `id`. */
export function SettingsSecretProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly id?: SecretProviderId;
  readonly form?: "one_password" | "bitwarden";
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, id, form } = route.params;
  const { environment, canManage } = useKeysServer(environmentId);
  const providers = environment?.serverConfig.settings.secretProviders;
  const existing =
    id !== undefined && providers !== undefined && Object.hasOwn(providers, id)
      ? providers[id]
      : undefined;
  const shown = existing ? secretProviderForm(existing) : (form ?? "one_password");
  const target: SecretProviderTarget =
    id !== undefined && existing !== undefined
      ? { mode: "edit", id, config: existing }
      : { mode: "add" };
  return (
    <SettingsScreen
      title={existing?.label ?? (shown === "bitwarden" ? gt`Add Bitwarden` : gt`Add 1Password`)}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <KeysMessage>
            <T>Connect this server to manage its secret providers.</T>
          </KeysMessage>
        ) : !canManage ? (
          <KeysMessage>
            <T>This session can't change this server's secret providers.</T>
          </KeysMessage>
        ) : secretProvidersOnServer(environment.serverConfig) !== "on" ? (
          <KeysMessage>
            <T>This server does not offer secret providers.</T>
          </KeysMessage>
        ) : id !== undefined && existing === undefined ? (
          <KeysMessage>
            <T>This secret provider is no longer on this server.</T>
          </KeysMessage>
        ) : shown === "bitwarden" ? (
          <BitwardenForm environment={environment} target={target} />
        ) : shown === "one_password" ? (
          <OnePasswordForm environment={environment} target={target} />
        ) : target.mode === "edit" ? (
          <UnsupportedProvider environment={environment} target={target} />
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** Saves or removes one provider, then goes back; `error` says why it could not. */
function useProviderWrites(environment: SettingsTarget) {
  const gt = useGT();
  const navigation = useNavigation();
  const command = useKeysCommand();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, COMMAND_OPTIONS);
  const environmentId = environment.environmentId;
  const write = (label: string, id: SecretProviderId, config: SecretProviderConfig | null) =>
    command
      .run(label, () =>
        updateSettings({
          environmentId,
          input: { patch: { secretProviders: { [id]: config } } },
        }),
      )
      .then((saved) => {
        if (saved) navigation.goBack();
      });
  const save = (id: SecretProviderId, config: SecretProviderConfig) =>
    void write("save", id, config);
  const remove = (id: SecretProviderId, label: string) => {
    const uses = secretProviderUses(environment.serverConfig.settings, id);
    const named = [
      ...uses.variables,
      ...(uses.others > 0
        ? [
            gt`${plural(
              { count: uses.others },
              {
                one: part`${{ count: uses.others }} other setting`,
                other: part`${{ count: uses.others }} other settings`,
              },
            )}`,
          ]
        : []),
    ];
    Dialog.confirm({
      title: gt`Remove ${{ label }}?`,
      message:
        named.length === 0
          ? gt`Nothing reads from it. The secrets themselves are untouched.`
          : gt`These read from it and will be unset: ${{ uses: named.join(", ") }}. The secrets themselves are untouched.`,
      confirmText: gt`Remove provider`,
      destructive: true,
      onConfirm: () => void write("remove", id, null),
    });
  };
  return { save, remove, pending: command.pending, error: command.error };
}

function existingIds(environment: SettingsTarget): ReadonlySet<string> {
  return new Set(Object.keys(environment.serverConfig.settings.secretProviders));
}

function ProviderActions({
  writes,
  target,
  label,
  onSave,
}: {
  readonly writes: ReturnType<typeof useProviderWrites>;
  readonly target: SecretProviderTarget;
  readonly label: string;
  readonly onSave: (() => void) | undefined;
}) {
  const gt = useGT();
  const busy = writes.pending !== null;
  return (
    <>
      <SettingsSection>
        {onSave !== undefined ? (
          <ListActionRow
            icon="checkmark"
            label={target.mode === "edit" ? gt`Save changes` : gt`Add provider`}
            loading={writes.pending === "save"}
            disabled={busy}
            onPress={onSave}
          />
        ) : null}
        {target.mode === "edit" ? (
          <Separated separated={onSave !== undefined}>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove provider`}
              loading={writes.pending === "remove"}
              disabled={busy}
              onPress={() => writes.remove(target.id, label)}
            />
          </Separated>
        ) : null}
      </SettingsSection>
      {writes.error ? (
        <Text accessibilityRole="alert" selectable className="px-2 text-danger-foreground">
          {writes.error}
        </Text>
      ) : null}
    </>
  );
}

function OnePasswordForm({
  environment,
  target,
}: {
  readonly environment: SettingsTarget;
  readonly target: SecretProviderTarget;
}) {
  const gt = useGT();
  const messages = useMessages();
  const writes = useProviderWrites(environment);
  const [draft, setDraft] = useState<OnePasswordDraft>(() =>
    onePasswordDraft(target.mode === "edit" ? target.config : undefined),
  );
  const [submitted, setSubmitted] = useState(false);
  const plan = planOnePassword(draft, existingIds(environment), target, messages);
  const issues = submitted && plan.kind === "invalid" ? plan.issues : {};
  const busy = writes.pending !== null;
  const save = () => {
    setSubmitted(true);
    if (plan.kind === "ok" && !busy) writes.save(plan.id, plan.config);
  };
  return (
    <>
      <SettingsSection
        title={ONE_PASSWORD_LABEL}
        footer={gt`Agent variables on ${{ server: environment.label }} can read values from it by reference, such as op://vault/item/field. ${{ server: environment.label }} reads them with the op CLI when an agent starts.`}
      >
        <KeysField label={gt`Name`} error={issues.name}>
          <AppTextInput
            accessibilityLabel={gt`Name`}
            placeholder={gt`Personal`}
            autoCorrect={false}
            maxLength={64}
            editable={!busy}
            value={draft.name}
            onChangeText={(value) => setDraft({ ...draft, name: value })}
          />
        </KeysField>
        <Separated separated>
          <KeysField
            label={gt`Account`}
            error={issues.account}
            hint={gt`The account shorthand, sign-in address without https://, or ID that op account list shows.`}
          >
            <AppTextInput
              accessibilityLabel={gt`Account`}
              placeholder="my.1password.com"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              maxLength={253}
              editable={!busy}
              returnKeyType="done"
              value={draft.account}
              onChangeText={(value) => setDraft({ ...draft, account: value })}
              onSubmitEditing={save}
            />
          </KeysField>
        </Separated>
      </SettingsSection>
      <ProviderActions
        writes={writes}
        target={target}
        label={draft.name.trim() || (target.mode === "edit" ? target.config.label : "")}
        onSave={save}
      />
    </>
  );
}

function BitwardenForm({
  environment,
  target,
}: {
  readonly environment: SettingsTarget;
  readonly target: SecretProviderTarget;
}) {
  const gt = useGT();
  const messages = useMessages();
  const writes = useProviderWrites(environment);
  const [draft, setDraft] = useState<BitwardenDraft>(() =>
    bitwardenDraft(target.mode === "edit" ? target.config : undefined),
  );
  const [submitted, setSubmitted] = useState(false);
  const busy = writes.pending !== null;
  const planFor = (next: BitwardenDraft) =>
    planBitwarden(next, existingIds(environment), target, messages);
  const plan = planFor(draft);
  const issues = submitted && plan.kind === "invalid" ? plan.issues : {};
  const tokenStored = target.mode === "edit" && bitwardenTokenStored(target.config);
  const moved = target.mode === "edit" && bitwardenServerChanged(draft, target.config);
  const save = (next: BitwardenDraft = draft) => {
    setSubmitted(true);
    const planned = planFor(next);
    if (planned.kind === "ok" && !busy) writes.save(planned.id, planned.config);
  };
  const regions: ReadonlyArray<{ readonly value: BitwardenRegion; readonly label: string }> = [
    { value: "us", label: gt`Bitwarden cloud, US (bitwarden.com)` },
    { value: "eu", label: gt`Bitwarden cloud, EU (bitwarden.eu)` },
    { value: "self-hosted", label: gt`Self-hosted server` },
  ];
  return (
    <>
      <SettingsSection
        title={BITWARDEN_LABEL}
        footer={gt`Agent variables on ${{ server: environment.label }} can read secrets from it by ID, such as bws://<secret id>. ${{ server: environment.label }} reads them with the bws CLI, which must be installed there, when an agent starts.`}
      >
        <KeysField label={gt`Name`} error={issues.name}>
          <AppTextInput
            accessibilityLabel={gt`Name`}
            placeholder={gt`Team secrets`}
            autoCorrect={false}
            maxLength={64}
            editable={!busy}
            value={draft.name}
            onChangeText={(value) => setDraft({ ...draft, name: value })}
          />
        </KeysField>
      </SettingsSection>
      <SettingsSection title={gt`Server`}>
        {regions.map((region, index) => (
          <ListChoiceRow
            key={region.value}
            label={region.label}
            selected={draft.region === region.value}
            separated={index > 0}
            disabled={busy}
            onPress={() => setDraft({ ...draft, region: region.value })}
          />
        ))}
        {draft.region === "self-hosted" ? (
          <Separated separated>
            <KeysField label={gt`Server address`} error={issues.serverUrl}>
              <AppTextInput
                accessibilityLabel={gt`Server address`}
                placeholder="https://bitwarden.example.com"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                spellCheck={false}
                keyboardType="url"
                maxLength={2048}
                editable={!busy}
                value={draft.serverUrl}
                onChangeText={(value) => setDraft({ ...draft, serverUrl: value })}
              />
            </KeysField>
          </Separated>
        ) : null}
      </SettingsSection>
      <SettingsSection
        title={gt`Access token`}
        footer={gt`A machine account's access token. ${{ server: environment.label }} keeps it in its secret store, never shows it again, and sends it only to the Bitwarden server above.`}
      >
        <View className="gap-1.5 px-4 py-3">
          <SecretTextInput
            accessibilityLabel={gt`Access token`}
            placeholder={
              tokenStored && !moved ? gt`Stored. Enter a new token to replace it` : "0.…"
            }
            value={draft.accessToken}
            editable={!busy}
            onChangeText={(value) => setDraft({ ...draft, accessToken: value })}
            onSubmitEditing={(value) => {
              setDraft({ ...draft, accessToken: value });
              save({ ...draft, accessToken: value });
            }}
          />
          {issues.accessToken ? (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {issues.accessToken}
            </Text>
          ) : moved ? (
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                A stored token is only sent to the server it was saved for. Enter it again for the
                new server.
              </T>
            </Text>
          ) : null}
        </View>
      </SettingsSection>
      <ProviderActions
        writes={writes}
        target={target}
        label={draft.name.trim() || (target.mode === "edit" ? target.config.label : "")}
        onSave={() => save()}
      />
    </>
  );
}

function UnsupportedProvider({
  environment,
  target,
}: {
  readonly environment: SettingsTarget;
  readonly target: Extract<SecretProviderTarget, { readonly mode: "edit" }>;
}) {
  const writes = useProviderWrites(environment);
  return (
    <>
      <KeysMessage>
        <T>
          This app cannot edit this kind of secret provider. It can remove it, which unsets what
          reads from it.
        </T>
      </KeysMessage>
      <ProviderActions
        writes={writes}
        target={target}
        label={target.config.label}
        onSave={undefined}
      />
    </>
  );
}
