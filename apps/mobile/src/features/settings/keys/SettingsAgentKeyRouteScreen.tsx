import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  secretRequestReference,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import type {
  EnvironmentId,
  ProviderInstanceId,
  SecretProviderId,
  SecretReference,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Chip } from "../../../components/ui/Chip";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  keyAgent,
  keyDraft,
  keyInstanceMutation,
  keyRows,
  keySources,
  keySuggestions,
  managedKeyLocks,
  planKeyRemoval,
  planKeySave,
  PLAIN_SOURCE,
  SECRET_SOURCE,
  type KeyAgent,
  type KeyDraft,
  type KeyLocks,
  type KeyRow,
  type KeySource,
} from "./agent-keys";
import { useKeysCommand, useKeysServer } from "./keys-hooks";
import { KeysField, KeysMessage, Separated } from "./keys-parts";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;
// An example of a variable name, the same in every language.
const VARIABLE_NAME_EXAMPLE = "API_KEY";

/** Adds a variable to an agent (`name` unset, perhaps a `suggested` one), or edits the one named. */
export function SettingsAgentKeyRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly name?: string;
  readonly suggested?: string;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, instanceId, name, suggested } = route.params;
  const { environment, canManage, providers } = useKeysServer(environmentId);
  const agent = environment
    ? keyAgent({
        providerInstances: environment.serverConfig.settings.providerInstances,
        providers,
        instanceId,
      })
    : undefined;
  const locks =
    environment && agent
      ? managedKeyLocks(environment.serverConfig.managedPolicy, agent, messages)
      : undefined;
  const variables = agent?.instance?.environment ?? [];
  const row =
    name === undefined ? undefined : keyRows(variables, locks).find((entry) => entry.name === name);
  const suggestion =
    agent && suggested !== undefined
      ? keySuggestions(agent.driver, variables).find((entry) => entry.name === suggested)
      : undefined;
  return (
    <SettingsScreen title={name ?? gt`New variable`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <KeysMessage>
            <T>Connect this server to manage its keys.</T>
          </KeysMessage>
        ) : !canManage ? (
          <KeysMessage>
            <T>This session can't change this server's agents.</T>
          </KeysMessage>
        ) : !agent ? (
          <KeysMessage>
            <T>This agent is no longer on this server.</T>
          </KeysMessage>
        ) : name !== undefined && !row ? (
          <KeysMessage>
            <T>This variable is no longer set on this agent.</T>
          </KeysMessage>
        ) : row?.managed || locks?.whole ? (
          <KeysMessage>{locks?.reason}</KeysMessage>
        ) : (
          <KeyForm
            environment={environment}
            agent={agent}
            row={row}
            locks={locks}
            initial={keyDraft(row, suggestion)}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

const isProviderSource = (source: KeySource): source is SecretProviderId =>
  source !== SECRET_SOURCE && source !== PLAIN_SOURCE;

function KeyForm({
  environment,
  agent,
  row,
  locks,
  initial,
}: {
  readonly environment: SettingsTarget;
  readonly agent: KeyAgent;
  readonly row: KeyRow | undefined;
  readonly locks: KeyLocks | undefined;
  readonly initial: KeyDraft;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const command = useKeysCommand();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, COMMAND_OPTIONS);
  const environmentId = environment.environmentId;
  const variables = agent.instance?.environment ?? [];
  const sources = keySources(environment.serverConfig, messages);
  const secretProviders = environment.serverConfig.settings.secretProviders;
  const planFor = (next: KeyDraft) =>
    planKeySave({
      environment: variables,
      original: row?.name ?? null,
      draft: next,
      sources,
      locks,
      resolve: messages,
    });
  const plan = planFor(draft);
  const issues = submitted && plan.kind === "invalid" ? plan.issues : {};
  const busy = command.pending !== null;
  const stored = row?.value.type === "secret" && row.value.stored;
  const source = isProviderSource(draft.source)
    ? sources.find((candidate) => candidate.id === draft.source)
    : undefined;
  const sourceLabel = isProviderSource(draft.source)
    ? (source?.label ??
      (Object.hasOwn(secretProviders, draft.source)
        ? secretProviders[draft.source]?.label
        : undefined) ??
      draft.source)
    : undefined;
  // A reference saved from a provider this server no longer offers stays listed, as the web does.
  const choices: ReadonlyArray<{ readonly id: SecretProviderId; readonly label: string }> = [
    ...sources,
    ...(isProviderSource(draft.source) && source === undefined && sourceLabel !== undefined
      ? [{ id: draft.source, label: sourceLabel }]
      : []),
  ];

  // A value typed for one source never carries over to another: a secret must not turn into
  // plain text, or a reference into a secret.
  const chooseSource = (next: KeySource) => {
    if (next !== draft.source) setDraft({ ...draft, source: next, value: "" });
  };
  const write = (label: string, environmentNext: typeof variables) =>
    command
      .run(label, () =>
        mutate({
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: keyInstanceMutation(agent, environmentNext),
          },
        }),
      )
      .then((saved) => {
        if (saved) navigation.goBack();
      });
  // The keyboard's submit hands over the field's text, which can be newer than this render's.
  const save = (next: KeyDraft = draft) => {
    setSubmitted(true);
    const planned = planFor(next);
    if (planned.kind !== "ok" || busy) return;
    void write("save", planned.environment);
  };
  const remove = () => {
    if (row === undefined) return;
    Dialog.confirm({
      title: gt`Remove ${{ name: row.name }}?`,
      message: stored
        ? gt`${{ agent: agent.name }} starts without it, and its stored secret is deleted from ${{ server: environment.label }}.`
        : gt`${{ agent: agent.name }} starts without it.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void write("remove", planKeyRemoval(variables, row.name)),
    });
  };

  return (
    <>
      <SettingsSection title={gt`Variable`}>
        <KeysField label={gt`Name`} error={issues.name}>
          <AppTextInput
            accessibilityLabel={gt`Name`}
            placeholder={VARIABLE_NAME_EXAMPLE}
            autoCapitalize="characters"
            autoCorrect={false}
            autoComplete="off"
            spellCheck={false}
            maxLength={128}
            editable={!busy}
            returnKeyType="next"
            value={draft.name}
            onChangeText={(value) => setDraft({ ...draft, name: value })}
          />
        </KeysField>
      </SettingsSection>
      <SettingsSection
        title={gt`Value`}
        footer={
          draft.source === SECRET_SOURCE
            ? gt`Kept in ${{ server: environment.label }}'s secret store. It is never shown again, here or on any other device.`
            : draft.source === PLAIN_SOURCE
              ? gt`Saved in ${{ server: environment.label }}'s settings as written, and shown to anyone who can open them.`
              : gt`${{ server: environment.label }} reads it from ${{ provider: sourceLabel ?? "" }} each time the agent starts. Only the reference is saved.`
        }
      >
        <View className="flex-row flex-wrap gap-2 px-4 pt-3">
          <Chip
            label={gt`Secret`}
            size="small"
            selected={draft.source === SECRET_SOURCE}
            disabled={busy}
            onPress={() => chooseSource(SECRET_SOURCE)}
          />
          <Chip
            label={gt`Plain text`}
            size="small"
            selected={draft.source === PLAIN_SOURCE}
            disabled={busy}
            onPress={() => chooseSource(PLAIN_SOURCE)}
          />
          {choices.map((choice) => (
            <Chip
              key={choice.id}
              label={choice.label}
              size="small"
              selected={draft.source === choice.id}
              disabled={busy}
              onPress={() => chooseSource(choice.id)}
            />
          ))}
        </View>
        <KeysField
          label={
            draft.source === SECRET_SOURCE
              ? gt`Secret value`
              : draft.source === PLAIN_SOURCE
                ? gt`Value`
                : gt`Reference`
          }
          error={issues.value}
        >
          {draft.source === SECRET_SOURCE ? (
            <SecretTextInput
              key="secret"
              accessibilityLabel={gt`Secret value`}
              placeholder={
                stored ? gt`Stored. Enter a new value to replace it` : gt`Paste the secret`
              }
              value={draft.value}
              editable={!busy}
              onChangeText={(value) => setDraft({ ...draft, value })}
              onSubmitEditing={(value) => {
                setDraft({ ...draft, value });
                save({ ...draft, value });
              }}
            />
          ) : (
            <AppTextInput
              key={draft.source}
              accessibilityLabel={
                draft.source === PLAIN_SOURCE
                  ? gt`Value`
                  : gt`Reference in ${{ provider: sourceLabel ?? "" }}`
              }
              placeholder={
                draft.source === PLAIN_SOURCE ? gt`Value` : (source?.referencePlaceholder ?? "")
              }
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              maxLength={draft.source === PLAIN_SOURCE ? 16_384 : 1024}
              editable={!busy}
              value={draft.value}
              onChangeText={(value) => setDraft({ ...draft, value })}
            />
          )}
        </KeysField>
        {source !== undefined ? (
          <Separated separated>
            <ReferenceCheck
              environment={environment}
              reference={secretRequestReference(source, draft.value)}
              source={source}
            />
          </Separated>
        ) : null}
      </SettingsSection>
      <SettingsSection footer={gt`Changes apply the next time ${{ agent: agent.name }} starts.`}>
        <ListActionRow
          icon="checkmark"
          label={gt`Save`}
          loading={command.pending === "save"}
          disabled={busy || (submitted && plan.kind === "invalid")}
          onPress={() => save()}
        />
        {row !== undefined ? (
          <Separated separated>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove variable`}
              loading={command.pending === "remove"}
              disabled={busy}
              onPress={remove}
            />
          </Separated>
        ) : null}
      </SettingsSection>
      {command.error ? (
        <Text accessibilityRole="alert" selectable className="px-2 text-danger-foreground">
          {command.error}
        </Text>
      ) : null}
    </>
  );
}

type CheckState =
  | { readonly status: "checking" }
  | { readonly status: "resolved" }
  | { readonly status: "failed"; readonly detail: string };

/** Asks the server to read the reference now, so a typo shows here and not when the agent starts. */
function ReferenceCheck({
  environment,
  reference,
  source,
}: {
  readonly environment: SettingsTarget;
  readonly reference: SecretReference | undefined;
  readonly source: SecretRequestSource;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const check = useAtomCommand(serverEnvironment.checkSecretSource, COMMAND_OPTIONS);
  const key = reference === undefined ? "" : `${reference.provider}\u0000${reference.reference}`;
  const [result, setResult] = useState<{
    readonly key: string;
    readonly state: CheckState;
  } | null>(null);
  const state = result?.key === key ? result.state : undefined;
  if (environment.serverConfig.environment.capabilities.secretSourceCheck !== true) return null;
  const run = async () => {
    if (reference === undefined) return;
    const pending = { key, state: { status: "checking" } } as const;
    setResult(pending);
    const response = await check({ environmentId, input: { source: reference } });
    const next: CheckState =
      response._tag !== "Success"
        ? { status: "failed", detail: gt`Could not reach the server.` }
        : response.value._tag === "Resolved"
          ? { status: "resolved" }
          : { status: "failed", detail: response.value.detail };
    setResult((previous) => (previous === pending ? { key, state: next } : previous));
  };
  return (
    <ListActionRow
      icon="arrow.clockwise"
      label={gt`Check the reference`}
      description={
        !canCheck
          ? gt`This session cannot check secrets on this server.`
          : reference === undefined
            ? gt`Enter a reference like ${{ example: source.referencePlaceholder }} to check it.`
            : state === undefined
              ? gt`Reads it on the server now; the value is never sent here.`
              : state.status === "checking"
                ? gt`Checking…`
                : state.status === "resolved"
                  ? gt`Resolved.`
                  : state.detail
      }
      loading={state?.status === "checking"}
      disabled={!canCheck || reference === undefined}
      onPress={() => void run()}
    />
  );
}
