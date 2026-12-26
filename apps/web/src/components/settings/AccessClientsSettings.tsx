import { useAtomValue } from "@effect/atom-react";
import {
  accessColumns,
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessPlaceDetails,
  accessPlaceLabel,
  accessPlacesKey,
  accessFailureMessage,
  buildAccessClientRows,
  clientPageNote,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  emptyAccessNote,
  hiddenAccessNote,
  offlineAccessNote,
  openLinkLeft,
  otherClientsRevocationCopy,
  pairingLinksDeniedNote,
  otherClientsTargets,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  isConnectClientSession,
  revokesConnectDevices,
} from "@t3tools/client-runtime/environment-access";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { matrixState, matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  GlobeIcon,
  LinkIcon,
  type LucideIcon,
  MonitorIcon,
  MoreVerticalIcon,
  PlusIcon,
  SmartphoneIcon,
  TabletIcon,
} from "lucide-react";
import { Fragment, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useNowMinute } from "../../hooks/useNowMinute";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { useEnvironments } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { textDirection } from "../../textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  AccessRevokeDialog,
  deviceRevokeRun,
  offerApproval,
  otherClientsRevokeRun,
  type RevokeStep,
  sessionRevokeRun,
} from "./AccessRevokeDialog";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AccessScopeSummary, PairingLinkListRow } from "./AuthorizedClientsSettings";
import { useBroadcastModeEnabled } from "../../hooks/useBroadcastMode";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

export const ALL_CLIENTS_SECTION_ID = "all-clients";

const CLIENT_ICONS: Record<AccessClientRow["deviceType"], LucideIcon> = {
  desktop: MonitorIcon,
  mobile: SmartphoneIcon,
  tablet: TabletIcon,
  bot: BotIcon,
  unknown: GlobeIcon,
};

function useAccessClients(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const { environments: known } = useEnvironments();
  const reported = useAtomValue(accessEnvironmentsAtom);
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  // Two machines can share a name; the picker tells them apart the same way.
  const inScope =
    environmentId === null
      ? reported
      : reported.filter((environment) => environment.environmentId === environmentId);
  const environments = inScope.map((environment) => {
    const presentation = known.find(
      ({ environmentId }) => environmentId === environment.environmentId,
    );
    return presentation === undefined
      ? environment
      : { ...environment, label: settingsScopeEnvironmentLabel(presentation, known) };
  });
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, m),
  };
}

/** Asks which environment a new link is for, where the page covers several. */
export function CreateLinkMenu({
  onCreateLink,
}: {
  readonly onCreateLink: (environmentId: EnvironmentId) => void;
}) {
  const { environments } = useAccessClients(null);
  const linkable = environments.filter(({ online, canCreateLink }) => online && canCreateLink);
  if (linkable.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="outline" />}>
        <PlusIcon aria-hidden />
        <T>Create link</T>
      </MenuTrigger>
      <MenuPopup align="end">
        {linkable.map(({ environmentId, label, machine }) => (
          <MenuItem key={environmentId} onClick={() => onCreateLink(environmentId)}>
            <EnvironmentMachineIcon aria-hidden kind={machine} />
            <span dir={textDirection(label)}>{label}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** Every client once, with where it can connect, for one environment or for all of them. */
export function AccessClientsSettings(props: {
  readonly environmentId: EnvironmentId | null;
  /** Shows the environment a device waits on, where it can be approved. */
  readonly onOpenRequest: (environmentId: EnvironmentId) => void;
  /** What this page knows about sharing the links it created. */
  readonly sharing?: PairingLinkSharing;
}) {
  const gt = useGT();
  const m = useMessages();
  const access = useAccessClients(props.environmentId);
  const { environments, rows } = access;
  const [openKey, setOpenKey] = useState<string | null>(null);
  // A link opens for sharing as soon as the environment lists it.
  const [sharedLinkId, setSharedLinkId] = useState<string | null>(null);
  const newestLinkId = props.sharing?.newestLinkId ?? null;
  const newest = rows.find(({ kind, link }) => kind === "link" && link?.id === newestLinkId);
  if (newest !== undefined && newestLinkId !== sharedLinkId) {
    setSharedLinkId(newestLinkId);
    setOpenKey(newest.key);
  }
  const columns = accessColumns(environments);
  const [revokeStep, setRevokeStep] = useState<RevokeStep | null>(null);
  const revocable = otherClientsTargets(environments, access.deviceKey);
  const unread = environments.filter(({ failure }) => failure !== null);
  const links = rows.filter(({ kind }) => kind === "link");
  // One environment's page lists what waits for approval above, with the buttons to answer it.
  const clients = rows.filter(
    ({ kind }) => kind !== "link" && (kind !== "request" || props.environmentId === null),
  );
  const emptyNote = rows.length > 0 ? null : emptyAccessNote(environments);
  const empty = emptyNote === null ? null : m(emptyNote);
  const notes = [
    offlineAccessNote(environments),
    hiddenAccessNote(environments),
    pairingLinksDeniedNote(environments),
  ]
    .flatMap((note) => (note === null ? [] : [m(note)]))
    .filter((note) => note !== empty);
  const open = (row: AccessClientRow) => {
    const waiting = row.kind === "request" ? row.places[0] : undefined;
    if (waiting === undefined) setOpenKey(row.key);
    else props.onOpenRequest(waiting.environment.environmentId);
  };
  return (
    <>
      <SettingsSection
        id={ALL_CLIENTS_SECTION_ID}
        title={gt`Clients`}
        headerAction={
          revocable.length === 0 ? null : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`More actions for clients`}
                  />
                }
              >
                <MoreVerticalIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  variant="destructive"
                  onClick={() =>
                    setRevokeStep({
                      ...otherClientsRevocationCopy(revocable, m),
                      ...offerApproval(
                        revocable,
                        revocable.some(({ lists }) => revokesConnectDevices(lists)),
                        m,
                      ),
                      confirm: gt`Sign out all other clients`,
                      failed: false,
                      run: otherClientsRevokeRun(revocable, m),
                    })
                  }
                >
                  {gt`Sign out all other clients…`}
                </MenuItem>
              </MenuPopup>
            </Menu>
          )
        }
      >
        {unread.map(({ environmentId, label, machine, failure, retrying }) => (
          <SettingsItem
            key={environmentId}
            icon={<EnvironmentMachineIcon aria-hidden kind={machine} />}
            name={label}
            status={{ tone: "danger" }}
            detail={gt`Couldn't check who has access`}
            problem={errorDisplayMessage(failure?.error, m) ?? gt`The environment request failed.`}
            actions={
              <Button
                size="sm"
                variant="outline"
                disabled={retrying}
                onClick={() =>
                  appAtomRegistry.refresh(
                    authEnvironment.accessChanges({ environmentId, input: null }),
                  )
                }
              >
                {retrying ? gt`Checking…` : gt`Try again`}
              </Button>
            }
          />
        ))}
        {clients.map((row) => (
          <ClientItem key={row.key} row={row} environments={columns} onOpen={() => open(row)} />
        ))}
        {clients.length > 0 || unread.length > 0 ? null : (
          <SettingsEmpty>{empty ?? gt`No clients yet.`}</SettingsEmpty>
        )}
      </SettingsSection>
      {links.length > 0 ? (
        <SettingsSection title={gt`Pairing links`}>
          {links.map((row) => (
            <ClientItem key={row.key} row={row} environments={columns} onOpen={() => open(row)} />
          ))}
        </SettingsSection>
      ) : null}
      {notes.length > 0 ? (
        <SettingsNote>
          {notes.map((note) => (
            <p key={note} dir={textDirection(note)}>
              {note}
            </p>
          ))}
        </SettingsNote>
      ) : null}
      <AccessRevokeDialog step={revokeStep} onStep={setRevokeStep} />
      <Dialog open={openKey !== null} onOpenChange={(next) => next || setOpenKey(null)}>
        <DialogPopup>
          {openKey === null ? null : (
            <ClientDetails
              key={openKey}
              clientKey={openKey}
              access={access}
              sharing={props.sharing}
              onClose={() => setOpenKey(null)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function ClientItem({
  row,
  environments,
  onOpen,
}: {
  readonly row: AccessClientRow;
  readonly environments: ReadonlyArray<AccessEnvironment>;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const Icon = row.kind === "link" ? LinkIcon : CLIENT_ICONS[row.deviceType];
  const states = environments.flatMap((environment) => {
    const state = matrixState(row, environment);
    return state.kind === "none" ? [] : [{ environment, state }];
  });
  const connected = states.some(({ state }) => state.kind === "time" && state.now);
  const waiting = row.kind === "request" || row.detailTone === "warning";
  return (
    <SettingsItem
      data-broadcast-private
      icon={
        row.machine === null ? (
          <Icon aria-hidden />
        ) : (
          <EnvironmentMachineIcon aria-hidden kind={row.machine} />
        )
      }
      name={row.name}
      status={{ tone: waiting ? "warning" : connected ? "success" : "muted" }}
      detail={
        <>
          {row.detail === undefined ? null : row.detail}
          {states.map(({ environment, state }, index) => (
            <Fragment key={environment.environmentId}>
              {index > 0 || row.detail !== undefined ? ", " : null}
              {environments.length > 1 ? (
                <>
                  <span dir={textDirection(environment.label)}>{environment.label}</span>
                  {": "}
                </>
              ) : null}
              {row.kind === "link" && row.link !== null && state.kind === "time" ? (
                <LinkTimeLeft
                  environmentId={environment.environmentId}
                  expiresAt={row.link.expiresAt}
                />
              ) : (
                m(matrixStateLabel(state))
              )}
            </Fragment>
          ))}
        </>
      }
      onOpen={onOpen}
      {...(row.kind === "request" ? { openLabel: gt`Review ${{ name: row.name }}` } : {})}
    />
  );
}

/** Counts down by itself, so the list doesn't redraw every second. */
function LinkTimeLeft(props: {
  readonly environmentId: EnvironmentId;
  readonly expiresAt: string;
}) {
  const m = useMessages();
  const nowMs = toServerClock(props.environmentId, useNowSecond());
  return m(openLinkLeft(Date.parse(props.expiresAt) - nowMs));
}

export interface PairingLinkSharing {
  readonly newestLinkId: string | null;
  /** The codes of links created on this page, which the server never shows again. */
  readonly credentials: ReadonlyMap<string, string>;
  /** Whether this page is served by the environment the links pair with. */
  readonly servedByEnvironment: boolean;
  readonly endpointUrl: string | null | undefined;
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly defaultEndpointKey: string | null;
}

const NO_ENDPOINTS: ReadonlyArray<AdvertisedEndpoint> = [];

function LinkDetails(props: {
  readonly row: AccessClientRow;
  readonly sharing: PairingLinkSharing | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const broadcasting = useBroadcastModeEnabled();
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const { row, sharing } = props;
  const environment = row.places[0]?.environment;
  if (row.link === null || environment === undefined) return null;
  const { environmentId, label, canWrite } = environment;
  const revoke = async (id: string) => {
    if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setRevokingId(id);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokePairingLink,
      { environmentId, input: { id } },
      { reportFailure: false },
    );
    setRevokingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not revoke pairing link`,
        description:
          accessFailureMessage(squashAtomCommandFailure(result), label, m) ??
          gt`Failed to revoke pairing link.`,
      }),
    );
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Pairing link`}</DialogTitle>
        <DialogDescription dir={textDirection(label)}>{label}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <SettingsGroup>
          <PairingLinkListRow
            environmentId={environmentId}
            pairingLink={row.link}
            credential={sharing?.credentials.get(row.link.id)}
            defaultShareOpen={sharing?.newestLinkId === row.link.id}
            servedByEnvironment={sharing?.servedByEnvironment ?? false}
            endpointUrl={sharing?.endpointUrl}
            endpoints={sharing?.endpoints ?? NO_ENDPOINTS}
            defaultEndpointKey={sharing?.defaultEndpointKey ?? null}
            revokingPairingLinkId={revokingId}
            onRevoke={(id) => void revoke(id)}
            canRevoke={canWrite && !broadcasting}
          />
        </SettingsGroup>
      </DialogPanel>
    </>
  );
}

function ClientDetails(props: {
  readonly clientKey: string;
  readonly access: ReturnType<typeof useAccessClients>;
  readonly sharing: PairingLinkSharing | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const broadcasting = useBroadcastModeEnabled();
  const { environments, deviceKey, nowMs, rows } = props.access;
  const listed = rows.find(({ key }) => key === props.clientKey);
  const [seen, setSeen] = useState(listed);
  const row = withUnansweredPlaces(listed, seen, environments);
  if (accessPlacesKey(row) !== accessPlacesKey(seen)) setSeen(row);
  // Keeps the title once the client is revoked.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  const [step, setStep] = useState<{ readonly step: RevokeStep; readonly last: boolean } | null>(
    null,
  );
  const dialog = (
    <AccessRevokeDialog
      step={step?.step ?? null}
      onStep={(next) => {
        setStep(next === null || step === null ? null : { ...step, step: next });
      }}
      onDone={() => {
        if (step?.last) props.onClose();
      }}
    />
  );
  const formatDate = (iso: string) => formatAccessTimestamp(iso, timestampFormat);

  if (row === undefined) {
    return (
      <>
        <DialogHeader>
          <DialogTitle dir={name === undefined ? undefined : textDirection(name)}>
            {name ?? gt`Client`}
          </DialogTitle>
          <DialogDescription>
            {props.clientKey.startsWith("link:")
              ? gt`This pairing link has been used, revoked, or has expired.`
              : gt`This client isn't listed by any connected environment.`}
          </DialogDescription>
        </DialogHeader>
        {dialog}
      </>
    );
  }

  if (row.kind === "link") return <LinkDetails row={row} sharing={props.sharing} />;

  const signsBackIn = row.places.some(
    ({ approved, sessions }) => approved !== null || sessions.some(isConnectClientSession),
  );
  const revocation = deviceRevocation(row, environments, deviceKey);
  const note = clientPageNote(row, revocation, m);
  const revokeOn = (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    setStep({
      step: {
        ...deviceRevocationCopy(confirmed, row, m),
        ...offerApproval(targets, signsBackIn, m),
        failed: false,
        run: deviceRevokeRun(confirmed, targets, m),
      },
      last: targets.length === row.places.length,
    });
  };
  const revokeSession = (place: AccessPlace) => {
    setStep({
      step: {
        ...sessionRevocationCopy(place, deviceKey, formatDate, m),
        ...offerApproval([place.environment], isConnectClientSession(place.sessions[0]!), m),
        confirm: gt`Revoke`,
        failed: false,
        run: sessionRevokeRun(place, m),
      },
      last: row.places.length === 1,
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle dir={textDirection(row.name)}>{row.name}</DialogTitle>
        <DialogDescription>
          {row.kind === "sessions" && row.places.length > 1
            ? gt`Separate sessions with the same name`
            : gt`What each environment says about this client`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <SettingsGroup data-broadcast-private>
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
                details={accessPlaceDetails(place, row.kind, formatDate, m)}
                state={accessPlaceLabel(place, nowMs, m)}
                scopes={[...new Set(sessions.flatMap((session) => session.scopes))]}
                onRevoke={broadcasting ? undefined : revoke}
              />
            );
          })}
        </SettingsGroup>
        {note === null ? null : (
          <p
            className="text-xs whitespace-pre-line text-muted-foreground"
            dir={textDirection(note)}
          >
            {note}
          </p>
        )}
      </DialogPanel>
      {revocation !== null && revocation.targets.length > 1 && !broadcasting ? (
        <DialogFooter>
          <Button
            variant="destructive-outline"
            onClick={() => revokeOn(revocation, revocation.targets)}
          >
            {gt`Revoke on ${{ count: revocation.targets.length }} environments`}
          </Button>
        </DialogFooter>
      ) : null}
      {dialog}
    </>
  );
}

function PlaceRow(props: {
  readonly environment: AccessEnvironment;
  readonly details: string;
  readonly state: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly onRevoke: (() => void) | undefined;
}) {
  const gt = useGT();
  const { environment } = props;
  return (
    <div className="flex min-h-14 items-center gap-3 py-2.5">
      <EnvironmentMachineIcon
        aria-hidden
        kind={environment.machine}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" dir={textDirection(environment.label)}>
          {environment.label}
        </p>
        <p
          className="wrap-anywhere text-xs text-muted-foreground"
          dir={textDirection(props.details)}
        >
          {props.details}
          {props.scopes.length === 0 ? null : (
            <>
              <span aria-hidden>, </span>
              <AccessScopeSummary scopes={props.scopes} label={gt`Client scopes`} />
            </>
          )}
        </p>
      </div>
      <span className="shrink-0 text-xs text-muted-foreground">{props.state}</span>
      {props.onRevoke === undefined ? null : (
        <Button
          size="sm"
          variant="destructive-outline"
          aria-label={gt`Revoke on ${{ environment: environment.label }}`}
          onClick={props.onRevoke}
        >
          {gt`Revoke`}
        </Button>
      )}
    </div>
  );
}
