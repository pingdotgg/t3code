import { useAtomValue } from "@effect/atom-react";
import {
  accessColumns,
  accessFailureMessage,
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessPlaceDetails,
  accessPlaceLabel,
  accessPlacesKey,
  buildAccessClientRows,
  clientPageNote,
  createAccessEnvironmentsAtom,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  deviceRevocationFailure,
  emptyAccessNote,
  hiddenAccessNote,
  offlineAccessNote,
  revokeDevice,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import { matrixState, matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type M, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  GlobeIcon,
  type LucideIcon,
  MonitorIcon,
  SmartphoneIcon,
  TabletIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { useEnvironments } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { textDirection } from "../../textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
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

const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});

function useAccessClients() {
  const m = useMessages();
  const { environments: known } = useEnvironments();
  const reported = useAtomValue(accessEnvironmentsAtom);
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  // Two machines can share a name; the picker tells them apart the same way.
  const environments = reported.map((environment) => {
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

/** Every client once, with where it can connect. The other view manages one environment. */
export function AccessClientsSettings(props: {
  /** Shows the environment a device waits on, where it can be approved. */
  readonly onOpenRequest: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const access = useAccessClients();
  const { environments, rows } = access;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const columns = accessColumns(environments);
  const unread = environments.filter(({ failure }) => failure !== null);
  const emptyNote = rows.length > 0 ? null : emptyAccessNote(environments);
  const empty = emptyNote === null ? null : m(emptyNote);
  const notes = [offlineAccessNote(environments), hiddenAccessNote(environments)]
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
      <Dialog open={openKey !== null} onOpenChange={(next) => next || setOpenKey(null)}>
        <DialogPopup>
          {openKey === null ? null : (
            <ClientDetails
              key={openKey}
              clientKey={openKey}
              access={access}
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
      rows: props.rows.filter(({ kind }) => kind !== "sessions"),
    },
    {
      title: gt`Other clients`,
      rows: props.rows.filter(({ kind }) => kind === "sessions"),
    },
  ].filter(({ rows }) => rows.length > 0);
  return (
    <div
      className="overflow-hidden rounded-[inherit] [--table-min-width:calc(10rem+var(--environments)*8rem)] sm:[--table-min-width:calc(18rem+var(--environments)*8rem)]"
      style={{ "--environments": environments.length } as CSSProperties}
    >
      <Table layout="fixed" aria-label={gt`Clients on every environment`}>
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
  const Icon = CLIENT_ICONS[row.deviceType];
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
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

/** One step of a revoke: a question, or what went wrong with a way to try the rest again. */
interface RevokeStep {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  readonly failed: boolean;
  /** The next step, or null once nothing is left to do. */
  readonly run: () => Promise<RevokeStep | null>;
}

const deviceRevokeRun =
  (
    revocation: DeviceRevocation,
    environments: ReadonlyArray<AccessEnvironment>,
    copy: { readonly m: M; readonly retry: string },
  ): RevokeStep["run"] =>
  async () => {
    const outcome = await revokeDevice(revocation, environments, {
      isConnected: (environmentId) =>
        appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)
          ?.connection.phase === "connected",
      canWrite: (environmentId) => readEnvironmentScope(environmentId, AuthAccessWriteScope),
      revoke: (environmentId, proofKeyThumbprint) =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeConnectDevice,
          { environmentId, input: { proofKeyThumbprint } },
          { reportFailure: false },
        ),
    });
    const failure = deviceRevocationFailure(outcome, revocation.name, copy.m);
    return failure === null
      ? null
      : {
          ...failure,
          confirm: copy.retry,
          failed: true,
          run: deviceRevokeRun(
            revocation,
            outcome.failed.map(({ environment }) => environment),
            copy,
          ),
        };
  };

const sessionRevokeRun =
  (
    place: AccessPlace,
    copy: {
      readonly m: M;
      readonly title: string;
      readonly retry: string;
      readonly denied: string;
      readonly unknown: string;
    },
  ): RevokeStep["run"] =>
  async () => {
    const { environmentId, label } = place.environment;
    const failed = (message: string): RevokeStep => ({
      title: copy.title,
      message,
      confirm: copy.retry,
      failed: true,
      run: sessionRevokeRun(place, copy),
    });
    if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) return failed(copy.denied);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokeClient,
      { environmentId, input: { sessionId: place.sessions[0]!.sessionId } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return null;
    const reason = isAtomCommandInterrupted(result)
      ? null
      : accessFailureMessage(squashAtomCommandFailure(result), label, copy.m);
    return failed(reason ?? copy.unknown);
  };

function ClientDetails(props: {
  readonly clientKey: string;
  readonly access: ReturnType<typeof useAccessClients>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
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
  const formatDate = (iso: string) => formatAccessTimestamp(iso, timestampFormat);

  if (row === undefined) {
    return (
      <>
        <DialogHeader>
          <DialogTitle dir={name === undefined ? undefined : textDirection(name)}>
            {name ?? gt`Client`}
          </DialogTitle>
          <DialogDescription>
            {gt`This client isn't listed by any connected environment.`}
          </DialogDescription>
        </DialogHeader>
        <RevokeDialog step={step} onStep={setStep} onDone={props.onClose} />
      </>
    );
  }

  const revocation = deviceRevocation(row, environments, deviceKey);
  const note = clientPageNote(row, revocation, m);
  const revokeOn = (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    setStep({
      step: {
        ...deviceRevocationCopy(confirmed, row, m),
        failed: false,
        run: deviceRevokeRun(confirmed, targets, { m, retry: gt`Try again` }),
      },
      last: targets.length === row.places.length,
    });
  };
  const revokeSession = (place: AccessPlace) => {
    setStep({
      step: {
        ...sessionRevocationCopy(place, row.places.length - 1, formatDate, m),
        confirm: gt`Revoke`,
        failed: false,
        run: sessionRevokeRun(place, {
          m,
          title: gt`Could not revoke client access`,
          retry: gt`Try again`,
          denied: gt`This connection does not have permission to manage access.`,
          unknown: gt`The action could not be completed. Try again.`,
        }),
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
                details={accessPlaceDetails(place, row.kind, formatDate, m)}
                state={accessPlaceLabel(place, nowMs, m)}
                onRevoke={revoke}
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
      {revocation !== null && revocation.targets.length > 1 ? (
        <DialogFooter>
          <Button
            variant="destructive-outline"
            onClick={() => revokeOn(revocation, revocation.targets)}
          >
            {gt`Revoke on ${{ count: revocation.targets.length }} environments`}
          </Button>
        </DialogFooter>
      ) : null}
      <RevokeDialog step={step} onStep={setStep} onDone={props.onClose} />
    </>
  );
}

function PlaceRow(props: {
  readonly environment: AccessEnvironment;
  readonly details: string;
  readonly state: string;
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

function RevokeDialog(props: {
  readonly step: { readonly step: RevokeStep; readonly last: boolean } | null;
  readonly onStep: (next: { readonly step: RevokeStep; readonly last: boolean } | null) => void;
  /** Runs once the client has nothing left to revoke. */
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { step: current } = props;
  const confirm = async () => {
    if (current === null) return;
    setBusy(true);
    const next = await current.step.run();
    setBusy(false);
    props.onStep(next === null ? null : { step: next, last: current.last });
    if (next === null && current.last) props.onDone();
  };
  return (
    <AlertDialog
      open={current !== null}
      onOpenChange={(open) => {
        if (!open && !busy) props.onStep(null);
      }}
    >
      {current === null ? null : (
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle dir={textDirection(current.step.title)}>
              {current.step.title}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block whitespace-pre-line" dir={textDirection(current.step.message)}>
                {current.step.message}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              {current.step.failed ? gt`Close` : gt`Cancel`}
            </AlertDialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
              {busy ? <Spinner size="sm" /> : null}
              {current.step.confirm}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      )}
    </AlertDialog>
  );
}
