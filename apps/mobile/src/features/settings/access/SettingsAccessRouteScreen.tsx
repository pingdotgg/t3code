import { CommonActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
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
import { labelAddsAddress } from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffectEvent, useLayoutEffect, useState } from "react";
import { Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../../components/ui/AppSymbol";
import type { AppBarProps } from "../../../components/ui/AppBar.types";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { EnvironmentMatrix, MatrixListRow } from "../components/EnvironmentMatrix";
import { useSettingsEnvironmentMenu } from "../components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import { pushSettingsPage } from "../settings-navigation";
import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../../components/EnvironmentMachineSymbol";
import { PermissionTable } from "./PermissionTable";
import { AccessSettingsSection } from "./AccessSettings";
import {
  CLIENT_ICONS,
  confirmRevokeOthers,
  refreshAccess,
  reviewAccessRequest,
  useAccessClients,
} from "./accessClients";

/**
 * Settings → Sharing & access: who can reach the environments the Settings filter shows. `scope`
 * sets that filter when the page is opened for one environment, or for all of them.
 */
export function SettingsAccessRouteScreen({
  route,
}: StaticScreenProps<{ readonly scope?: EnvironmentId | "all" } | undefined>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const menu = useSettingsEnvironmentMenu({ projects: false });
  const { availableTargets, selectedTargets, selectAll, selectOnly } =
    useSettingsEnvironmentFilter();
  const access = useAccessClients();
  const { environments } = access;
  const scope = route.params?.scope;
  const applyScope = useEffectEvent((opened: EnvironmentId | "all") => {
    if (opened === "all") selectAll();
    else selectOnly(opened);
    // Unfolding mounts the page anew, which must not undo a later pick in the filter.
    navigation.dispatch(CommonActions.setParams({ scope: undefined }));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the link that opened the page sets the filter every Settings page shares
  useLayoutEffect(() => {
    if (scope !== undefined) applyScope(scope);
  }, [scope]);
  const online = environments.filter((environment) => environment.online);
  const summary = permissionsSummary(online);
  const offline = offlineAccessNote(environments);
  return (
    <AccessPage
      title={gt`Sharing & access`}
      subtitle={
        selectedTargets.length === 1 && availableTargets.length > 1
          ? (environments.find(
              ({ environmentId }) => environmentId === selectedTargets[0]!.environmentId,
            )?.label ?? selectedTargets[0]!.label)
          : null
      }
      menus={[menu]}
    >
      {online.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">
          {environments.length === 1 && offline !== null
            ? messages(offline)
            : availableTargets.length === 0
              ? gt`No connected environments.`
              : gt`Use the filter above to select a connected environment.`}
        </Text>
      ) : (
        <>
          <UnreadAccess environments={environments} />
          <Clients {...access} />
          <AccessSettingsSection environments={online}>
            <ListRow
              icon="person.crop.circle"
              label={gt`Your permissions`}
              {...(summary === null ? {} : { detail: messages(summary) })}
              onPress={() => pushSettingsPage(navigation, "SettingsAccessPermissions")}
            />
          </AccessSettingsSection>
          <RevokeOthers environments={environments} deviceKey={access.deviceKey} />
        </>
      )}
    </AccessPage>
  );
}

/** What this phone's own session may do on each environment in view. */
export function SettingsAccessPermissionsRouteScreen() {
  const gt = useGT();
  const menu = useSettingsEnvironmentMenu({ projects: false });
  const { availableTargets } = useSettingsEnvironmentFilter();
  const online = useAccessClients().environments.filter((environment) => environment.online);
  return (
    <AccessPage title={gt`Your permissions`} menus={[menu]}>
      {online.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">
          {availableTargets.length === 0
            ? gt`No connected environments.`
            : gt`Use the filter above to select a connected environment.`}
        </Text>
      ) : (
        <PermissionTable environments={online} />
      )}
    </AccessPage>
  );
}

export function AccessPage(
  props: Pick<AppBarProps, "title" | "subtitle" | "menus"> & { readonly children: ReactNode },
) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title} subtitle={props.subtitle} menus={props.menus}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Clients({ environments, rows }: ReturnType<typeof useAccessClients>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const hidden = hiddenAccessNote(environments);
  const empty = rows.length > 0 ? null : emptyAccessNote(environments);
  const footer = [empty === null ? hidden : null, pairingLinksDeniedNote(environments)].flatMap(
    (note) => (note === null ? [] : [messages(note)]),
  );
  return (
    <EnvironmentMatrix
      title={gt`Clients`}
      rows={rows}
      environments={accessColumns(environments)}
      renderIcon={(row: AccessClientRow) => (
        <SymbolView
          name={
            row.machine !== null
              ? ENVIRONMENT_MACHINE_SYMBOLS[row.machine]
              : row.kind === "link"
                ? "link"
                : CLIENT_ICONS[row.deviceType]
          }
          size={22}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      )}
      note={(row) => row.note}
      onOpen={(row) =>
        row.kind === "request"
          ? void reviewAccessRequest(row)
          : pushSettingsPage(navigation, "SettingsAccessClient", { clientKey: row.key })
      }
      {...(footer.length === 0 ? {} : { footer: footer.join("\n") })}
    >
      {empty === null ? null : (
        <Text textRole="body" className="px-4 py-3 text-foreground-muted">
          {messages(empty)}
        </Text>
      )}
      <NewPairingLink
        environments={environments.filter(({ online, canCreateLink }) => online && canCreateLink)}
      />
    </EnvironmentMatrix>
  );
}

/** Asks which environment the link is for, unless there is only one. */
function NewPairingLink(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const gt = useGT();
  const navigation = useNavigation();
  const label = gt`New pairing link`;
  const open = (environmentId: EnvironmentId) =>
    navigation.navigate("SettingsPairingLink", { environmentId });
  const [first, ...rest] = props.environments;
  if (first === undefined) return null;
  if (rest.length === 0) {
    return <ListActionRow icon="plus" label={label} onPress={() => open(first.environmentId)} />;
  }
  return (
    <Menu
      title={gt`Environment`}
      actions={props.environments.map((environment) => ({
        id: environment.environmentId,
        title: environment.label,
        image: ENVIRONMENT_MACHINE_SYMBOLS[environment.machine],
      }))}
      onPressAction={({ nativeEvent }) => {
        const picked = props.environments.find(
          ({ environmentId }) => environmentId === nativeEvent.event,
        );
        if (picked) open(picked.environmentId);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        className="active:opacity-60"
      >
        <ListRowLayout icon="plus" label={label} />
      </Pressable>
    </Menu>
  );
}

function RevokeOthers(props: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
  readonly deviceKey: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [busy, setBusy] = useState(false);
  const targets = otherClientsTargets(props.environments, props.deviceKey);
  if (targets.length === 0 && !busy) return null;
  return (
    <SettingsSection>
      <ListActionRow
        icon="xmark.circle"
        tone="danger"
        label={gt`Sign out all other clients`}
        description={busy ? gt`Signing out…` : messages(otherClientsScope(targets))}
        oneLine={!targets.some(labelAddsAddress)}
        loading={busy}
        onPress={() => void confirmRevokeOthers(targets, setBusy)}
      />
    </SettingsSection>
  );
}

/** The environments whose clients couldn't be read; the reason and a retry are behind a tap. */
function UnreadAccess(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const gt = useGT();
  const messages = useMessages();
  const unread = props.environments.filter(({ failure }) => failure !== null);
  if (unread.length === 0) return null;
  return (
    <SettingsSection separated>
      {unread.map(({ environmentId, label, machine, failure, retrying }) => (
        <MatrixListRow
          key={environmentId}
          leading={
            <EnvironmentMachineSymbol
              kind={machine}
              size={22}
              tintColorClassName="accent-icon-muted"
            />
          }
          title={label}
          note={{
            tone: "muted",
            text: retrying ? gt`Checking…` : gt`Couldn't check who has access`,
          }}
          chevron
          disabled={retrying}
          onPress={() =>
            Dialog.alert(
              gt`Couldn't check who has access`,
              errorDisplayMessage(failure?.error, messages) ?? gt`The environment request failed.`,
              [
                { text: gt`Close`, style: "cancel" },
                { text: gt`Try again`, onPress: () => refreshAccess(environmentId) },
              ],
            )
          }
        />
      ))}
    </SettingsSection>
  );
}
