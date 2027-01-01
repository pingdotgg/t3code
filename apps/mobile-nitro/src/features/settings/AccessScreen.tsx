import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  type AccessClientRow,
  accessColumns,
  type AccessEnvironment,
  emptyAccessNote,
  hiddenAccessNote,
  offlineAccessNote,
  pairingLinksDeniedNote,
  otherClientsScope,
  otherClientsTargets,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { PermissionTable } from "./PermissionTable.tsx";
import { AccessSettingsSection } from "./AccessSettings.tsx";
import { SharedSnapshots } from "./SharedSnapshots.tsx";
import {
  CLIENT_ICONS,
  confirmRevokeOthers,
  refreshAccess,
  reviewAccessRequest,
  useAccessClients,
} from "./accessClients.ts";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { SharedThreadsSection } from "./SharedThreadsSection.tsx";

/** Settings → Sharing & access: who can reach the environments the Settings filter shows. */
export function AccessScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { availableTargets } = useSettingsScopeFilter();
  const access = useAccessClients();
  const { environments } = access;
  const online = environments.filter((environment) => environment.online);
  const summary = permissionsSummary(online);
  const offline = offlineAccessNote(environments);
  return (
    <AccessPage title={m(msg("Sharing & access"))} filtered>
      {online.length === 0 ? (
        <Note>
          {environments.length === 1 && offline !== null
            ? m(offline)
            : availableTargets.length === 0
              ? m(msg("No connected environments."))
              : m(msg("Use the filter above to select a connected environment."))}
        </Note>
      ) : (
        <>
          <UnreadAccess environments={environments} />
          <Clients {...access} />
          <SharedThreadsSection environments={environments} />
          <AccessSettingsSection environments={online}>
            <MatrixListRow
              leading={<Icon name="person.crop.circle" size={22} color={theme.icon} />}
              title={m(msg("Your permissions"))}
              {...(summary === null ? {} : { value: m(summary) })}
              chevron
              onPress={() => navigation.push("AccessPermissions")}
            />
          </AccessSettingsSection>
          <RevokeOthers environments={environments} deviceKey={access.deviceKey} />
        </>
      )}
      <SharedSnapshots />
    </AccessPage>
  );
}

/** What this phone's own session may do on each environment in view. */
export function AccessPermissionsScreen() {
  const m = useMessages();
  const { availableTargets } = useSettingsScopeFilter();
  const online = useAccessClients().environments.filter((environment) => environment.online);
  return (
    <AccessPage title={m(msg("Your permissions"))} filtered>
      {online.length === 0 ? (
        <Note>
          {availableTargets.length === 0
            ? m(msg("No connected environments."))
            : m(msg("Use the filter above to select a connected environment."))}
        </Note>
      ) : (
        <PermissionTable environments={online} />
      )}
    </AccessPage>
  );
}

export function AccessPage(props: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  /** Shows the settings filter's environments, for a page that it narrows. */
  readonly filtered?: boolean;
  readonly children: ReactNode;
}) {
  const { title, subtitle } = props;
  return (
    <View layout={{ flex: 1 }}>
      {props.filtered === true ? (
        <SettingsFilterBar title={title} projects={false} />
      ) : (
        <NavigationBar
          itemStyle="standard"
          title={{ text: title, ...(subtitle === undefined ? {} : { subtitle }) }}
        />
      )}
      <SettingsPage>{props.children}</SettingsPage>
    </View>
  );
}

export function MachineIcon(props: { readonly environment: Pick<AccessEnvironment, "machine"> }) {
  const theme = useTheme();
  return (
    <Icon name={MACHINE_SYMBOLS[props.environment.machine]} size={22} color={theme.iconMuted} />
  );
}

function Clients({ environments, rows }: ReturnType<typeof useAccessClients>) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const hidden = hiddenAccessNote(environments);
  const empty = rows.length > 0 ? null : emptyAccessNote(environments);
  const footer = [empty === null ? hidden : null, pairingLinksDeniedNote(environments)].flatMap(
    (note) => (note === null ? [] : [m(note)]),
  );
  return (
    <EnvironmentMatrix
      title={m(msg("Clients"))}
      rows={rows}
      environments={accessColumns(environments)}
      renderIcon={(row: AccessClientRow) => (
        <Icon
          name={
            row.machine !== null
              ? MACHINE_SYMBOLS[row.machine]
              : row.kind === "link"
                ? "link"
                : CLIENT_ICONS[row.deviceType]
          }
          size={22}
          color={theme.iconMuted}
        />
      )}
      note={(row) => row.note}
      onOpen={(row) =>
        row.kind === "request"
          ? reviewAccessRequest(row)
          : navigation.push("AccessClient", { clientKey: row.key })
      }
      {...(footer.length === 0 ? {} : { footer: footer.join("\n") })}
    >
      {empty === null ? null : <MatrixListRow key="empty" dimmed title={m(empty)} />}
      <NewPairingLink
        key="new"
        environments={environments.filter(({ online, canCreateLink }) => online && canCreateLink)}
      />
    </EnvironmentMatrix>
  );
}

/** Asks which environment the link is for, unless there is only one. */
function NewPairingLink(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const title = m(msg("New pairing link"));
  const open = (environmentId: EnvironmentId) => navigation.push("PairingLink", { environmentId });
  const [first, ...rest] = props.environments;
  if (first === undefined) return null;
  return (
    <View>
      <ActionRow icon="plus" title={title} onPress={() => open(first.environmentId)} />
      {rest.length === 0 ? null : (
        <MenuOverlay
          accessibilityTitle={title}
          items={props.environments.map((environment) => ({
            id: environment.environmentId,
            title: environment.label,
            systemImage: MACHINE_SYMBOLS[environment.machine],
            group: "",
            on: false,
          }))}
          onSelect={(id) => {
            const picked = props.environments.find(({ environmentId }) => environmentId === id);
            if (picked) open(picked.environmentId);
          }}
        />
      )}
    </View>
  );
}

function RevokeOthers(props: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
  readonly deviceKey: string | null;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const targets = otherClientsTargets(props.environments, props.deviceKey);
  if (targets.length === 0 && !busy) return null;
  return (
    <GroupedSection>
      <MatrixListRow
        leading={<Icon name="xmark.circle" size={22} color={theme.danger} />}
        tone="danger"
        title={m(msg("Sign out all other clients"))}
        note={{
          tone: "muted",
          text: busy ? m(msg("Signing out…")) : m(otherClientsScope(targets)),
        }}
        oneLine
        disabled={busy}
        onPress={() => void confirmRevokeOthers(targets, setBusy)}
      />
    </GroupedSection>
  );
}

/** The environments whose clients couldn't be read; the reason and a retry are behind a tap. */
function UnreadAccess(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const m = useMessages();
  const unread = props.environments.filter(({ failure }) => failure !== null);
  if (unread.length === 0) return null;
  const title = m(msg("Couldn't check who has access"));
  const explain = async ({ environmentId, failure }: AccessEnvironment) => {
    const pressed = await showAlert(
      title,
      errorDisplayMessage(failure?.error, m) ?? m(msg("The environment request failed.")),
      [
        { title: m(msg("Close")), style: "cancel" },
        { title: m(msg("Try again")), style: "default" },
      ],
    );
    if (pressed === 1) refreshAccess(environmentId);
  };
  return (
    <GroupedSection separated>
      {unread.map((environment) => (
        <MatrixListRow
          key={environment.environmentId}
          leading={<MachineIcon environment={environment} />}
          title={environment.label}
          note={{ tone: "muted", text: environment.retrying ? m(msg("Checking…")) : title }}
          chevron
          disabled={environment.retrying}
          onPress={() => void explain(environment)}
        />
      ))}
    </GroupedSection>
  );
}
