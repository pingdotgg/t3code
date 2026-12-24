import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  accessFailureMessage,
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessPlaceDetails,
  accessPlaceLabel,
  accessPlacesKey,
  clientPageNote,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { Menu } from "../../../components/ui/Menu";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { MatrixListRow } from "../components/EnvironmentMatrix";
import { SettingsSection } from "../components/SettingsSection";
import { runDeviceRevoke, useAccessClients } from "./accessClients";
import { AccessPage } from "./SettingsAccessRouteScreen";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** One client: what each environment says about it, and how to end its access. */
export function SettingsAccessClientRouteScreen({
  route,
}: StaticScreenProps<{ readonly clientKey: string }>) {
  const gt = useGT();
  const access = useAccessClients();
  const listed = access.rows.find(({ key }) => key === route.params.clientKey);
  const [seen, setSeen] = useState(listed);
  const row = withUnansweredPlaces(listed, seen, access.environments);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <AccessPage title={name ?? gt`Client`}>
      {row === undefined ? (
        <Text className="px-2 text-base text-foreground-muted">
          {gt`This client isn't listed by any connected environment.`}
        </Text>
      ) : (
        <Client row={row} {...access} />
      )}
    </AccessPage>
  );
}

function Client({
  row,
  environments,
  deviceKey,
  nowMs,
}: Omit<ReturnType<typeof useAccessClients>, "rows"> & { readonly row: AccessClientRow }) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const [busy, setBusy] = useState(false);
  const revocation = deviceRevocation(row, environments, deviceKey);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    await work();
    setBusy(false);
  };
  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const revokeOn = (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    const copy = deviceRevocationCopy(confirmed, row, messages);
    void Dialog.confirm({
      title: copy.title,
      message: copy.message,
      confirmText: copy.confirm,
      destructive: true,
      onConfirm: () =>
        void run(() =>
          runDeviceRevoke(confirmed, targets, () => {
            if (targets.length === row.places.length) leave();
          }),
        ),
    });
  };
  const revokeSession = (place: AccessPlace) => {
    const session = place.sessions[0]!;
    const { environmentId } = place.environment;
    void Dialog.confirm({
      ...sessionRevocationCopy(place, row.places.length - 1, deviceKey, formatDate, messages),
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
          const result = await runAtomCommand(
            appAtomRegistry,
            authEnvironment.revokeClient,
            { environmentId, input: { sessionId: session.sessionId } },
            { reportFailure: false },
          );
          if (result._tag === "Success") {
            if (row.places.length === 1) leave();
          } else if (!isAtomCommandInterrupted(result)) {
            Dialog.alert(
              gt`Could not revoke client access`,
              accessFailureMessage(
                squashAtomCommandFailure(result),
                place.environment.label,
                messages,
              ) ?? gt`The action could not be completed. Try again.`,
            );
          }
        }),
    });
  };
  const footer = clientPageNote(row, revocation, messages);

  return (
    <>
      <SettingsSection
        separated
        title={row.kind === "sessions" && row.places.length > 1 ? gt`Sessions` : gt`Has access to`}
        {...(footer === null ? {} : { footer })}
      >
        {row.places.map((place) => {
          const { environment, sessions } = place;
          const revoke =
            row.kind === "sessions"
              ? environment.canWrite && environment.read === "ready"
                ? () => revokeSession(place)
                : undefined
              : revocation?.targets.includes(environment)
                ? () => revokeOn({ ...revocation, locked: [], unknown: [] }, [environment])
                : undefined;
          return (
            <PlaceRow
              key={sessions[0]?.sessionId ?? environment.environmentId}
              environment={environment}
              details={accessPlaceDetails(place, row.kind, formatDate, messages)}
              value={accessPlaceLabel(place, nowMs, messages)}
              busy={busy}
              onRevoke={revoke}
            />
          );
        })}
      </SettingsSection>
      {revocation !== null && revocation.targets.length > 0 ? (
        <SettingsSection>
          <ListActionRow
            icon="xmark.circle"
            tone="danger"
            label={
              busy
                ? gt`Revoking…`
                : revocation.targets.length === 1
                  ? gt`Revoke on ${{ environment: revocation.targets[0]!.label }}`
                  : gt`Revoke on ${{ count: revocation.targets.length }} environments`
            }
            loading={busy}
            onPress={() => revokeOn(revocation, revocation.targets)}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function PlaceRow(props: {
  readonly environment: AccessEnvironment;
  readonly details: string;
  readonly value: string;
  readonly busy: boolean;
  readonly onRevoke: (() => void) | undefined;
}) {
  const gt = useGT();
  const { environment, details, value, onRevoke } = props;
  const content = (
    <MatrixListRow
      leading={
        <EnvironmentMachineSymbol
          kind={environment.machine}
          size={22}
          tintColorClassName="accent-icon-muted"
        />
      }
      title={environment.label}
      note={{ tone: "muted", text: details }}
      value={value}
      {...(onRevoke === undefined
        ? {}
        : {
            trailing: (
              <View className="min-h-11 justify-center pr-3">
                <SymbolView
                  name="chevron.down"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </View>
            ),
          })}
    />
  );
  if (onRevoke === undefined) return content;
  return (
    <Menu
      actions={[
        {
          id: "revoke",
          title: gt`Revoke on ${{ environment: environment.label }}`,
          attributes: { destructive: true, disabled: props.busy },
        },
      ]}
      onPressAction={onRevoke}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[environment.label, details, value].join(", ")}
        accessibilityState={{ busy: props.busy }}
        className="active:opacity-60"
      >
        {content}
      </Pressable>
    </Menu>
  );
}
