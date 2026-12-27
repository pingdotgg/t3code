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
  linkRowKey,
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
  PlugIcon,
  PlusIcon,
  SmartphoneIcon,
  TabletIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import {
  AccessRevokeDialog,
  deviceRevokeRun,
  offerApproval,
  otherClientsRevokeRun,
  type RevokeStep,
  sessionRevokeRun,
} from "./AccessRevokeDialog";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { openUseInAnotherApp } from "../mcp/useInAnotherAppDialogStore";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  AccessScopeSummary,
  type CreatedPairingLink,
  PairingLinkListRow,
} from "./AuthorizedClientsSettings";
import { useBroadcastModeEnabled } from "../../hooks/useBroadcastMode";
import { accessEnvironmentsAtom, refreshAccess } from "./accessEnvironments";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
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

/** Every client once, with where it can connect, for one environment or for all of them. */
export function AccessClientsSettings(props: {
  readonly environmentId: EnvironmentId | null;
  /** Shows the environment a device waits on, where it can be approved. */
  readonly onOpenRequest: (environmentId: EnvironmentId) => void;
  /** Asks which environment a new link is for. One environment brings its own `createLink`. */
  readonly onCreateLink: (environmentId: EnvironmentId) => void;
  readonly createLink?: ReactNode;
  /** What this page knows about sharing the links it created. */
  readonly sharing?: PairingLinkSharing;
}) {
  const gt = useGT();
  const m = useMessages();
  const access = useAccessClients(props.environmentId);
  const { environments, rows } = access;
  const [openKey, setOpenKey] = useState<string | null>(null);
  // A link opens for sharing as soon as the environment lists it. One that this client may not list
  // opens at once, from what the page knows, because its code is shown nowhere else.
  const [shared, setShared] = useState<{
    readonly key: string;
    readonly from: "list" | "page" | "ended";
  } | null>(null);
  const newest = props.sharing?.newestLink ?? null;
  const newestKey =
    newest === null || props.environmentId === null
      ? null
      : linkRowKey(props.environmentId, newest.id);
  const sharedFrom = shared !== null && shared.key === newestKey ? shared.from : null;
  const newestListed = rows.some(({ key }) => key === newestKey);
  const unlistedIn =
    newest === null
      ? undefined
      : environments.find(
          ({ environmentId, read }) =>
            // Offline, no environment says what this client may see, so the open link stays.
            (sharedFrom === "page" ? read !== "ready" : read === "denied") &&
            sharedFrom !== "ended" &&
            Date.parse(newest.expiresAt) > toServerClock(environmentId, access.nowMs),
        );
  if (newestKey !== null && sharedFrom === null && (unlistedIn !== undefined || newestListed)) {
    setShared({ key: newestKey, from: unlistedIn === undefined ? "list" : "page" });
    setOpenKey(newestKey);
  } else if (
    newestKey !== null &&
    (sharedFrom === "list" || sharedFrom === "page") &&
    !newestListed &&
    environments.some(({ read }) => read === "ready")
  ) {
    setShared({ key: newestKey, from: "ended" });
  }
  const columns = accessColumns(environments);
  const [revokeStep, setRevokeStep] = useState<RevokeStep | null>(null);
  const revocable = otherClientsTargets(environments, access.deviceKey);
  const linkable = environments.filter(({ online, canCreateLink }) => online && canCreateLink);
  const single = props.environmentId;
  const unread = environments.filter(({ failure }) => failure !== null);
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
        description={gt`Every device and browser that can connect, and when each environment last saw it.`}
        headerAction={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {single === null ? null : (
              <Button size="xs" variant="outline" onClick={() => openUseInAnotherApp(single)}>
                <PlugIcon aria-hidden className="size-3" />
                <T>Use in another app (MCP)</T>
              </Button>
            )}
            {revocable.length === 0 ? null : (
              <Button
                size="xs"
                variant="destructive-outline"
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
                {gt`Sign out all other clients`}
              </Button>
            )}
            {single !== null ? (
              props.createLink
            ) : linkable.length === 0 ? null : (
              <Menu>
                <MenuTrigger render={<Button size="xs" />}>
                  <PlusIcon aria-hidden className="size-3" />
                  <T>Create link</T>
                </MenuTrigger>
                <MenuPopup align="end">
                  {linkable.map(({ environmentId, label, machine }) => (
                    <MenuItem key={environmentId} onClick={() => props.onCreateLink(environmentId)}>
                      <EnvironmentMachineIcon aria-hidden kind={machine} className="size-3.5" />
                      <span dir={textDirection(label)}>{label}</span>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            )}
          </div>
        }
      >
        {unread.map(({ environmentId, label, failure, retrying }) => (
          <SettingsRow
            key={environmentId}
            title={label}
            description={gt`Couldn't check who has access`}
            status={
              <span className="block text-destructive">
                {errorDisplayMessage(failure?.error, m) ?? gt`The environment request failed.`}
              </span>
            }
            control={
              <Button
                size="xs"
                variant="outline"
                disabled={retrying}
                onClick={() => refreshAccess(environmentId)}
              >
                {retrying ? gt`Checking…` : gt`Try again`}
              </Button>
            }
          />
        ))}
        {rows.length > 0 ? (
          <ClientsTable rows={rows} environments={columns} onOpen={open} />
        ) : empty === null ? null : (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4" dir={textDirection(empty)}>
            {empty}
          </p>
        )}
      </SettingsSection>
      {notes.length > 0 ? (
        <div className="-mt-3.5 space-y-1 px-3 text-xs text-muted-foreground sm:px-4">
          {notes.map((note) => (
            <p key={note} dir={textDirection(note)}>
              {note}
            </p>
          ))}
        </div>
      ) : null}
      <AccessRevokeDialog step={revokeStep} onStep={setRevokeStep} />
      <Dialog open={openKey !== null} onOpenChange={(next) => next || setOpenKey(null)}>
        <DialogPopup>
          {openKey === null ? null : openKey === newestKey &&
            newest !== null &&
            unlistedIn !== undefined ? (
            <LinkDetails
              environment={unlistedIn}
              link={newest}
              sharing={props.sharing}
              onRevoked={() => setOpenKey((current) => (current === openKey ? null : current))}
            />
          ) : (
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

function ClientsTable(props: {
  readonly rows: ReadonlyArray<AccessClientRow>;
  readonly environments: ReadonlyArray<AccessEnvironment>;
  readonly onOpen: (row: AccessClientRow) => void;
}) {
  const gt = useGT();
  const { environments } = props;
  const groups = [
    {
      title: gt`Devices`,
      rows: props.rows.filter(({ kind }) => kind !== "sessions" && kind !== "link"),
    },
    {
      title: gt`Other clients`,
      rows: props.rows.filter(({ kind }) => kind === "sessions"),
    },
    {
      title: gt`Pairing links`,
      rows: props.rows.filter(({ kind }) => kind === "link"),
    },
  ].filter(({ rows }) => rows.length > 0);
  return (
    <div
      className="overflow-hidden rounded-[inherit] [--table-min-width:calc(10rem+var(--environments)*8rem)] sm:[--table-min-width:calc(18rem+var(--environments)*8rem)]"
      style={{ "--environments": environments.length } as CSSProperties}
    >
      <Table layout="fixed" aria-label={gt`Clients`}>
        <colgroup>
          <col className="w-40 sm:w-72" />
          {environments.map(({ environmentId }) => (
            <col key={environmentId} />
          ))}
        </colgroup>
        <TableHeader>
          <TableRow>
            <StickyCell header>{gt`Client`}</StickyCell>
            {environments.map((environment) => (
              <TableHead key={environment.environmentId} scope="col">
                <SharedTooltipTrigger
                  render={
                    <span className="flex min-w-0 items-center gap-1.5">
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={environment.machine}
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 truncate" dir={textDirection(environment.label)}>
                        {environment.label}
                      </span>
                    </span>
                  }
                  label={environment.label}
                />
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        {groups.map(({ title, rows }, index) => (
          <TableBody key={title} data-broadcast-private>
            {groups.length > 1 ? (
              <tr className={cn("border-b bg-muted/20", index > 0 && "border-t")}>
                <th
                  scope="rowgroup"
                  colSpan={environments.length + 1}
                  className="py-1.5 text-left font-medium text-muted-foreground"
                >
                  <span className="sticky left-0 px-3 sm:px-4">{title}</span>
                </th>
              </tr>
            ) : null}
            {rows.map((row) => (
              // The name's button is what keyboards and screen readers use; its click lands here.
              <TableRow
                key={row.key}
                className="group/row cursor-pointer"
                onClick={() => props.onOpen(row)}
              >
                <StickyCell>
                  <ClientName row={row} />
                </StickyCell>
                {environments.map((environment) => (
                  <TableCell key={environment.environmentId}>
                    <AccessState row={row} environment={environment} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        ))}
      </Table>
    </div>
  );
}

/** Stays put while the environments scroll under it, so it paints the card's own background. */
function StickyCell(props: { readonly header?: boolean; readonly children: ReactNode }) {
  const Cell = props.header ? "th" : "td";
  return (
    <Cell
      {...(props.header ? { scope: "col" } : {})}
      className="sticky left-0 z-10 h-10 bg-background p-0 text-left align-middle font-medium text-foreground before:absolute before:inset-0 before:bg-card/40 after:absolute after:inset-0 group-hover/row:after:bg-muted/50"
    >
      <div className="relative z-10 px-3 py-2 sm:px-4">{props.children}</div>
    </Cell>
  );
}

function ClientName({ row }: { readonly row: AccessClientRow }) {
  const Icon = row.kind === "link" ? LinkIcon : CLIENT_ICONS[row.deviceType];
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      {row.machine === null ? (
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <EnvironmentMachineIcon
          aria-hidden
          kind={row.machine}
          className="size-4 shrink-0 text-muted-foreground"
        />
      )}
      <span className="min-w-0 flex-1">
        <button
          type="button"
          aria-haspopup={row.kind === "request" ? undefined : "dialog"}
          className="-mx-1 block max-w-full cursor-pointer truncate rounded-sm px-1 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          dir={textDirection(row.name)}
        >
          {row.name}
        </button>
        {row.detail === undefined ? null : (
          <span
            className={
              row.detailTone === "warning"
                ? "block truncate font-normal text-warning-foreground"
                : "block truncate font-normal text-muted-foreground"
            }
          >
            {row.detail}
          </span>
        )}
      </span>
    </span>
  );
}

function AccessState(props: {
  readonly row: AccessClientRow;
  readonly environment: AccessEnvironment;
}) {
  const m = useMessages();
  const state = matrixState(props.row, props.environment);
  const label = m(matrixStateLabel(state));
  if (props.row.kind === "link" && props.row.link !== null && state.kind === "time") {
    return (
      <LinkTimeLeft
        environmentId={props.environment.environmentId}
        expiresAt={props.row.link.expiresAt}
      />
    );
  }
  if (state.kind === "none") {
    return (
      <span className="text-muted-foreground/60">
        <span aria-hidden>–</span>
        <span className="sr-only">{label}</span>
      </span>
    );
  }
  if (state.kind === "time" && state.now) {
    return (
      <span className="inline-flex items-center gap-1.5 font-medium">
        <span aria-hidden className="size-1.5 rounded-full bg-success" />
        {label}
      </span>
    );
  }
  return (
    <span
      className={state.kind === "waiting" ? "text-warning-foreground" : "text-muted-foreground"}
    >
      {label}
    </span>
  );
}

/** Counts down by itself, so the table doesn't redraw every second. */
function LinkTimeLeft(props: {
  readonly environmentId: EnvironmentId;
  readonly expiresAt: string;
}) {
  const m = useMessages();
  const nowMs = toServerClock(props.environmentId, useNowSecond());
  return (
    <span className="text-muted-foreground">
      {m(openLinkLeft(Date.parse(props.expiresAt) - nowMs))}
    </span>
  );
}

export interface PairingLinkSharing {
  readonly newestLink: CreatedPairingLink | null;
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
  readonly environment: AccessEnvironment;
  readonly link: NonNullable<AccessClientRow["link"]> | CreatedPairingLink;
  readonly sharing: PairingLinkSharing | undefined;
  /** For a link that no list drops once it is revoked. */
  readonly onRevoked?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const broadcasting = useBroadcastModeEnabled();
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const { environment, link, sharing } = props;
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
    if (result._tag === "Success") return props.onRevoked?.();
    if (isAtomCommandInterrupted(result)) return;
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
            pairingLink={link}
            mayBeUsed={environment.read !== "ready"}
            credential={sharing?.credentials.get(link.id)}
            defaultShareOpen={sharing?.newestLink?.id === link.id}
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

  if (row.kind === "link") {
    const environment = row.places[0]?.environment;
    return row.link === null || environment === undefined ? null : (
      <LinkDetails environment={environment} link={row.link} sharing={props.sharing} />
    );
  }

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
            className="px-3 text-xs whitespace-pre-line text-muted-foreground sm:px-4"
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
    <div className="flex items-center gap-3 px-3 py-3 sm:px-4">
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
              <span aria-hidden> · </span>
              <AccessScopeSummary scopes={props.scopes} label={gt`Client scopes`} />
            </>
          )}
        </p>
      </div>
      <span className="shrink-0 text-xs text-muted-foreground">{props.state}</span>
      {props.onRevoke === undefined ? null : (
        <Button
          size="xs"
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
