import {
  type AccessClientRow,
  accessColumns,
  type AccessEnvironment,
  emptyAccessNote,
  hiddenAccessNote,
  offlineAccessNote,
  pairingLinksDeniedNote,
  otherClientsTargets,
  permissionDetails,
  permissionRows,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import type { MatrixRow } from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ComponentProps, type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, showAlert } from "../../ui/uikit.ts";
import {
  CLIENT_ICONS,
  confirmRevokeOthers,
  refreshAccess,
  reviewAccessRequest,
  useAccessClients,
} from "./accessClients.ts";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";

/** Settings → Sharing & access: who can reach the environments the Settings filter shows. */
export function AccessScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { filters } = useSettingsEnvironmentMenu();
  const { availableTargets } = useSettingsScopeFilter();
  const access = useAccessClients();
  const { environments } = access;
  const online = environments.filter((environment) => environment.online);
  const summary = permissionsSummary(online);
  const offline = offlineAccessNote(environments);
  return (
    <AccessPage
      title={m(msg("Sharing & access"))}
      {...(environments.length === 1 && availableTargets.length > 1
        ? { subtitle: environments[0]!.label }
        : {})}
      {...(filters === null ? {} : { filters })}
    >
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
          <GroupedSection title={m(msg("Settings"))}>
            <GroupedRow
              icon="person.crop.circle"
              title={m(msg("Your permissions"))}
              {...(summary === null ? {} : { detail: m(summary) })}
              chevron
              onPress={() => navigation.push("AccessPermissions")}
            />
          </GroupedSection>
          <RevokeOthers environments={environments} deviceKey={access.deviceKey} />
        </>
      )}
    </AccessPage>
  );
}

/** What this phone's own session may do on each environment in view. */
export function AccessPermissionsScreen() {
  const m = useMessages();
  const { filters } = useSettingsEnvironmentMenu();
  const { availableTargets } = useSettingsScopeFilter();
  const online = useAccessClients().environments.filter((environment) => environment.online);
  return (
    <AccessPage title={m(msg("Your permissions"))} {...(filters === null ? {} : { filters })}>
      {online.length === 0 ? (
        <Note>
          {availableTargets.length === 0
            ? m(msg("No connected environments."))
            : m(msg("Use the filter above to select a connected environment."))}
        </Note>
      ) : (
        <EnvironmentMatrix
          rows={permissionRows(online, m)}
          environments={online}
          renderIcon={() => null}
          note={() => null}
          {...(online.length === 1
            ? {}
            : {
                onOpen: (row: MatrixRow) => alert(row.name, permissionDetails(row, online, m)),
              })}
        />
      )}
    </AccessPage>
  );
}

export function DisclosureIcon(props: { readonly open: boolean }) {
  const theme = useTheme();
  return <Icon name={props.open ? "chevron.up" : "chevron.down"} size={14} color={theme.chevron} />;
}

export function AccessPage(
  props: {
    readonly title: string;
    readonly subtitle?: string;
    readonly children: ReactNode;
  } & Pick<ComponentProps<typeof NavigationBar>, "filters">,
) {
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: props.title,
          ...(props.subtitle === undefined ? {} : { subtitle: props.subtitle }),
        }}
        {...(props.filters === undefined ? {} : { filters: props.filters })}
      />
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
          name={row.kind === "link" ? "link" : CLIENT_ICONS[row.deviceType]}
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
  const [busy, setBusy] = useState(false);
  const targets = otherClientsTargets(props.environments, props.deviceKey);
  if (targets.length === 0 && !busy) return null;
  return (
    <GroupedSection>
      <ActionRow
        icon="xmark.circle"
        destructive
        title={m(msg("Revoke others"))}
        busy={busy}
        busyTitle={m(msg("Revoking…"))}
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
