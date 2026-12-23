import { CommonActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  type AccessClientRow,
  accessColumns,
  type AccessEnvironment,
  buildAccessEnvironmentRows,
  hasOpenAccessLinks,
  hiddenAccessNote,
} from "@t3tools/client-runtime/access-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { EnvironmentMatrix, MatrixListRow } from "../components/EnvironmentMatrix";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { pushSettingsPage } from "../settings-navigation";
import { CLIENT_ICONS, refreshAccess, useAccessClients } from "./accessClients";
import { EnvironmentAccess } from "./EnvironmentAccess";

type AccessSide = "environments" | "clients";

/**
 * Settings → Sharing & access: every environment with what matters about its access, or every
 * client with where it has access. With one environment in reach, its page takes their place.
 */
export function SettingsAccessRouteScreen({
  route,
}: StaticScreenProps<{ readonly side?: AccessSide } | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const access = useAccessClients();
  const { environments } = access;
  // On the route, because folding, rotating or resizing can mount the page anew.
  const side = route.params?.side;
  const reachable = environments.filter(({ online }) => online);
  // Once shown, the lists stay, so an environment that drops out doesn't swap the page.
  const [listed, setListed] = useState(side !== undefined);
  if (!listed && environments.length > 1 && reachable.length !== 1) setListed(true);
  const only = listed ? undefined : environments.length === 1 ? environments[0] : reachable[0];
  return (
    <AccessPage title={gt`Sharing & access`}>
      {environments.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">
          <T>Connect an environment to view its settings and access.</T>
        </Text>
      ) : only !== undefined ? (
        <EnvironmentAccess
          key={only.environmentId}
          environmentId={only.environmentId}
          labelled={environments.length > 1}
        />
      ) : (
        <>
          <SegmentedControl
            options={[
              { value: "environments", label: gt`Environments` },
              { value: "clients", label: gt`Clients` },
            ]}
            selected={side ?? "environments"}
            onSelect={(next) => navigation.dispatch(CommonActions.setParams({ side: next }))}
            size="compact"
          />
          {side === "clients" ? <Clients {...access} /> : <Environments {...access} />}
        </>
      )}
    </AccessPage>
  );
}

/** Sharing & access for one environment, opened from a list. */
export function SettingsAccessEnvironmentRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const { environmentId } = route.params;
  const { presentation } = useEnvironmentPresentation(environmentId);
  return (
    <AccessPage title={presentation?.entry.target.label ?? gt`Sharing & access`}>
      <EnvironmentAccess environmentId={environmentId} labelled={false} />
    </AccessPage>
  );
}

export function AccessPage(props: { readonly title: string; readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title}>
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

function Environments({ environments, deviceKey }: ReturnType<typeof useAccessClients>) {
  const messages = useMessages();
  const navigation = useNavigation();
  const nowMs = useVisibleSecondClock(hasOpenAccessLinks(environments));
  return (
    <>
      <SettingsSection separated>
        {buildAccessEnvironmentRows(environments, deviceKey, nowMs, messages).map(
          ({ environment, note, value }) => (
            <MatrixListRow
              key={environment.environmentId}
              leading={
                <EnvironmentMachineSymbol
                  kind={environment.machine}
                  size={22}
                  tintColorClassName="accent-icon-muted"
                />
              }
              title={environment.label}
              note={note}
              {...(value === null ? {} : { value })}
              dimmed={!environment.online}
              chevron={environment.online}
              onPress={
                environment.online
                  ? () =>
                      pushSettingsPage(navigation, "SettingsAccessEnvironment", {
                        environmentId: environment.environmentId,
                      })
                  : undefined
              }
            />
          ),
        )}
      </SettingsSection>
      <NewPairingLink
        environments={environments.filter(({ online, canCreateLink }) => online && canCreateLink)}
      />
    </>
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
  return (
    <SettingsSection>
      {rest.length === 0 ? (
        <ListActionRow icon="plus" label={label} onPress={() => open(first.environmentId)} />
      ) : (
        <Menu
          title={gt`Environment`}
          actions={props.environments.map((environment) => ({
            id: environment.environmentId,
            title: environment.label,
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
      )}
    </SettingsSection>
  );
}

function Clients({ environments, rows }: ReturnType<typeof useAccessClients>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const columns = accessColumns(environments);
  const devices = rows.filter(({ kind }) => kind !== "sessions");
  const others = rows.filter(({ kind }) => kind === "sessions");
  const hidden = hiddenAccessNote(environments);
  const matrix = {
    environments: columns,
    renderIcon: (row: AccessClientRow) => (
      <SymbolView
        name={CLIENT_ICONS[row.deviceType]}
        size={22}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    ),
    note: (row: AccessClientRow) => row.note,
    onOpen: (row: AccessClientRow) => {
      const waiting = row.kind === "request" ? row.places[0] : undefined;
      if (waiting === undefined) {
        pushSettingsPage(navigation, "SettingsAccessClient", { clientKey: row.key });
      } else {
        pushSettingsPage(navigation, "SettingsAccessEnvironment", {
          environmentId: waiting.environment.environmentId,
        });
      }
    },
  };
  // Headings tell the groups apart, so one group needs none.
  const titled = devices.length > 0 && others.length > 0;
  return (
    <>
      <UnreadAccess environments={environments} />
      {devices.length > 0 ? (
        <EnvironmentMatrix
          {...matrix}
          rows={devices}
          {...(titled ? { title: gt`Devices` } : {})}
          {...(hidden !== null && others.length === 0 ? { footer: messages(hidden) } : {})}
        />
      ) : null}
      {others.length > 0 ? (
        <EnvironmentMatrix
          {...matrix}
          rows={others}
          labelledColumns={devices.length === 0}
          {...(titled ? { title: gt`Other clients` } : {})}
          {...(hidden === null ? {} : { footer: messages(hidden) })}
        />
      ) : null}
      {rows.length > 0 ? null : (
        <Text className="px-2 text-base text-foreground-muted">
          {columns.some(({ read }) => read === "pending")
            ? gt`Checking…`
            : hidden === null
              ? gt`No connected environments.`
              : messages(hidden)}
        </Text>
      )}
    </>
  );
}

/** The environments whose clients couldn't be read, each with a way to try again. */
function UnreadAccess(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const gt = useGT();
  const messages = useMessages();
  const unread = props.environments.filter(({ failure }) => failure !== null);
  if (unread.length === 0) return null;
  return (
    <SettingsSection separated>
      {unread.map(({ environmentId, label, failure, retrying }) => (
        <MatrixListRow
          key={environmentId}
          title={label}
          note={{
            tone: "muted",
            text: [
              gt`Couldn't check who has access`,
              errorDisplayMessage(failure?.error, messages) ?? gt`The environment request failed.`,
            ].join("\n"),
          }}
          action={retrying ? gt`Checking…` : gt`Try again`}
          disabled={retrying}
          onPress={() => refreshAccess(environmentId)}
        />
      ))}
    </SettingsSection>
  );
}
