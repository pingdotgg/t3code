import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  canManageProviderAccount,
  classifyProviderEnvironmentAccess,
  describeProviderInstance,
  isProviderSwitchFixed,
  type ProviderInstanceDescription,
  providerEnvironmentUnavailableText,
  providerInstanceRemovalPrompt,
  readCodexSetupMode,
  resolveRemoteOperateAccess,
  selectedProjectIds,
  withCodexSetupMode,
  withProviderAccentColor,
  withProviderDisplayName,
  withProviderEnabled,
} from "@t3tools/client-runtime/provider-instance-settings";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { groupIconColorLabels } from "@t3tools/client-runtime/thread-group-editor";
import { type EnvironmentId, ProjectIconColor, type ProviderInstanceId } from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  ProviderConfigRows,
  ProviderEnvironmentFieldRows,
  ProviderEnvironmentSection,
  ProviderValueRow,
} from "./ProviderFields";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage } from "./settings-navigation";
import { ProviderAccount } from "./SettingsProviderAccountsRouteScreen";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor";

const HEX_COLOR = /^#[\da-f]{6}$/i;

export function SettingsProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  if (!environment) {
    return (
      <ProviderPage title={gt`Provider`}>
        <Notice
          title={gt`Device unavailable`}
          description={gt`This environment is no longer saved on this device.`}
        />
      </ProviderPage>
    );
  }
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: AsyncResult.getOrElse(session, () => null),
      isPending: session.waiting,
      hasError: session._tag === "Failure",
    }),
  });
  if (
    (access.kind !== "editable" && access.kind !== "read-only") ||
    environment.serverConfig === null
  ) {
    const { title, description, error } = providerEnvironmentUnavailableText(
      access.kind === "editable" || access.kind === "read-only"
        ? { kind: "loading", reason: "config" }
        : access,
      environment,
      m,
    );
    return (
      <ProviderPage title={gt`Provider`}>
        <Notice title={title} description={description} error={error} />
      </ProviderPage>
    );
  }
  return (
    <ProviderDetail
      key={`${environmentId}:${instanceId}`}
      environment={{ ...environment, serverConfig: environment.serverConfig }}
      instanceId={instanceId}
      readOnly={access.kind === "read-only"}
    />
  );
}

function ProviderPage(props: { readonly title: string; readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Notice(props: {
  readonly title: string;
  readonly description: string;
  readonly error?: string | null;
}) {
  return (
    <View className="gap-1 px-2">
      <Text className="text-base text-foreground">{props.title}</Text>
      <Text className="text-sm text-foreground-muted">{props.description}</Text>
      {props.error ? (
        <Text selectable className="text-sm text-foreground-muted">
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

function ProviderDetail(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const { environment, instanceId, readOnly } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectIds = selectedProjectIds(
    projectGroups,
    selectedProjectKey,
    environment.environmentId,
  );
  const { row, providers, pending, save, remove, canSetProjectEnabled, setProjectEnabled } =
    useProviderInstanceEditor(environment, instanceId, projectIds);
  if (!row) {
    return (
      <ProviderPage title={gt`Provider`}>
        <Text className="px-2 text-foreground-muted">
          {gt`This provider instance is no longer available on this device.`}
        </Text>
      </ProviderPage>
    );
  }
  const description = describeProviderInstance(
    { config: environment.serverConfig, providers, row, projectIds },
    m,
  );
  const { instance, name, provider } = description;
  const { projectScoped, projectDenial } = description.enablement;
  // Everything but the switch belongs to the environment, so a selected project locks it.
  const disabled = readOnly || pending || projectScoped;
  const fields = { environment, description, disabled, onSave: save };
  const managedCodex = row.driver === "codex" && readCodexSetupMode(instance.config) === "managed";

  const confirmRemoval = () => {
    const { question, consequence } = providerInstanceRemovalPrompt(row, m);
    void Dialog.confirm({
      title: question,
      message: consequence,
      confirmText: row.isDefault
        ? gt({ context: "verb, restore the default settings" })`Reset`
        : gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void remove().then((removed) => {
          if (removed && !row.isDefault && navigation.isFocused()) {
            leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsProviderAccounts");
          }
        });
      },
    });
  };

  return (
    <ProviderPage title={name}>
      {readOnly ? (
        <Notice
          title={gt`Limited permissions`}
          description={gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`}
        />
      ) : null}
      <SettingsSection title={environment.label}>
        <ListRowLayout
          label={gt`Status`}
          description={[description.summary.headline, description.summary.detail]
            .filter(Boolean)
            .join(" · ")}
          detail={description.versionLabel ?? undefined}
        />
        <EnabledRows
          description={description}
          projectLabel={project?.label}
          disabled={
            pending ||
            (projectScoped ? projectDenial !== undefined || !canSetProjectEnabled : readOnly)
          }
          onChange={(enabled) =>
            projectScoped
              ? setProjectEnabled(enabled)
              : void save(withProviderEnabled(instance, enabled))
          }
          onReset={() => setProjectEnabled(undefined)}
        />
      </SettingsSection>
      {projectScoped ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`The settings below apply to the whole environment. Select All projects to change them.`}
        </Text>
      ) : null}
      <SettingsSection title={gt`Appearance`}>
        <ProviderValueRow
          environment={environment}
          label={gt`Display name`}
          placeholder={description.definition?.label ?? gt`Instance label`}
          saved={instance.displayName}
          disabled={disabled}
          onSave={(value) => save(withProviderDisplayName(instance, String(value)))}
        />
        <AccentColorRows
          environment={environment}
          value={normalizeProviderAccentColor(instance.accentColor)}
          disabled={disabled}
          onChange={(color) => save(withProviderAccentColor(instance, color))}
        />
      </SettingsSection>
      {!readOnly && provider && canManageProviderAccount(provider) ? (
        <SettingsSection title={gt`Account`}>
          <ProviderAccount environment={environment} provider={provider} divider={false} />
        </SettingsSection>
      ) : null}
      {description.environmentFields.length > 0 ? (
        <SettingsSection title={gt`Setup`}>
          <ProviderEnvironmentFieldRows {...fields} />
        </SettingsSection>
      ) : null}
      {managedCodex ? (
        <SettingsSection
          title={gt`Runtime`}
          footer={gt`T3 Code manages this Codex runtime. Use the existing CLI to set its path and home folder yourself.`}
        >
          <ListActionRow
            label={gt`Use existing CLI`}
            disabled={disabled}
            onPress={() => void save(withCodexSetupMode(instance, "existing"))}
          />
        </SettingsSection>
      ) : description.definition === undefined ? (
        <SettingsSection title={gt`Runtime`}>
          <ListRowLayout
            label={gt`Driver`}
            description={
              (row.driver === "grok" ? provider?.unavailableReason : undefined) ??
              gt`This instance uses ${{ driver: String(row.driver) }}, which is not available in this build. Its configuration is preserved.`
            }
          />
        </SettingsSection>
      ) : description.configFields.length > 0 ? (
        <SettingsSection title={gt`Runtime`}>
          <ProviderConfigRows {...fields} />
        </SettingsSection>
      ) : null}
      <ProviderEnvironmentSection {...fields} />
      {row.isDefault && row.explicitInstance === undefined ? null : (
        <SettingsSection footer={description.removalDenial}>
          <ListActionRow
            icon={row.isDefault ? "arrow.uturn.backward" : "trash"}
            tone="danger"
            label={row.isDefault ? gt`Reset to defaults` : gt`Delete provider`}
            disabled={disabled || description.removalDenial !== undefined}
            onPress={confirmRemoval}
          />
        </SettingsSection>
      )}
    </ProviderPage>
  );
}

function EnabledRows(props: {
  readonly description: ProviderInstanceDescription;
  readonly projectLabel: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (enabled: boolean) => void;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const { enablement, enablementNote, enableDenial, row } = props.description;
  const { enabled, mixed, overridden, projectScoped } = enablement;
  const denied = !enabled && enableDenial !== undefined;
  return (
    <>
      <SettingsSwitchRow
        label={gt({ context: "setting state" })`Enabled`}
        subtitle={
          denied
            ? enableDenial
            : enablementNote !== undefined
              ? enablementNote
              : projectScoped && props.projectLabel !== undefined
                ? gt`Changes apply only to ${{ project: props.projectLabel }}.`
                : undefined
        }
        value={mixed ? null : enabled}
        disabled={props.disabled || denied || isProviderSwitchFixed(row.driver)}
        onValueChange={props.onChange}
      />
      {overridden ? (
        <ListActionRow
          icon="arrow.uturn.backward"
          label={gt`Reset to the device setting`}
          detail={
            enablement.deviceEnabled
              ? gt({ context: "setting state" })`On`
              : gt({ context: "setting state" })`Off`
          }
          disabled={props.disabled}
          onPress={props.onReset}
        />
      ) : null}
    </>
  );
}

function AccentColorRows(props: {
  readonly environment: SettingsTarget;
  readonly value: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (color: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const selected = props.value?.toLowerCase();
  return (
    <>
      <View className="gap-1 px-4 pt-3">
        <Text textRole="body" className="text-foreground">
          <T>Accent color</T>
        </Text>
        <View className="-mx-1.5 flex-row flex-wrap">
          {ProjectIconColor.literals.map((name) => {
            const color = PROJECT_ICON_COLORS[name];
            return (
              <Pressable
                key={name}
                accessibilityRole="button"
                accessibilityLabel={m(groupIconColorLabels[name])}
                accessibilityState={{ selected: selected === color, disabled: props.disabled }}
                disabled={props.disabled}
                className={
                  props.disabled
                    ? "size-[44px] items-center justify-center opacity-45"
                    : "size-[44px] items-center justify-center"
                }
                onPress={() => void props.onChange(color)}
              >
                <View
                  className="size-8 items-center justify-center rounded-full"
                  style={{ borderColor: color, borderWidth: selected === color ? 2 : 0 }}
                >
                  <View className="size-6 rounded-full" style={{ backgroundColor: color }} />
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>
      <ProviderValueRow
        environment={props.environment}
        label={gt`Custom hex accent color`}
        placeholder="#2563eb"
        saved={props.value}
        accepts={(value) => HEX_COLOR.test(value.trim())}
        disabled={props.disabled}
        onSave={(value) => props.onChange(String(value))}
      />
      {props.value === undefined ? null : (
        <ListActionRow
          icon="xmark"
          label={gt`Clear color`}
          disabled={props.disabled}
          onPress={() => void props.onChange("")}
        />
      )}
    </>
  );
}
