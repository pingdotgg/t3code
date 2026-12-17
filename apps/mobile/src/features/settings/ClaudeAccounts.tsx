import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { providerPluginUnavailableReason } from "@t3tools/client-runtime/provider-plugins";
import { RegistryContext } from "@effect/atom-react";
import { useMessages, useGT } from "gt-react-native";
import type { MenuAction } from "@react-native-menu/menu";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { useContext, useRef, useState } from "react";
import { TextInput, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  claudeConfigDir,
  DEFAULT_CLAUDE_INSTANCE_ID,
  planClaudeAccountSave,
  type ClaudeAccountDraft,
} from "./claude-accounts";
import type { SettingsTarget } from "./settings-environment-filter";
import { ProviderPreparationRow } from "./ProviderPreparationRow";

function useProviderInstanceMutation(environment: SettingsTarget) {
  const m = useMessages();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const unavailable = providerPluginUnavailableReason(
    "claudeAgent",
    environment.serverConfig.providerPlugins,
    undefined,
    m,
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    const config =
      registry.get(serverEnvironment.configValueAtom(environment.environmentId)) ??
      environment.serverConfig;
    const reason = providerPluginUnavailableReason(
      "claudeAgent",
      config.providerPlugins,
      undefined,
      m,
    );
    if (reason !== undefined) {
      setError(reason);
      return false;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the ${{ provider: "Claude" }} account.`,
      );
    }
    return false;
  }
  return { run, pending, error, setError, unavailable };
}

export function ClaudeAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const { run, pending, error, unavailable } = useProviderInstanceMutation(environment);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const configDir = claudeConfigDir(instance);
  const name = provider.displayName ?? "Claude";
  const status =
    unavailable ??
    (provider.availability === "unavailable"
      ? (provider.unavailableReason ?? provider.message ?? gt`Unavailable`)
      : !provider.enabled
        ? gt`Turned off`
        : provider.auth.status === "authenticated"
          ? gt`Signed in`
          : provider.auth.status === "unauthenticated"
            ? gt`Not signed in`
            : !provider.installed
              ? gt`Not installed`
              : null);
  const removable =
    provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID &&
    !isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}`,
    );
  const actions: MenuAction[] = [
    { id: "edit", title: gt`Edit`, image: "pencil" },
    ...(removable
      ? [
          {
            id: "remove",
            title: gt`Remove`,
            image: "trash",
            attributes: { destructive: true },
          } satisfies MenuAction,
        ]
      : []),
  ];
  function remove() {
    Dialog.alert(
      gt`Remove ${{ account: name }}?`,
      gt`It leaves the model picker on ${{ environment: environment.label }}. The config folder and its sign-in stay on the server.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void run({ operation: "remove", instanceId: provider.instanceId });
          },
        },
      ],
    );
  }
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <ProviderIcon provider={provider.driver} size={22} />
        <View className="min-w-0 shrink grow gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {[name === "Claude" ? null : "Claude", status, configDir || gt`Default config folder`]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {editing || unavailable !== undefined ? null : (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`${{ account: name }} options`}
            title={name}
            actions={actions}
            onPressAction={({ nativeEvent }) => {
              if (pending) return;
              if (nativeEvent.event === "edit") setEditing(true);
              else if (nativeEvent.event === "remove") remove();
            }}
          >
            <ControlPill
              icon="ellipsis"
              accessibilityLabel={gt`${{ account: name }} options`}
              disabled={pending}
            />
          </Menu>
        )}
      </View>
      {unavailable === undefined ? (
        <ProviderPreparationRow environment={environment} provider={provider} />
      ) : null}
      {editing && unavailable === undefined ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={provider.instanceId}
          initial={{ name: instance?.displayName ?? "", configDir }}
          onDone={() => setEditing(false)}
        />
      ) : error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function AddClaudeAccount({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const m = useMessages();
  const [adding, setAdding] = useState(false);
  const unavailable = providerPluginUnavailableReason(
    "claudeAgent",
    environment.serverConfig.providerPlugins,
    undefined,
    m,
  );
  return (
    <View className="border-t border-border-subtle">
      {adding && unavailable === undefined ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={null}
          initial={{ name: "", configDir: "" }}
          onDone={() => setAdding(false)}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt`Add ${{ provider: "Claude" }} account`}
          disabled={unavailable !== undefined}
          description={
            unavailable ??
            gt`Use a ${{ provider: "Claude" }} config folder that is already signed in on this server.`
          }
          onPress={() => {
            if (unavailable === undefined) setAdding(true);
          }}
        />
      )}
    </View>
  );
}

function ClaudeAccountForm({
  environment,
  instanceId,
  initial,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: ClaudeAccountDraft;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState(initial);
  const { run, pending, error, setError, unavailable } = useProviderInstanceMutation(environment);
  function save() {
    if (unavailable !== undefined) return;
    const plan = planClaudeAccountSave(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved) onDone();
    });
  }
  function field(key: keyof ClaudeAccountDraft, label: string, placeholder: string) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={draft[key]}
        onChangeText={(value) => setDraft((current) => ({ ...current, [key]: value }))}
      />
    );
  }
  if (unavailable !== undefined) {
    return (
      <View className="gap-2 px-4 py-3">
        <Text accessibilityRole="alert" className="text-foreground-muted">
          {unavailable}
        </Text>
        <ControlPill variant="pill" label={gt`Cancel`} onPress={onDone} />
      </View>
    );
  }
  return (
    <View className="gap-2 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Point at a ${{ variable: "CLAUDE_CONFIG_DIR" }} folder on ${{ environment: environment.label }} where ${{ product: "Claude Code" }} is already signed in. Sign in there with the ${{ cli: "Claude CLI" }} first.`}
      </Text>
      {field("name", gt`Account name`, gt`Name, e.g. Work`)}
      {field(
        "configDir",
        gt`${{ provider: "Claude" }} config folder`,
        gt`Config folder, e.g. ${{ path: "~/.claude-work" }}`,
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <ControlPill variant="pill" label={gt`Cancel`} disabled={pending} onPress={onDone} />
        <ControlPill
          variant="primary"
          label={instanceId === null ? gt`Add` : gt`Save`}
          disabled={pending}
          onPress={save}
        />
      </View>
    </View>
  );
}
