import {
  accessFailureMessage,
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessPlaceLabel,
  accessPlacesKey,
  accessPlaceSummary,
  clientPageNote,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  grantedPermissionsLabel,
  grantedScopes,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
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
import { AccessPage, DisclosureIcon, MachineIcon } from "./AccessScreen.tsx";
import { ActionRow, Note, TextBlock } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** One client: what each environment says about it, and how to end its access. */
export function AccessClientScreen() {
  const m = useMessages();
  const { clientKey, everywhere } = useRoute().params as SettingsRoutes["AccessClient"];
  const access = useAccessClients(everywhere);
  const listed = access.rows.find(({ key }) => key === clientKey);
  const [seen, setSeen] = useState(listed);
  const row = withUnansweredPlaces(listed, seen, access.environments);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  return (
    <AccessPage title={name ?? m(msg("Client"))}>
      {row === undefined ? (
        <Note>
          {clientKey.startsWith("link:")
            ? m(msg("This pairing link has been used, revoked, or has expired."))
            : m(msg("This client isn't listed by any connected environment."))}
        </Note>
      ) : (
        <>{row.kind === "link" ? <OpenLink row={row} /> : <Client row={row} {...access} />}</>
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

  return (
    <>
      <GroupedSection
        separated
        title={
          row.kind === "sessions" && row.places.length > 1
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
      <GrantedScopes row={row} />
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

/** A pairing link nobody has used yet, with the time it has left. */
function OpenLink({ row }: { readonly row: AccessClientRow }) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  // Reads 0 while the page is covered, when nothing shows the countdown.
  const clockMs = useSecondClock(useIsFocused());
  const { link } = row;
  const environment = row.places[0]?.environment;
  if (link === null || environment === undefined) return null;
  const { environmentId, label } = environment;
  const revoke = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Revoke ${{ name: row.name }}?`),
      message: m(msg("Nobody can pair with this link anymore.")),
      confirmTitle: m(msg("Revoke")),
      destructive: true,
    });
    if (!confirmed || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokePairingLink,
      { environmentId, input: { id: link.id } },
      { reportFailure: false },
    );
    setBusy(false);
    // The page then says that the link is gone.
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    alert(
      mNow(msg("Could not revoke pairing link")),
      accessFailureMessage(squashAtomCommandFailure(result), label, mNow) ??
        mNow(msg("The action could not be completed. Try again.")),
    );
  };
  return (
    <>
      <GroupedSection separated title={m(msg("Pairing link"))}>
        <MatrixListRow
          leading={<MachineIcon environment={environment} />}
          title={label}
          {...(clockMs === 0
            ? {}
            : {
                value: formatExpiresInLabel(
                  link.expiresAt,
                  toServerClock(environmentId, clockMs),
                  m,
                ),
              })}
        />
      </GroupedSection>
      <GrantedScopes row={row} />
      {environment.canWrite ? (
        <GroupedSection>
          <ActionRow
            icon="xmark.circle"
            destructive
            title={m(msg("Revoke"))}
            busy={busy}
            busyTitle={m(msg("Revoking…"))}
            onPress={() => void revoke()}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}

/** What the client may do, in a word that opens to the list. */
function GrantedScopes({ row }: { readonly row: AccessClientRow }) {
  const m = useMessages();
  const groups = grantedScopes(row);
  if (groups.length === 0) return null;
  return (
    <GroupedSection {...(groups.length === 1 ? {} : { title: m(msg("Permissions")) })}>
      {groups.map(({ environments, scopes }) => (
        <PermissionsRow
          key={environments[0]!.environmentId}
          environment={
            groups.length === 1 ? null : environments.map(({ label }) => label).join(", ")
          }
          scopes={scopes}
        />
      ))}
    </GroupedSection>
  );
}

function PermissionsRow(props: {
  readonly environment: string | null;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <View>
      <MatrixListRow
        oneLine
        title={props.environment ?? m(msg("Permissions"))}
        value={m(grantedPermissionsLabel(props.scopes))}
        trailing={<DisclosureIcon open={open} />}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <TextBlock
          lines={props.scopes.map((scope) => {
            const title = AUTH_SCOPE_OPTIONS.find((option) => option.scope === scope)?.title;
            return title === undefined ? scope : m(title);
          })}
        />
      ) : null}
    </View>
  );
}
