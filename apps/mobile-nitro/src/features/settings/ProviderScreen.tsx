import { useAtomValue } from "@effect/atom-react";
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
import { ProjectIconColor, type ProviderInstanceId } from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { type SettingsTarget, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  ProviderConfigRows,
  ProviderEnvironmentFieldRows,
  ProviderEnvironmentSection,
  ProviderValueRow,
} from "./ProviderFields.tsx";
import { ProviderAccount } from "./ProvidersScreen.tsx";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor.ts";

const HEX_COLOR = /^#[\da-f]{6}$/i;

export function ProviderScreen() {
  const { environmentId, instanceId } = useRoute().params as SettingsRoutes["Provider"];
  const m = useMessages();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  if (presentation === null) {
    return (
      <ProviderPage>
        <TextBlock
          title={m(msg("Device unavailable"))}
          lines={[m(msg("This environment is no longer saved on this device."))]}
        />
      </ProviderPage>
    );
  }
  const { connection, serverConfig } = presentation;
  const label = presentation.entry.target.label;
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: connection.phase,
    hasServerConfig: serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: AsyncResult.getOrElse(session, () => null),
      isPending: session.waiting,
      hasError: session._tag === "Failure",
    }),
  });
  if ((access.kind !== "editable" && access.kind !== "read-only") || serverConfig === null) {
    const { title, description, error } = providerEnvironmentUnavailableText(
      access.kind === "editable" || access.kind === "read-only"
        ? { kind: "loading", reason: "config" }
        : access,
      { label, connection },
      m,
    );
    return (
      <ProviderPage>
        <TextBlock title={title} lines={[description, error]} />
      </ProviderPage>
    );
  }
  return (
    <ProviderDetail
      key={`${environmentId}:${instanceId}`}
      environment={{ environmentId, label, connection, serverConfig }}
      instanceId={instanceId}
      readOnly={access.kind === "read-only"}
    />
  );
}

function ProviderPage(props: { readonly title?: string; readonly children: ReactNode }) {
  const m = useMessages();
  const title =
    props.title ?? m(msg({ context: "settings page of one coding agent provider" })`Provider`);
  return (
    <>
      <NavigationBar itemStyle="standard" title={{ text: title }} />
      <SettingsPage lazy>{props.children}</SettingsPage>
    </>
  );
}

function ProviderDetail(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const { environment, instanceId, readOnly } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { projectGroups, selectedProjectKey } = useSettingsScopeFilter();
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
      <ProviderPage>
        <Note>{m(msg("This provider instance is no longer available on this device."))}</Note>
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

  const confirmRemoval = async () => {
    const { question, consequence } = providerInstanceRemovalPrompt(row, m);
    const confirmed = await confirm({
      title: question,
      message: consequence,
      confirmText: row.isDefault
        ? m(msg({ context: "verb, restore the default settings" })`Reset`)
        : m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed || !(await remove())) return;
    if (!row.isDefault && navigation.isFocused()) navigation.goBack();
  };

  return (
    <ProviderPage title={name}>
      {readOnly ? (
        <Note>
          {m(
            msg`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`,
          )}
        </Note>
      ) : null}
      <GroupedSection title={environment.label}>
        <TextBlock
          title={m(msg("Status"))}
          lines={[
            [description.summary.headline, description.summary.detail].filter(Boolean).join(" · "),
            description.versionLabel,
          ]}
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
      </GroupedSection>
      {projectScoped ? (
        <Note>
          {m(
            msg(
              "The settings below apply to the whole environment. Select All projects to change them.",
            ),
          )}
        </Note>
      ) : null}
      <GroupedSection title={m(msg("Appearance"))}>
        <ProviderValueRow
          environment={environment}
          label={m(msg("Display name"))}
          placeholder={description.definition?.label ?? m(msg("Instance label"))}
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
      </GroupedSection>
      {!readOnly && provider && canManageProviderAccount(provider) ? (
        <GroupedSection title={m(msg("Account"))}>
          <ProviderAccount
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            provider={provider}
          />
        </GroupedSection>
      ) : null}
      {description.environmentFields.length > 0 ? (
        <GroupedSection title={m(msg("Setup"))}>
          <ProviderEnvironmentFieldRows {...fields} />
        </GroupedSection>
      ) : null}
      {managedCodex ? (
        <GroupedSection
          title={m(msg("Runtime"))}
          footer={m(
            msg(
              "T3 Code manages this Codex runtime. Use the existing CLI to set its path and home folder yourself.",
            ),
          )}
        >
          <ActionRow
            icon="terminal"
            title={m(msg("Use existing CLI"))}
            disabled={disabled}
            onPress={() => void save(withCodexSetupMode(instance, "existing"))}
          />
        </GroupedSection>
      ) : description.definition === undefined ? (
        <GroupedSection title={m(msg("Runtime"))}>
          <TextBlock
            title={m(msg("Driver"))}
            lines={[
              (row.driver === "grok" ? provider?.unavailableReason : undefined) ??
                m(
                  msg`This instance uses ${{ driver: String(row.driver) }}, which is not available in this build. Its configuration is preserved.`,
                ),
            ]}
          />
        </GroupedSection>
      ) : description.configFields.length > 0 ? (
        <GroupedSection title={m(msg("Runtime"))}>
          <ProviderConfigRows {...fields} />
        </GroupedSection>
      ) : null}
      <ProviderEnvironmentSection {...fields} />
      {row.isDefault && row.explicitInstance === undefined ? null : (
        <RemovalSection
          isDefault={row.isDefault}
          denial={description.removalDenial}
          disabled={disabled}
          onPress={() => void confirmRemoval()}
        />
      )}
    </ProviderPage>
  );
}

function RemovalSection(props: {
  readonly isDefault: boolean;
  readonly denial: string | undefined;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <GroupedSection {...(props.denial === undefined ? {} : { footer: props.denial })}>
      <GroupedRow
        icon={props.isDefault ? "arrow.uturn.backward" : "trash"}
        title={props.isDefault ? m(msg("Reset to defaults")) : m(msg("Delete provider"))}
        tint={theme.danger}
        disabled={props.disabled || props.denial !== undefined}
        onPress={props.onPress}
      />
    </GroupedSection>
  );
}

function EnabledRows(props: {
  readonly description: ProviderInstanceDescription;
  readonly projectLabel: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (enabled: boolean) => void;
  readonly onReset: () => void;
}) {
  const m = useMessages();
  const { enablement, enablementNote, enableDenial, row } = props.description;
  const { enabled, overridden, projectScoped } = enablement;
  const denied = !enabled && enableDenial !== undefined;
  const help = denied
    ? enableDenial
    : enablementNote !== undefined
      ? enablementNote
      : projectScoped && props.projectLabel !== undefined
        ? m(msg`Changes apply only to ${{ project: props.projectLabel }}.`)
        : undefined;
  return (
    <>
      <ToggleRow
        title={m(msg({ context: "setting state" })`Enabled`)}
        {...(help === undefined ? {} : { description: help })}
        value={enabled}
        disabled={props.disabled || denied || isProviderSwitchFixed(row.driver)}
        onChange={props.onChange}
      />
      {!overridden ? null : (
        <GroupedRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset to the device setting"))}
          detail={
            enablement.deviceEnabled
              ? m(msg({ context: "setting state" })`On`)
              : m(msg({ context: "setting state" })`Off`)
          }
          disabled={props.disabled}
          onPress={props.onReset}
        />
      )}
    </>
  );
}

function AccentColorRows(props: {
  readonly environment: SettingsTarget;
  readonly value: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (color: string) => Promise<boolean>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const current = props.value?.toLowerCase();
  return (
    <>
      <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 10 }}>
        <Text fontSize={17} color={props.disabled ? theme.tertiary : theme.foreground}>
          {m(msg("Accent color"))}
        </Text>
        <View
          layout={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -6, marginRight: -6 }}
          style={{ opacity: props.disabled ? 0.45 : 1 }}
        >
          {ProjectIconColor.literals.map((name) => {
            const color = PROJECT_ICON_COLORS[name];
            const selected = current === color;
            const title = m(groupIconColorLabels[name]);
            return (
              <View
                key={name}
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <View
                  layout={{
                    width: 32,
                    height: 32,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: selected ? 2 : 0,
                  }}
                  style={{ borderColor: color, cornerRadius: 16 }}
                >
                  <View
                    layout={{ width: 24, height: 24 }}
                    style={{ background: color, cornerRadius: 12 }}
                  />
                </View>
                {props.disabled ? null : (
                  <MenuOverlay
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => void props.onChange(color)}
                    accessibilityTitle={
                      selected
                        ? m(msg`${{ title }} (selected)`)
                        : m(msg`${{ title }} (not selected)`)
                    }
                  />
                )}
              </View>
            );
          })}
        </View>
      </View>
      <ProviderValueRow
        environment={props.environment}
        label={m(msg("Custom hex accent color"))}
        placeholder="#2563eb"
        saved={props.value}
        accepts={(value) => HEX_COLOR.test(value.trim())}
        disabled={props.disabled}
        onSave={(value) => props.onChange(String(value))}
      />
      {props.value === undefined ? null : (
        <ActionRow
          icon="xmark"
          title={m(msg("Clear color"))}
          disabled={props.disabled}
          onPress={() => void props.onChange("")}
        />
      )}
    </>
  );
}
