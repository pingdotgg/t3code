import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  accessFailureMessage,
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessPlaceLabel,
  accessPlacesKey,
  accessPlaceSummary,
  clientPageNote,
  clientPermissions,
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

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { MatrixListRow } from "../components/EnvironmentMatrix";
import { SettingsSection } from "../components/SettingsSection";
import { runDeviceRevoke, useAccessClients } from "./accessClients";
import { PairingLinkDetails } from "./PairingLinkDetails";
import { PermissionTable } from "./PermissionTable";
import { AccessPage } from "./SettingsAccessRouteScreen";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** One client: what each environment says about it, and how to end its access. */
export function SettingsAccessClientRouteScreen({
  route,
}: StaticScreenProps<{
  readonly clientKey: string;
  /** Shows it past the Settings filter, such as from an alert. */
  readonly everywhere?: boolean;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const access = useAccessClients(route.params.everywhere);
  const listed = access.rows.find(({ key }) => key === route.params.clientKey);
  const [seen, setSeen] = useState(listed);
  const isOpenLink =
    route.params.clientKey.startsWith("link:") && (listed !== undefined || seen !== undefined);
  const linkNowMs = useVisibleSecondClock(isOpenLink);
  const detailsNowMs = isOpenLink ? Math.max(access.nowMs, linkNowMs) : access.nowMs;
  const row = withUnansweredPlaces(listed, seen, access.environments, detailsNowMs);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <AccessPage
      title={row?.kind === "link" ? gt`Pairing link` : (name ?? gt`Client`)}
      subtitle={row != null && row.machine !== null ? gt`Linked machine` : null}
    >
      {row === undefined ? (
        <Text className="px-2 text-base text-foreground-muted">
          {route.params.clientKey.startsWith("link:")
            ? gt`This pairing link has been used, revoked, or has expired.`
            : gt`This client isn't listed by any connected environment.`}
        </Text>
      ) : (
        <>
          {row.kind !== "link" ? (
            <Client row={row} {...access} />
          ) : row.link === null ? null : (
            <PairingLinkDetails
              environment={row.places[0]!.environment}
              link={row.link}
              onRevoked={() => {
                if (navigation.isFocused()) navigation.goBack();
              }}
              onCreateLink={(environmentId) =>
                navigation.navigate("SettingsPairingLink", { environmentId })
              }
            />
          )}
        </>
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
  /** The place being revoked, or "all". */
  const [busy, setBusy] = useState<string | null>(null);
  const revocation = deviceRevocation(row, environments, deviceKey);

  const run = async (id: string, work: () => Promise<void>) => {
    setBusy(id);
    await work();
    setBusy(null);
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
        void run(targets.length === 1 ? targets[0]!.environmentId : "all", () =>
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
      ...sessionRevocationCopy(place, deviceKey, formatDate, messages),
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () =>
        void run(session.sessionId, async () => {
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
  const permissions = clientPermissions(row);

  return (
    <>
      <SettingsSection
        separated
        title={
          row.kind === "sessions" && row.machine === null && row.places.length > 1
            ? gt`Sessions`
            : gt`Has access to`
        }
        {...(footer === null ? {} : { footer })}
      >
        {row.places.map((place) => {
          const { environment, sessions } = place;
          const revoke =
            row.kind === "sessions" || (row.kind === "device" && revocation === null)
              ? environment.canWrite && environment.read === "ready" && sessions.length > 0
                ? () => revokeSession(place)
                : undefined
              : revocation?.targets.includes(environment)
                ? () => revokeOn({ ...revocation, locked: [], unknown: [] }, [environment])
                : undefined;
          return (
            <PlaceRow
              key={sessions[0]?.sessionId ?? environment.environmentId}
              environment={environment}
              details={accessPlaceSummary(place, row.kind, formatDate, messages)}
              value={accessPlaceLabel(place, nowMs, messages)}
              revoking={busy === environment.environmentId || busy === sessions[0]?.sessionId}
              disabled={busy !== null}
              onRevoke={revoke}
            />
          );
        })}
      </SettingsSection>
      {permissions.length === 0 ? null : (
        <PermissionTable title={gt`Permissions`} environments={permissions} />
      )}
      {revocation !== null && revocation.targets.length > 1 ? (
        <SettingsSection>
          <ListActionRow
            icon="xmark.circle"
            tone="danger"
            label={
              busy === "all"
                ? gt`Revoking…`
                : gt`Revoke on ${{ count: revocation.targets.length }} environments`
            }
            loading={busy === "all"}
            disabled={busy !== null}
            onPress={() => revokeOn(revocation, revocation.targets)}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function PlaceRow(props: {
  readonly environment: AccessEnvironment;
  readonly details: string | null;
  readonly value: string;
  readonly revoking?: boolean;
  readonly disabled?: boolean;
  readonly onRevoke: (() => void) | undefined;
}) {
  const gt = useGT();
  const { environment, details, value, onRevoke } = props;
  return (
    <MatrixListRow
      oneLine
      leading={
        <EnvironmentMachineSymbol
          kind={environment.machine}
          size={22}
          tintColorClassName="accent-icon-muted"
        />
      }
      title={environment.label}
      {...(onRevoke === undefined
        ? { note: details === null ? null : { tone: "muted" as const, text: details }, value }
        : {
            note: { tone: "muted" as const, text: [value, details].filter(Boolean).join(" · ") },
            action: props.revoking ? gt`Revoking…` : gt`Revoke`,
            actionTone: "danger" as const,
            disabled: props.disabled === true,
            onPress: onRevoke,
          })}
    />
  );
}
