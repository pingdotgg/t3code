import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Switch } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import {
  claudeConfigDir,
  DEFAULT_CLAUDE_INSTANCE_ID,
  parseRoutingPriority,
  planAccountFieldMutation,
  planClaudeAccountSave,
  PROVIDER_BILLING_CHOICES,
  resolveAccountBillingState,
  withAccountApiSpending,
  withAccountAutoRouting,
  withAccountBilling,
  withAccountRoutingPriority,
  type ClaudeAccountDraft,
  type ProviderBillingChoice,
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
  const { run, pending, error } = useProviderInstanceMutation(environment);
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
  const managed = isManagedSettingPath(
    environment.serverConfig.managedPolicy,
    `providerInstances.${provider.instanceId}`,
  );
  const removable = provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID && !managed;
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
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="label">
            {name}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
            {[status, configDir || m(msg("Default config folder"))].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {editing ? null : (
          <EllipsisMenu
            pill
            accessibilityTitle={m(msg`${{ account: name }} options`)}
            disabled={pending}
            items={[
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
              if (pending) return;
              if (id === "edit") setEditing(true);
              else if (id === "remove") void remove();
            }}
          />
        )}
      </View>
      {editing ? (
        <View>
          <ClaudeAccountForm
            environment={environment}
            instanceId={provider.instanceId}
            initial={{ name: instance?.displayName ?? "", configDir }}
            onDone={() => setEditing(false)}
          />
          <ClaudeAccountBillingSection
            environment={environment}
            provider={provider}
            instance={instance}
            displayName={name}
            readOnly={managed}
          />
        </View>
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
  // apps/mobile's ListActionRow: a tinted icon and label with a description under it.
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
      <Icon name="plus" size={22} color={theme.primary} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.primary} numberOfLines={0}>
          {m(msg`Add ${{ provider: "Claude" }} account`)}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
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

function AccountSettingRow(props: {
  readonly title: string;
  readonly description?: string;
  readonly control: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
          {props.title}
        </Text>
        {props.description === undefined ? null : (
          <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
            {props.description}
          </Text>
        )}
      </View>
      {props.control}
    </View>
  );
}

function ClaudeAccountBillingSection(props: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly displayName: string;
  readonly readOnly: boolean;
}) {
  const { environment, provider, instance, displayName, readOnly } = props;
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const activityResult = useAtomValue(
    serverEnvironment.providerAccountActivity({
      environmentId: environment.environmentId,
      input: {},
    }),
  );
  const activity = AsyncResult.getOrElse(activityResult, () => null);
  const state = resolveAccountBillingState({
    driver: provider.driver,
    snapshot: provider,
    config: instance,
  });
  const disabled = readOnly || pending;
  const [priorityDraft, setPriorityDraft] = useState<{
    readonly base: string;
    readonly text: string;
  }>({ base: state.routingPriorityText, text: state.routingPriorityText });
  const priorityValue =
    priorityDraft.base === state.routingPriorityText
      ? priorityDraft.text
      : state.routingPriorityText;
  const parsedPriority = parseRoutingPriority(priorityValue);
  const priorityDirty =
    priorityValue.trim() !== state.routingPriorityText &&
    (!parsedPriority.valid || parsedPriority.value !== instance?.routingPriority);

  const choiceLabel: Record<ProviderBillingChoice, string> = {
    subscription: m(msg("Subscription")),
    api: m(msg("API, billed per use")),
    unknown: m(msg("Not known")),
  };

  const applyUpdate = (
    next: (current: ProviderInstanceConfig | undefined) => ProviderInstanceConfig | null,
  ) => {
    const plan = planAccountFieldMutation(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId: provider.instanceId,
        driver: provider.driver,
        next,
      },
      m,
    );
    if (plan === null) return;
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation);
  };

  const updateSpending = async (authorize: boolean) => {
    if (!authorize) {
      applyUpdate((current) => withAccountApiSpending(current, provider.driver, false));
      return;
    }
    const choice = await showAlert(
      m(msg("Automated spending")),
      m(
        msg`Let agents, delegated tasks, workflows and scheduled tasks spend on ${{ account: displayName }}? Each request is charged to this API account. You can revoke this at any time.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Allow")), style: "destructive" },
      ],
    );
    if (choice === 1) {
      applyUpdate((current) => withAccountApiSpending(current, provider.driver, true));
    }
  };

  const savePriority = () => {
    if (!parsedPriority.valid || parsedPriority.value === instance?.routingPriority) return;
    applyUpdate((current) => withAccountRoutingPriority(current, provider.driver, priorityValue));
  };

  const lastUsedAt = activity?.accounts.find(
    (account) => account.instanceId === provider.instanceId,
  )?.lastUsedAt;
  const lastUsedTime = lastUsedAt === undefined ? Number.NaN : Date.parse(lastUsedAt);
  const lastUsedLabel = Number.isFinite(lastUsedTime)
    ? new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(lastUsedTime)
    : activity === null && activityResult._tag !== "Failure"
      ? m(msg("Loading"))
      : m(msg("Never on this environment"));

  const billingControl = !state.billingEditable ? (
    <Text fontSize={14} color={theme.secondary}>
      {choiceLabel[state.billing.billing]}
    </Text>
  ) : (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 36,
        paddingLeft: 14,
        paddingRight: 12,
      }}
      style={{
        background: theme.secondaryButton,
        cornerRadius: 18,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.secondaryButtonForeground}
        numberOfLines={1}
      >
        {choiceLabel[state.billingChoice]}
      </Text>
      <Icon name="chevron.up.chevron.down" size={12} color={theme.secondaryButtonForeground} />
      {disabled ? null : (
        <MenuOverlay
          accessibilityTitle={m(msg`Billing for ${{ account: displayName }}`)}
          items={PROVIDER_BILLING_CHOICES.map((choice) => ({
            id: choice,
            title: choiceLabel[choice],
            group: "",
            on: choice === state.billingChoice,
          }))}
          onSelect={(id) => {
            const choice = id as ProviderBillingChoice;
            if (PROVIDER_BILLING_CHOICES.includes(choice)) {
              applyUpdate((current) => withAccountBilling(current, provider.driver, choice));
            }
          }}
        />
      )}
    </View>
  );

  return (
    <View>
      <View
        layout={{ height: 1, marginLeft: 18, marginRight: 18 }}
        style={{ background: theme.separator }}
      />
      <View
        layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
      >
        <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
          {m(msg("Billing and routing"))}
        </Text>
        <AccountSettingRow
          title={m(msg("Billing"))}
          description={
            state.billing.source === "detected"
              ? m(msg("Read from this account's sign-in."))
              : m(
                  msg(
                    "The sign-in does not say how this account is billed. Choose API if it charges per use, so automated work asks first.",
                  ),
                )
          }
          control={billingControl}
        />
        {state.showAutomatedSpending ? (
          <AccountSettingRow
            title={m(msg("Automated spending"))}
            description={m(
              msg(
                "Agents, delegated tasks, workflows and scheduled tasks can use this account only while this is on. You can always pick it yourself. T3 Code cannot cap spending: costs are estimated after the fact, so set a limit in the provider's billing console.",
              ),
            )}
            control={
              <Switch
                value={state.apiSpendingAuthorized}
                disabled={disabled}
                onChange={(checked) => void updateSpending(checked)}
              />
            }
          />
        ) : null}
        <AccountSettingRow
          title={m(msg("Automatic routing"))}
          description={m(
            msg(
              "Lets automatic routing choose this account once it is available. It does not allow API spending.",
            ),
          )}
          control={
            <Switch
              value={state.autoRouting}
              disabled={disabled}
              onChange={(checked) =>
                applyUpdate((current) => withAccountAutoRouting(current, provider.driver, checked))
              }
            />
          }
        />
        <AccountSettingRow
          title={m(msg("Priority"))}
          description={m(
            msg(
              "Lower numbers are tried first. Leave empty to rank after accounts with a priority.",
            ),
          )}
          control={
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <TextInput
                key={`priority:${state.routingPriorityText}`}
                placeholder={m(msg("None"))}
                defaultValue={state.routingPriorityText}
                onTextChanged={(change) =>
                  setPriorityDraft({ base: state.routingPriorityText, text: change.text })
                }
                onBeforeTextChange={(edit) => (disabled ? edit.text : edit.proposedText)}
                layout={{
                  width: 76,
                  height: 38,
                  paddingLeft: 10,
                  paddingRight: 10,
                  borderWidth: 1,
                }}
                style={{ cornerRadius: 10, borderColor: theme.borderSubtle }}
              />
              {priorityDirty ? (
                <Button
                  label={m(msg("Save"))}
                  tone="secondary"
                  compact
                  disabled={disabled || !parsedPriority.valid}
                  onPress={savePriority}
                />
              ) : null}
            </View>
          }
        />
        <AccountSettingRow
          title={m(msg("Last used"))}
          control={
            <Text fontSize={14} color={theme.secondary}>
              {lastUsedLabel}
            </Text>
          }
        />
        {error !== null ? (
          <Text fontSize={15} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
