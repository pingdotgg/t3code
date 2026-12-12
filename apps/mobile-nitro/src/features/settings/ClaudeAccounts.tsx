import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import {
  claudeConfigDir,
  DEFAULT_CLAUDE_INSTANCE_ID,
  planClaudeAccountSave,
  type ClaudeAccountDraft,
} from "./claudeAccounts.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

function useProviderInstanceMutation(environment: SettingsTarget) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mutateProviderInstance,
      { environmentId: environment.environmentId, input: { patch: {}, providerInstanceMutation } },
      { reportFailure: false, reportDefect: false },
    );
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg`Could not save the ${{ provider: "Claude" }} account.`),
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

export function ClaudeAccount(props: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const { environment, provider } = props;
  const m = useMessages();
  const theme = useTheme();
  const [editing, setEditing] = useState(false);
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(environment.environmentId),
  );
  const [rechecking, setRechecking] = useState(false);
  const recheckingRef = useRef(false);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const configDir = claudeConfigDir(instance);
  const name = provider.displayName ?? "Claude";
  const status = !provider.enabled
    ? m(msg("Turned off"))
    : provider.auth.status === "authenticated"
      ? m(msg("Signed in"))
      : provider.auth.status === "unauthenticated"
        ? m(msg("Not signed in"))
        : !provider.installed
          ? m(msg("Not installed"))
          : null;
  const removable =
    provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID &&
    !isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}`,
    );
  async function recheck() {
    if (!canRefresh || recheckingRef.current) return;
    recheckingRef.current = true;
    setRechecking(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.refreshProviders,
      {
        environmentId: environment.environmentId,
        input: { instanceId: provider.instanceId, fresh: true },
      },
      { reportFailure: false, reportDefect: false },
    );
    recheckingRef.current = false;
    setRechecking(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("The action could not be completed. Try again.")),
      );
    }
  }
  const remove = async () => {
    const choice = await showAlert(
      m(msg`Remove ${{ account: name }}?`),
      m(
        msg`It leaves the model picker on ${{ environment: environment.label }}. The config folder and its sign-in stay on the server.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Remove")), style: "destructive" },
      ],
    );
    if (choice === 1) void run({ operation: "remove", instanceId: provider.instanceId });
  };
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 64,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <ProviderIcon driver={provider.driver} size={22} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="label">
            {name}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
            {[
              name === "Claude" ? null : "Claude",
              status,
              configDir || m(msg("Default config folder")),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {editing ? null : (
          <EllipsisMenu
            pill
            accessibilityTitle={m(msg`${{ account: name }} options`)}
            disabled={pending || rechecking}
            items={[
              ...(canRefresh && provider.enabled && provider.installed
                ? [
                    {
                      id: "recheck",
                      title: m(msg("Recheck authentication")),
                      systemImage: "arrow.clockwise",
                    },
                  ]
                : []),
              { id: "edit", title: m(msg("Edit")), systemImage: "pencil" },
              ...(removable
                ? [
                    {
                      id: "remove",
                      title: m(msg("Remove")),
                      systemImage: "trash",
                      destructive: true,
                    },
                  ]
                : []),
            ]}
            onSelect={(id) => {
              if (pending || recheckingRef.current) return;
              if (id === "recheck") void recheck();
              else if (id === "edit") setEditing(true);
              else if (id === "remove") void remove();
            }}
          />
        )}
      </View>
      {provider.enabled &&
      provider.installed &&
      provider.auth.status !== "authenticated" &&
      provider.message ? (
        <View layout={{ paddingHorizontal: 18, paddingBottom: 12 }}>
          <Text fontSize={14} color={theme.secondary} iosRenderer="label">
            {provider.message}
          </Text>
        </View>
      ) : null}
      {editing ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={provider.instanceId}
          initial={{ name: instance?.displayName ?? "", configDir }}
          onDone={() => setEditing(false)}
        />
      ) : error !== null ? (
        <Text
          fontSize={15}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 12 }}
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function AddClaudeAccount(props: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const [adding, setAdding] = useState(false);
  if (adding) {
    return (
      <ClaudeAccountForm
        environment={props.environment}
        instanceId={null}
        initial={{ name: "", configDir: "" }}
        onDone={() => setAdding(false)}
      />
    );
  }
  // apps/mobile's ListActionRow: an icon and label with a description under it.
  return (
    <Pressable
      onPress={() => setAdding(true)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Icon name="plus" size={22} color={theme.icon} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {m(msg`Add ${{ provider: "Claude" }} account`)}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(
            msg`Use a ${{ provider: "Claude" }} config folder that is already signed in on this server.`,
          )}
        </Text>
      </View>
    </Pressable>
  );
}

function AccountField(props: {
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <TextInput
      placeholder={props.placeholder}
      defaultValue={props.defaultValue}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) => (props.editable ? edit.proposedText : edit.text)}
      layout={{ height: 44, paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
      style={{ cornerRadius: 10, borderColor: theme.borderSubtle }}
    />
  );
}

function ClaudeAccountForm(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: ClaudeAccountDraft;
  readonly onDone: () => void;
}) {
  const { environment, instanceId, onDone } = props;
  const m = useMessages();
  const theme = useTheme();
  const [draft, setDraft] = useState(props.initial);
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const save = () => {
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
  };
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {m(
          msg`Point at a ${{ variable: "CLAUDE_CONFIG_DIR" }} folder on ${{ environment: environment.label }} where ${{ product: "Claude Code" }} is already signed in. Sign in there with the ${{ cli: "Claude CLI" }} first.`,
        )}
      </Text>
      <AccountField
        placeholder={m(msg("Name, e.g. Work"))}
        defaultValue={draft.name}
        editable={!pending}
        onChange={(name) => setDraft((current) => ({ ...current, name }))}
      />
      <AccountField
        placeholder={m(msg`Config folder, e.g. ${{ path: "~/.claude-work" }}`)}
        defaultValue={draft.configDir}
        editable={!pending}
        onChange={(configDir) => setDraft((current) => ({ ...current, configDir }))}
      />
      {error !== null ? (
        <Text fontSize={15} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Button label={m(msg("Cancel"))} compact disabled={pending} onPress={onDone} />
        <Button
          label={instanceId === null ? m(msg("Add")) : m(msg("Save"))}
          tone="primary"
          compact
          disabled={pending}
          onPress={save}
        />
      </View>
    </View>
  );
}
