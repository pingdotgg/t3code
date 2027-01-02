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
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { runDeviceRevoke, useAccessClients } from "./accessClients.ts";
import { AccessPage, MachineIcon } from "./AccessScreen.tsx";
import { ActionRow, Note } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { PairingLinkDetails } from "./PairingLinkDetails.tsx";
import { PermissionTable } from "./PermissionTable.tsx";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** One client: what each environment says about it, and how to end its access. */
export function AccessClientScreen() {
  const m = useMessages();
  const { clientKey, everywhere } = useRoute().params as SettingsRoutes["AccessClient"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const access = useAccessClients(everywhere);
  const listed = access.rows.find(({ key }) => key === clientKey);
  const [seen, setSeen] = useState(listed);
  const isOpenLink = clientKey.startsWith("link:") && (listed !== undefined || seen !== undefined);
  const linkNowMs = useSecondClock(useIsFocused() && isOpenLink);
  const detailsNowMs = isOpenLink ? Math.max(access.nowMs, linkNowMs) : access.nowMs;
  const row = withUnansweredPlaces(listed, seen, access.environments, detailsNowMs);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <AccessPage
      title={row?.kind === "link" ? m(msg("Pairing link")) : (name ?? m(msg("Client")))}
      subtitle={row != null && row.machine !== null ? m(msg("Linked machine")) : undefined}
    >
      {row === undefined ? (
        <Note>
          {clientKey.startsWith("link:")
            ? m(msg("This pairing link has been used, revoked, or has expired."))
            : m(msg("This client isn't listed by any connected environment."))}
        </Note>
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
              onCreateLink={(environmentId) => navigation.push("PairingLink", { environmentId })}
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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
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
  const revokeOn = async (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    const { title, message, confirm } = deviceRevocationCopy(confirmed, row, m);
    if (!(await confirmAlert({ title, message, confirmTitle: confirm, destructive: true }))) return;
    await run(targets.length === 1 ? targets[0]!.environmentId : "all", () =>
      runDeviceRevoke(confirmed, targets, () => {
        if (targets.length === row.places.length) leave();
      }),
    );
  };
  const revokeSession = async (place: AccessPlace) => {
    const session = place.sessions[0]!;
    const { environmentId } = place.environment;
    const confirmed = await confirmAlert({
      ...sessionRevocationCopy(place, deviceKey, formatDate, m),
      confirmTitle: m(msg("Revoke")),
      destructive: true,
    });
    if (!confirmed || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    await run(session.sessionId, async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        authEnvironment.revokeClient,
        { environmentId, input: { sessionId: session.sessionId } },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        if (row.places.length === 1) leave();
      } else if (!isAtomCommandInterrupted(result)) {
        alert(
          mNow(msg("Could not revoke client access")),
          accessFailureMessage(squashAtomCommandFailure(result), place.environment.label, mNow) ??
            mNow(msg("The action could not be completed. Try again.")),
        );
      }
    });
  };
  const footer = clientPageNote(row, revocation, m);
  const permissions = clientPermissions(row);

  return (
    <>
      <GroupedSection
        separated
        title={
          row.kind === "sessions" && row.machine === null && row.places.length > 1
            ? m(msg("Sessions"))
            : m(msg("Has access to"))
        }
        {...(footer === null ? {} : { footer })}
      >
        {row.places.map((place) => {
          const { environment, sessions } = place;
          const summary = accessPlaceSummary(place, row.kind, formatDate, m);
          const revoke =
            row.kind === "sessions" || (row.kind === "device" && revocation === null)
              ? environment.canWrite && environment.read === "ready" && sessions.length > 0
                ? () => revokeSession(place)
                : undefined
              : revocation?.targets.includes(environment)
                ? () => revokeOn({ ...revocation, locked: [], unknown: [] }, [environment])
                : undefined;
          return (
            <MatrixListRow
              key={sessions[0]?.sessionId ?? environment.environmentId}
              leading={<MachineIcon environment={environment} />}
              title={environment.label}
              oneLine
              {...(revoke === undefined
                ? {
                    note: summary === null ? null : { tone: "muted" as const, text: summary },
                    value: accessPlaceLabel(place, nowMs, m),
                  }
                : {
                    note: {
                      tone: "muted" as const,
                      text: [accessPlaceLabel(place, nowMs, m), summary]
                        .filter(Boolean)
                        .join(" · "),
                    },
                    action:
                      busy === environment.environmentId || busy === sessions[0]?.sessionId
                        ? m(msg("Revoking…"))
                        : m(msg("Revoke")),
                    actionTone: "danger" as const,
                    disabled: busy !== null,
                    onPress: () => void revoke(),
                  })}
            />
          );
        })}
      </GroupedSection>
      {permissions.length === 0 ? null : (
        <PermissionTable title={m(msg("Permissions"))} environments={permissions} />
      )}
      {revocation !== null && revocation.targets.length > 1 ? (
        <GroupedSection>
          <ActionRow
            icon="xmark.circle"
            destructive
            title={m(msg`Revoke on ${{ count: revocation.targets.length }} environments`)}
            busy={busy === "all"}
            disabled={busy !== null}
            busyTitle={m(msg("Revoking…"))}
            onPress={() => void revokeOn(revocation, revocation.targets)}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}
