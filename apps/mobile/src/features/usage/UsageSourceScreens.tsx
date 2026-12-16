import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  AuthProvidersManageScope,
  isManagedSettingPath,
  isSecretReference,
  ProviderInstanceId,
  UsageLimitSourceId,
  type EnvironmentId,
  type HttpUsageLimitSourceFormat,
  type ServerConfig,
  type ServerSettings,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import {
  ownHttpQuotaBinding,
  readHttpQuotaAccountBindings,
  remainingPercent,
  resolveHttpQuotaBindingAccounts,
  serializeHttpQuotaAccountBindings,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { httpQuotaAccountNotice } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useContext, useState } from "react";
import type { MenuAction } from "@react-native-menu/menu";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useNowMinuteMs } from "../../lib/clock";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";
import { environmentPresentations } from "../../state/presentation";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsAddButton } from "../settings/components/SettingsAddButton";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  DEFAULT_MEITUAN_OIDC_URL,
  DEFAULT_OPENAI_COSTS_URL,
  DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  buildUsageLimitSourceConfig,
  isHttpSourceUrl,
  parseMonthlyBudgetInput,
  sourceIdFromUrl,
} from "./usageSourceConfig";
import { collectUsageSourceGroups, type UsageSourceEntry } from "./usageSources";
import { refreshEnvironmentLimits } from "./usageLimitsRefresh";
import { resetLabels } from "./UsageLimitsSection";
import { UsageQuotaLogin } from "./UsageQuotaLogin";
import { usageWindowDisplayLabel } from "./usageWindowDisplayLabel";

const NO_PROVIDER_INSTANCE = "__none__";
const SOURCE_PROVIDER_INSTANCE = "__source__";

export type UsageSourceAccountParams = {
  environmentId: EnvironmentId;
  sourceId: string;
  accountId: string;
};

export type UsageSourceEditParams = {
  environmentId: EnvironmentId;
  sourceId?: string;
};

export function UsageSourceAccountScreen({ route }: StaticScreenProps<UsageSourceAccountParams>) {
  const t = useUiTranslation();
  const language = useUiLanguage();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const { environmentId, sourceId, accountId } = route.params;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ?? config?.settings;
  const sourceConfig = settings?.usageLimitSources[UsageLimitSourceId.make(sourceId)];
  const snapshot = config?.usageLimitSources?.find((source) => source.id === sourceId);
  const account = snapshot?.quotaAccounts?.find((candidate) => candidate.id === accountId);
  const canWriteSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canManageSettings = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const sourceLocked = isManagedSettingPath(config?.managedPolicy, `usageLimitSources.${sourceId}`);
  const canWrite = canWriteSettings && canManageSettings && !sourceLocked;
  const manualLoginSupported = config?.environment.capabilities.usageLimitManualLogin === true;
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const now = useNowMinuteMs();
  const title = sourceConfig?.label ?? snapshot?.label ?? t("Usage account");
  const missing = !sourceConfig && !snapshot;
  const notice = account ? httpQuotaAccountNotice(account, m) : null;

  return (
    <SettingsScreen title={title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {missing ? (
          <Text className="text-base text-foreground-muted">
            {t("This usage source was removed or is no longer reported on this environment.")}
          </Text>
        ) : (
          <>
            <View className="gap-1">
              <Text className="text-xl font-t3-bold text-foreground">
                {account?.label ?? t("Usage account")}
              </Text>
              <Text className="text-sm text-foreground-muted">
                {(sourceConfig?.label ?? snapshot?.label ?? t("Usage source")) +
                  (sourceConfig?.enabled === false ? ` · ${t("Off")}` : "")}
              </Text>
            </View>
            {account ? (
              <View className="gap-3 rounded-[24px] bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  {showUsed ? t("Usage") : t("Remaining usage")}
                </Text>
                {account.windows.length > 0 ? (
                  account.windows.map((window) => {
                    const remaining = remainingPercent(window);
                    const displayed = usageLimitDisplayPercent(remaining, showUsed);
                    const reset = resetLabels(window, now, m);
                    return (
                      <View key={window.id} className="gap-1.5">
                        <View className="flex-row items-baseline justify-between gap-3">
                          <Text className="shrink text-sm text-foreground">
                            {usageWindowDisplayLabel(window, language)}
                          </Text>
                          <Text className="text-sm font-t3-medium tabular-nums text-foreground">
                            {showUsed ? (
                              <T>
                                <Var>{displayed}</Var>% used
                              </T>
                            ) : (
                              t("{percent}% left", { percent: remaining })
                            )}
                          </Text>
                        </View>
                        <View className="h-1.5 overflow-hidden rounded-full bg-subtle">
                          <View
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${displayed}%` }}
                          />
                        </View>
                        {reset ? (
                          <Text className="text-xs text-foreground-muted">{reset.full}</Text>
                        ) : null}
                      </View>
                    );
                  })
                ) : (
                  <Text className="text-sm text-foreground-muted">
                    {notice ?? t("No usage has been reported yet.")}
                  </Text>
                )}
              </View>
            ) : (
              <Text className="text-base text-foreground-muted">
                {snapshot?.error ??
                  t("This account is not reporting usage right now. Open the source to check it.")}
              </Text>
            )}
            {notice && account && account.windows.length > 0 ? (
              <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
                {notice}
              </Text>
            ) : null}
            {snapshot?.error && account ? (
              <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
                {snapshot.error}
              </Text>
            ) : null}
            {snapshot && account ? (
              <ManualSignIn
                environmentId={environmentId}
                snapshot={snapshot}
                accountId={account.id}
                healthy={account.status !== "needs_auth" && account.error?.code !== "auth_required"}
                supported={manualLoginSupported}
                onFinished={() => {
                  void refreshEnvironmentLimits(registry, environmentId);
                }}
              />
            ) : null}
            {sourceConfig && canWrite ? (
              <View className="overflow-hidden rounded-[18px] bg-grouped-card">
                <ListRow
                  icon="gearshape"
                  label={t("Manage usage source")}
                  description={sourceConfig.url}
                  descriptionNumberOfLines={1}
                  onPress={() =>
                    navigation.navigate("SettingsUsageSourceEdit", {
                      environmentId,
                      sourceId,
                    })
                  }
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function ManualSignIn(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: NonNullable<ServerConfig["usageLimitSources"]>[number];
  readonly accountId: string;
  readonly healthy: boolean;
  readonly supported: boolean;
  readonly onFinished: () => void;
}) {
  const { environmentId, snapshot, accountId, healthy, supported, onFinished } = props;
  const account = snapshot.quotaAccounts?.find((candidate) => candidate.id === accountId);
  if (!account) return null;
  const hasLogin = (snapshot.loginUrls?.length ?? 0) > 0;
  if (!hasLogin) return null;
  // A needs_auth account keeps the automatic sign-in that closes itself once usage returns.
  return (
    <UsageQuotaLogin
      environmentId={environmentId}
      source={snapshot}
      account={account}
      notice={null}
      manual={healthy && supported}
      onFinished={onFinished}
      title={null}
    />
  );
}

export function UsageSourcesScreen() {
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const groups = collectUsageSourceGroups(presentations);
  return (
    <SettingsScreen title={t("Usage sources")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 p-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {groups.length === 0 ? (
          <Text className="py-12 text-center text-base text-foreground-muted">
            {t("Connect an environment to add usage sources.")}
          </Text>
        ) : (
          groups.map((group) => (
            <UsageSourcesEnvironmentSection
              key={group.environmentId}
              environmentId={group.environmentId}
              label={group.label}
              entries={group.entries}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function UsageSourcesEnvironmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entries: readonly UsageSourceEntry[];
}) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const { environmentId, label, entries } = props;
  const canWriteSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canManageSettings = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const policy = config?.managedPolicy;
  const locked = (id?: string) =>
    id === undefined
      ? policy?.lockedSettings.includes("usageLimitSources") === true
      : isManagedSettingPath(policy, `usageLimitSources.${id}`);
  const canWrite =
    canWriteSettings &&
    canManageSettings &&
    config?.environment.capabilities.usageLimitSources === true;
  return (
    <SettingsSection
      title={label}
      trailing={
        canWrite && !locked() ? (
          <SettingsAddButton
            accessibilityLabel={t("Add a usage source")}
            onPress={() => navigation.navigate("SettingsUsageSourceEdit", { environmentId })}
          />
        ) : null
      }
    >
      {entries.length === 0 ? (
        <Text className="px-4 py-4 text-sm text-foreground-muted">{t("No usage sources yet")}</Text>
      ) : (
        entries.map((entry) => (
          <ListRow
            key={entry.id}
            icon="chart.bar"
            label={entry.source.label ?? entry.id}
            labelNumberOfLines={1}
            description={`${entry.source.enabled ? t("On") : t("Off")} · ${
              entry.source.format === "openaiCosts"
                ? t("OpenAI Costs (Codex API)")
                : entry.source.format === "meituanOidc"
                  ? t("Meituan personal quota")
                  : t("HTTP quota endpoint")
            }`}
            descriptionNumberOfLines={2}
            detail={entry.snapshot?.error}
            disabled={!canWrite || locked(entry.id)}
            onPress={() =>
              navigation.navigate("SettingsUsageSourceEdit", {
                environmentId,
                sourceId: entry.id,
              })
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

export function UsageSourceEditScreen({ route }: StaticScreenProps<UsageSourceEditParams>) {
  const t = useUiTranslation();
  const { environmentId, sourceId } = route.params;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ?? config?.settings;
  const canWriteSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canManageSettings = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const policy = config?.managedPolicy;
  const locked =
    sourceId === undefined
      ? policy?.lockedSettings.includes("usageLimitSources") === true
      : isManagedSettingPath(policy, `usageLimitSources.${sourceId}`);
  // A policy-locked source stays readable but the editor must not offer a submit.
  const canWrite = canWriteSettings && canManageSettings && !locked;
  const supported = config?.environment.capabilities.usageLimitSources === true;
  const exists =
    sourceId === undefined ||
    settings?.usageLimitSources[UsageLimitSourceId.make(sourceId)] !== undefined;
  if (!settings || !supported || !exists) {
    return (
      <SettingsScreen title={t("Usage source")}>
        <Text className="p-4 text-foreground-muted">
          {supported
            ? t("This usage source is no longer available on the environment.")
            : t("Not available on this environment")}
        </Text>
      </SettingsScreen>
    );
  }
  return (
    <SourceEditor
      key={`${environmentId}:${sourceId ?? "new"}`}
      environmentId={environmentId}
      sourceId={sourceId}
      config={config}
      settings={settings}
      canWrite={canWrite}
    />
  );
}

function SourceEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: string | undefined;
  readonly config: ServerConfig | null;
  readonly settings: ServerSettings;
  readonly canWrite: boolean;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const { environmentId, sourceId, config, settings, canWrite } = props;
  const original =
    sourceId === undefined
      ? undefined
      : settings.usageLimitSources[UsageLimitSourceId.make(sourceId)];
  const showMeituanQuotaOption =
    settings.meituanIntegrationEnabled === true || original?.format === "meituanOidc";
  const [format, setFormat] = useState<HttpUsageLimitSourceFormat>(
    original?.format === "openaiCosts"
      ? "openaiCosts"
      : original?.format === "meituanOidc"
        ? "meituanOidc"
        : "quota",
  );
  const [label, setLabel] = useState(original?.label ?? "");
  const [url, setUrl] = useState(original?.url ?? "");
  const [keyDraft, setKeyDraft] = useState("");
  const [budgetText, setBudgetText] = useState(
    original?.monthlyBudgetUsd !== undefined
      ? String(original.monthlyBudgetUsd)
      : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  );
  const [providerInstanceId, setProviderInstanceId] = useState<string>(
    original?.providerInstanceId ? String(original.providerInstanceId) : NO_PROVIDER_INSTANCE,
  );
  const [accountBindings, setAccountBindings] = useState<Record<string, ProviderInstanceId[]>>(() =>
    readHttpQuotaAccountBindings(original),
  );
  const [enabled, setEnabled] = useState(original?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const openAiCosts = format === "openaiCosts";
  const meituanOidc = format === "meituanOidc";
  const trimmedUrl = url.trim();
  const savedKey = original?.managementKey;
  const hasSavedKey =
    savedKey !== undefined && (isSecretReference(savedKey) || savedKey.length > 0);
  const managementKey: SettingsSecretValue =
    keyDraft.trim() === "" && hasSavedKey && savedKey !== undefined ? savedKey : keyDraft.trim();
  const parsedBudget = parseMonthlyBudgetInput(budgetText);
  const canSave = meituanOidc
    ? true
    : isHttpSourceUrl(trimmedUrl) &&
      (openAiCosts ? managementKey !== "" && parsedBudget !== null : true);

  const instanceLabels = new Map<string, string>();
  for (const provider of config?.providers ?? []) {
    instanceLabels.set(
      String(provider.instanceId),
      provider.displayName?.trim() || String(provider.instanceId),
    );
  }
  for (const [id, instance] of Object.entries(settings.providerInstances ?? {})) {
    instanceLabels.set(id, instance.displayName?.trim() || instanceLabels.get(id) || id);
  }
  const instanceOptions = [...instanceLabels].map(([id, name]) => ({ id, name }));
  const sourceSnapshot = config?.usageLimitSources?.find((source) => source.id === sourceId);
  const canBind =
    !openAiCosts &&
    (original !== undefined || meituanOidc) &&
    config?.environment.capabilities.httpQuotaAccountBindings === true;
  const bindingAccounts = canBind
    ? resolveHttpQuotaBindingAccounts({
        quotaAccounts: sourceSnapshot?.quotaAccounts ?? [],
        bindings: accountBindings,
        savedSource: original,
        meituanOidc,
      })
    : [];
  const savedProviderInstance =
    providerInstanceId === NO_PROVIDER_INSTANCE
      ? null
      : (instanceOptions.find((option) => option.id === providerInstanceId)?.name ??
        providerInstanceId);

  const changeFormat = (next: HttpUsageLimitSourceFormat) => {
    setFormat(next);
    if (next === "openaiCosts") {
      if (!url.trim() || url.trim() === DEFAULT_MEITUAN_OIDC_URL) setUrl(DEFAULT_OPENAI_COSTS_URL);
      if (!budgetText.trim()) setBudgetText(DEFAULT_OPENAI_MONTHLY_BUDGET_USD);
    } else if (next === "meituanOidc") {
      if (!url.trim() || url.trim() === DEFAULT_OPENAI_COSTS_URL) setUrl(DEFAULT_MEITUAN_OIDC_URL);
    } else if (url.trim() === DEFAULT_OPENAI_COSTS_URL || url.trim() === DEFAULT_MEITUAN_OIDC_URL) {
      setUrl("");
    }
  };

  const save = async () => {
    if (!canSave || saving || !canWrite) return;
    setSaving(true);
    setError("");
    const effectiveUrl = meituanOidc ? trimmedUrl || DEFAULT_MEITUAN_OIDC_URL : trimmedUrl;
    const id =
      sourceId !== undefined
        ? UsageLimitSourceId.make(sourceId)
        : sourceIdFromUrl(effectiveUrl, settings.usageLimitSources, "http");
    const nextConfig = buildUsageLimitSourceConfig({
      ...(original ? { existing: original } : {}),
      format,
      label,
      url: effectiveUrl,
      managementKey: meituanOidc ? "" : managementKey,
      monthlyBudgetUsd: openAiCosts ? parsedBudget : null,
      providerInstanceId:
        openAiCosts && providerInstanceId !== NO_PROVIDER_INSTANCE
          ? ProviderInstanceId.make(providerInstanceId)
          : null,
      ...(canBind ? serializeHttpQuotaAccountBindings(accountBindings) : {}),
      enabled,
    });
    const result = await update({
      environmentId,
      input: { patch: { usageLimitSources: { [id]: nextConfig } } },
    });
    setSaving(false);
    if (result._tag === "Success") {
      navigation.goBack();
      return;
    }
    setError(formatEnvironmentQueryError(result.cause, m));
  };

  const field = (
    title: string,
    value: string,
    change: (value: string) => void,
    options: { readonly placeholder?: string; readonly secret?: boolean } = {},
  ) => (
    <View className="gap-1.5">
      <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
        {t(title)}
      </Text>
      {options.secret ? (
        <SecretTextInput
          accessibilityLabel={t(title)}
          value={value}
          onChangeText={change}
          onSubmitEditing={() => undefined}
          editable={!saving && canWrite}
          placeholder={t(options.placeholder ?? title)}
        />
      ) : (
        <AppTextInput
          accessibilityLabel={t(title)}
          value={value}
          onChangeText={change}
          editable={!saving && canWrite}
          placeholder={t(options.placeholder ?? title)}
          autoCapitalize="none"
          autoCorrect={false}
        />
      )}
    </View>
  );

  return (
    <SettingsScreen title={sourceId === undefined ? t("Add usage source") : t("Edit usage source")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        keyboardShouldPersistTaps="handled"
      >
        {!canWrite ? <Text className="text-sm text-foreground-muted">{t("Read-only")}</Text> : null}
        <View className="gap-4 rounded-[20px] bg-grouped-card p-4">
          <View className="gap-1.5">
            <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
              {t("Source type")}
            </Text>
            <SegmentedControl
              options={[
                { value: "quota", label: t("HTTP quota endpoint") },
                { value: "openaiCosts", label: t("OpenAI Costs (Codex API)") },
                ...(showMeituanQuotaOption
                  ? [{ value: "meituanOidc", label: t("Meituan personal quota") }]
                  : []),
              ]}
              selected={format}
              onSelect={(value) => {
                if (
                  !saving &&
                  canWrite &&
                  (value === "quota" ||
                    value === "openaiCosts" ||
                    (showMeituanQuotaOption && value === "meituanOidc"))
                ) {
                  changeFormat(value);
                }
              }}
            />
          </View>
          {meituanOidc ? (
            <Text className="px-1 text-xs text-foreground-muted">
              {t(
                "Reads CatPaw Console and FRIDAY personal quotas locally via Meituan OIDC with automatic renewal.",
              )}
            </Text>
          ) : (
            <>
              {field("Endpoint URL", url, setUrl, {
                placeholder: openAiCosts
                  ? DEFAULT_OPENAI_COSTS_URL
                  : "http://127.0.0.1:8082/v1/usage",
              })}
              {field(
                openAiCosts ? "Admin API key" : "Bearer token (optional)",
                keyDraft,
                setKeyDraft,
                {
                  placeholder: hasSavedKey
                    ? t("Stored credential")
                    : openAiCosts
                      ? "sk-admin-..."
                      : t("Bearer token (optional)"),
                  secret: true,
                },
              )}
            </>
          )}
          {openAiCosts ? (
            <>
              {field("Monthly budget (USD)", budgetText, setBudgetText, {
                placeholder: DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
              })}
              {instanceOptions.length > 0 ? (
                <View className="gap-1.5">
                  <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
                    {t("Provider instance (optional)")}
                  </Text>
                  <Menu
                    actions={[
                      { id: NO_PROVIDER_INSTANCE, title: t("None") },
                      ...instanceOptions.map((option) => ({
                        id: option.id,
                        title: option.name,
                      })),
                    ]}
                    onPressAction={({ nativeEvent }) => {
                      if (saving || !canWrite) return;
                      setProviderInstanceId(nativeEvent.event);
                    }}
                  >
                    <ControlPill
                      label={savedProviderInstance ?? t("None")}
                      variant="pill"
                      disabled={saving || !canWrite}
                      autoHeight
                      className="w-full"
                    />
                  </Menu>
                </View>
              ) : null}
            </>
          ) : null}
          {canBind && bindingAccounts.length > 0 ? (
            <View className="gap-3">
              <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
                {t("Account bindings")}
              </Text>
              {bindingAccounts.map((account) => {
                const accountId = account.id;
                const accountLabel = account.label;
                const binding = ownHttpQuotaBinding(accountBindings, accountId);
                const defaultLabels = account.defaultProviderInstanceIds.map(
                  (id) => instanceLabels.get(id) ?? String(id),
                );
                const displayLabel =
                  binding === undefined
                    ? defaultLabels.length > 0
                      ? `${t("Source default")} · ${defaultLabels.join(", ")}`
                      : t("Source default")
                    : binding.length === 0
                      ? t("None")
                      : binding.map((id) => instanceLabels.get(id) ?? String(id)).join(", ");
                const accountInstanceOptions = [
                  ...instanceOptions,
                  ...(binding ?? [])
                    .filter((id) => !instanceLabels.has(id))
                    .map((id) => ({ id: String(id), name: String(id) })),
                ];
                const actions: MenuAction[] = [
                  {
                    id: SOURCE_PROVIDER_INSTANCE,
                    title: t("Source default"),
                    state: binding === undefined ? "on" : "off",
                  },
                  {
                    id: NO_PROVIDER_INSTANCE,
                    title: t("None"),
                    state: binding !== undefined && binding.length === 0 ? "on" : "off",
                  },
                  ...accountInstanceOptions.map((option) => ({
                    id: option.id,
                    title: option.name,
                    state:
                      binding?.includes(ProviderInstanceId.make(option.id)) === true
                        ? ("on" as const)
                        : ("off" as const),
                  })),
                ];
                return (
                  <View key={accountId} className="gap-1.5">
                    <Text className="px-1 text-sm font-t3-medium text-foreground">
                      {accountLabel}
                    </Text>
                    <Menu
                      actions={actions}
                      accessibilityLabel={t("Provider for {account}", { account: accountLabel })}
                      onPressAction={({ nativeEvent }) => {
                        if (saving || !canWrite) return;
                        const next = nativeEvent.event;
                        if (next === SOURCE_PROVIDER_INSTANCE) {
                          setAccountBindings((current) => {
                            const copy = { ...current };
                            delete copy[accountId];
                            return copy;
                          });
                        } else if (next === NO_PROVIDER_INSTANCE) {
                          setAccountBindings((current) => ({ ...current, [accountId]: [] }));
                        } else {
                          const instanceId = ProviderInstanceId.make(next);
                          setAccountBindings((current) => {
                            const existing = ownHttpQuotaBinding(current, accountId) ?? [];
                            const updated = existing.includes(instanceId)
                              ? existing.filter((id) => id !== instanceId)
                              : [...existing, instanceId];
                            return { ...current, [accountId]: updated };
                          });
                        }
                      }}
                    >
                      <ControlPill
                        label={displayLabel}
                        variant="pill"
                        disabled={saving || !canWrite}
                        autoHeight
                        className="w-full"
                      />
                    </Menu>
                    {binding && binding.length > 0 ? (
                      <View className="flex-row flex-wrap gap-1.5 px-0.5">
                        {binding.map((instanceId) => {
                          const providerLabel =
                            instanceLabels.get(instanceId) ?? String(instanceId);
                          return (
                            <Chip
                              key={instanceId}
                              label={providerLabel}
                              trailingIcon="xmark"
                              disabled={saving || !canWrite}
                              accessibilityLabel={t("Remove {name}", {
                                name: `${providerLabel} · ${accountLabel}`,
                              })}
                              onPress={() =>
                                setAccountBindings((current) => ({
                                  ...current,
                                  [accountId]: (
                                    ownHttpQuotaBinding(current, accountId) ?? []
                                  ).filter((id) => id !== instanceId),
                                }))
                              }
                            />
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {field("Label (optional)", label, setLabel, {
            placeholder: openAiCosts
              ? t("Codex API")
              : meituanOidc
                ? t("Meituan personal quota")
                : t("Defaults to the source's host name"),
          })}
          <ListToggleRow
            label={t("Enabled")}
            value={enabled}
            disabled={saving || !canWrite}
            onValueChange={setEnabled}
          />
        </View>
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        {!canSave && canWrite ? (
          <Text className="text-sm text-foreground-muted">
            {gt`Enter a valid HTTP(S) URL and the fields this source type requires.`}
          </Text>
        ) : null}
        <View className="flex-row gap-2">
          <Button
            label={t("Cancel")}
            tone="secondary"
            stretch
            disabled={saving}
            onPress={() => navigation.goBack()}
          />
          <Button
            label={t("Save")}
            tone="primary"
            stretch
            disabled={!canSave || saving || !canWrite}
            loading={saving}
            onPress={() => void save()}
          />
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
