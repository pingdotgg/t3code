import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useLocale } from "gt-react-native";
import type { MenuAction } from "@react-native-menu/menu";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { type ReactNode, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { m } from "../../i18n/messages";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
} from "./claude-accounts";
import type { SettingsTarget } from "./settings-environment-filter";

function useProviderInstanceMutation(environment: SettingsTarget) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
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
  return { run, pending, error, setError };
}

export function ClaudeAccount({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const { run, pending, error } = useProviderInstanceMutation(environment);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const configDir = claudeConfigDir(instance);
  const name = provider.displayName ?? "Claude";
  const status = !provider.enabled
    ? gt`Turned off`
    : provider.auth.status === "authenticated"
      ? gt`Signed in`
      : provider.auth.status === "unauthenticated"
        ? gt`Not signed in`
        : !provider.installed
          ? gt`Not installed`
          : null;
  const managed = isManagedSettingPath(
    environment.serverConfig.managedPolicy,
    `providerInstances.${provider.instanceId}`,
  );
  const removable = provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID && !managed;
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
    <View className="border-t border-border-subtle">
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <View className="min-w-0 shrink grow gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {[status, configDir || gt`Default config folder`].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {editing ? null : (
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
  const [adding, setAdding] = useState(false);
  return (
    <View className="border-t border-border-subtle">
      {adding ? (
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
          description={gt`Use a ${{ provider: "Claude" }} config folder that is already signed in on this server.`}
          onPress={() => setAdding(true)}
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
  const gt = useGT();
  const [draft, setDraft] = useState(initial);
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  function save() {
    const plan = planClaudeAccountSave({
      providerInstances: environment.serverConfig.settings.providerInstances,
      policy: environment.serverConfig.managedPolicy,
      instanceId,
      draft,
    });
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

function AccountSettingRow({
  title,
  description,
  control,
}: {
  readonly title: string;
  readonly description?: string;
  readonly control: ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-3">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground">
          {title}
        </Text>
        {description ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {description}
          </Text>
        ) : null}
      </View>
      {control}
    </View>
  );
}

function ClaudeAccountBillingSection({
  environment,
  provider,
  instance,
  displayName,
  readOnly,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly displayName: string;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const { data: activity, error: activityError } = useEnvironmentQuery(
    serverEnvironment.providerAccountActivity({
      environmentId: environment.environmentId,
      input: {},
    }),
  );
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

  const choiceLabel: Record<ProviderBillingChoice, string> = {
    subscription: gt`Subscription`,
    api: gt`API, billed per use`,
    unknown: gt`Not known`,
  };

  function applyUpdate(
    next: (current: ProviderInstanceConfig | undefined) => ProviderInstanceConfig | null,
  ) {
    const plan = planAccountFieldMutation({
      providerInstances: environment.serverConfig.settings.providerInstances,
      policy: environment.serverConfig.managedPolicy,
      instanceId: provider.instanceId,
      driver: provider.driver,
      next,
    });
    if (plan === null) return;
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation);
  }

  function updateSpending(authorize: boolean) {
    if (!authorize) {
      applyUpdate((current) => withAccountApiSpending(current, provider.driver, false));
      return;
    }
    Dialog.alert(
      gt`Automated spending`,
      gt`Let agents, delegated tasks, workflows and scheduled tasks spend on ${{ account: displayName }}? Each request is charged to this API account. You can revoke this at any time.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Allow`,
          style: "destructive",
          onPress: () => {
            applyUpdate((current) => withAccountApiSpending(current, provider.driver, true));
          },
        },
      ],
    );
  }

  function commitPriority() {
    const parsed = parseRoutingPriority(priorityValue);
    if (!parsed.valid || parsed.value === instance?.routingPriority) {
      setPriorityDraft({ base: state.routingPriorityText, text: state.routingPriorityText });
      return;
    }
    applyUpdate((current) => withAccountRoutingPriority(current, provider.driver, priorityValue));
  }

  const lastUsedAt = activity?.accounts.find(
    (account) => account.instanceId === provider.instanceId,
  )?.lastUsedAt;
  const lastUsedTime = lastUsedAt === undefined ? Number.NaN : Date.parse(lastUsedAt);
  const lastUsedLabel = Number.isFinite(lastUsedTime)
    ? new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(lastUsedTime)
    : activity === null && activityError === null
      ? gt`Loading`
      : gt`Never on this environment`;

  const billingLabel = gt`Billing for ${{ account: displayName }}`;
  const billingControl = !state.billingEditable ? (
    <Text textRole="footnote" className="text-foreground-muted">
      {choiceLabel[state.billing.billing]}
    </Text>
  ) : disabled ? (
    <ControlPill
      variant="pill"
      label={choiceLabel[state.billingChoice]}
      accessibilityLabel={billingLabel}
      disabled
    />
  ) : (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={billingLabel}
      title={billingLabel}
      actions={PROVIDER_BILLING_CHOICES.map((choice) => ({
        id: choice,
        title: choiceLabel[choice],
        state: choice === state.billingChoice ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => {
        if (disabled) return;
        const choice = nativeEvent.event as ProviderBillingChoice;
        if (PROVIDER_BILLING_CHOICES.includes(choice)) {
          applyUpdate((current) => withAccountBilling(current, provider.driver, choice));
        }
      }}
    >
      <ControlPill
        variant="pill"
        label={choiceLabel[state.billingChoice]}
        accessibilityLabel={billingLabel}
      />
    </Menu>
  );

  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {gt`Billing and routing`}
      </Text>
      <AccountSettingRow
        title={gt`Billing`}
        description={
          state.billing.source === "detected"
            ? gt`Read from this account's sign-in.`
            : gt`The sign-in does not say how this account is billed. Choose API if it charges per use, so automated work asks first.`
        }
        control={billingControl}
      />
      {state.showAutomatedSpending ? (
        <AccountSettingRow
          title={gt`Automated spending`}
          description={gt`Agents, delegated tasks, workflows and scheduled tasks can use this account only while this is on. You can always pick it yourself. T3 Code cannot cap spending: costs are estimated after the fact, so set a limit in the provider's billing console.`}
          control={
            <ThemedSwitch
              value={state.apiSpendingAuthorized}
              disabled={disabled}
              accessibilityLabel={gt`Allow automated spending on ${{ account: displayName }}`}
              onValueChange={updateSpending}
            />
          }
        />
      ) : null}
      <AccountSettingRow
        title={gt`Automatic routing`}
        description={gt`Lets automatic routing choose this account once it is available. It does not allow API spending.`}
        control={
          <ThemedSwitch
            value={state.autoRouting}
            disabled={disabled}
            accessibilityLabel={gt`Automatic routing for ${{ account: displayName }}`}
            onValueChange={(checked) =>
              applyUpdate((current) => withAccountAutoRouting(current, provider.driver, checked))
            }
          />
        }
      />
      <AccountSettingRow
        title={gt`Priority`}
        description={gt`Lower numbers are tried first. Leave empty to rank after accounts with a priority.`}
        control={
          <TextInput
            accessibilityLabel={gt`Priority for ${{ account: displayName }}`}
            className="w-20 rounded-lg border border-border-subtle px-3 py-2 text-right text-base text-foreground"
            placeholderTextColorClassName="accent-foreground-muted"
            placeholder={gt`None`}
            keyboardType="number-pad"
            returnKeyType="done"
            editable={!disabled}
            value={priorityValue}
            onChangeText={(text) => setPriorityDraft({ base: state.routingPriorityText, text })}
            onEndEditing={commitPriority}
            onSubmitEditing={commitPriority}
          />
        }
      />
      <AccountSettingRow
        title={gt`Last used`}
        control={
          <Text textRole="footnote" className="text-foreground-muted">
            {lastUsedLabel}
          </Text>
        }
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
