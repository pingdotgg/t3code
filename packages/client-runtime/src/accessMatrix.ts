import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthAccessStreamEvent,
  type AuthConnectDevice,
  type AuthRevokeConnectDeviceInput,
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  type AuthClientMetadata,
  type AuthSessionState,
  AuthTerminalOperateScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg, type Msg, part, plural } from "gt-i18n";

import { toServerClock } from "./clock.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { managedCapabilityDenial } from "./contractLabels.ts";
import {
  type AccessClientSession,
  type AccessPairingLink,
  canRevokeOtherClients,
  clientSessionName,
  type EnvironmentAccessLists,
  environmentAccessLists,
  isClientSessionLive,
  isConnectClientSession,
  matchingPairingScopePreset,
  revokeClientConsequence,
  revokesConnectDevices,
} from "./environmentAccess.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixEnvironment,
  type MatrixRow,
  type MatrixState,
  matrixStateLabel,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { formatRelativeTimeLabel } from "./relativeTime.ts";
import { environmentRequestFailure } from "./rpc/http.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

// The server's `MCP_CLIENT_SUBJECT` and `LINK_CLIENT_NAME_PREFIX`.
const MCP_CLIENT_SUBJECT = "mcp-client";
const LINKED_MACHINE_PREFIX = "T3 Code · ";

export interface AccessEnvironment extends MatrixEnvironment {
  /** "denied": this client may not see who has access. "pending" also while offline. */
  readonly read: "ready" | "pending" | "failed" | "denied";
  readonly failure: { readonly error: unknown } | null;
  readonly retrying: boolean;
  readonly canWrite: boolean;
  readonly canCreateLink: boolean;
  readonly lists: EnvironmentAccessLists | null;
  /** The host's setting, undefined on older servers. */
  readonly approvalRequired: boolean | undefined;
  /** What this client's own session may do there, null until the environment has said. */
  readonly scopes: ReadonlyArray<AuthEnvironmentScope> | null;
}

interface AccessReads {
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly accessChanges: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: null;
  }) => Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, unknown>>;
}

/** Repeats the read behind an environment's "failed": this client's session check, or the list. */
export function refreshAccessEnvironment(
  registry: AtomRegistry.AtomRegistry,
  reads: AccessReads,
  environmentId: EnvironmentId,
): void {
  const session = reads.sessionStateAtom(environmentId);
  if (registry.get(session)._tag === "Failure") registry.refresh(session);
  else registry.refresh(reads.accessChanges({ environmentId, input: null }));
}

/** Who can reach each environment that is switched on, whatever the Settings filter shows. */
export function createAccessEnvironmentsAtom(
  input: AccessReads & {
    readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  },
): Atom.Atom<ReadonlyArray<AccessEnvironment>> {
  const listsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      // Lost connections are retried within the stream, so a failure is final and the snapshot it
      // still carries is out of date.
      const changes = get(input.accessChanges({ environmentId, input: null }));
      const event = AsyncResult.isSuccess(changes) ? changes.value : null;
      return event?.type === "snapshot" ? environmentAccessLists(event.payload) : null;
    }).pipe(Atom.withLabel(`access-lists:${environmentId}`)),
  );
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AccessEnvironment | null => {
      const presentation = get(input.presentationsAtom).get(environmentId);
      if (presentation === undefined || !presentation.entry.enabled) return null;
      const online = presentation.connection.phase === "connected";
      const config = presentation.serverConfig;
      const sessionResult = online ? get(input.sessionStateAtom(environmentId)) : null;
      const session =
        sessionResult === null || sessionResult._tag === "Failure"
          ? null
          : AsyncResult.getOrElse(sessionResult, () => null);
      const canRead = session !== null && sessionGrantsScope(session, AuthAccessReadScope);
      const canWrite = session !== null && sessionGrantsScope(session, AuthAccessWriteScope);
      const changes = canRead ? get(input.accessChanges({ environmentId, input: null })) : null;
      const lists = canRead ? get(listsAtom(environmentId)) : null;
      const failed =
        lists !== null
          ? null
          : sessionResult?._tag === "Failure"
            ? sessionResult
            : changes?._tag === "Failure"
              ? changes
              : null;
      return {
        environmentId,
        label: presentation.entry.target.label,
        machine: resolveEnvironmentMachineKind(config),
        online,
        read:
          lists !== null
            ? "ready"
            : failed !== null
              ? "failed"
              : session !== null && !canRead
                ? "denied"
                : "pending",
        failure: failed === null ? null : { error: Cause.squash(failed.cause) },
        retrying: failed?.waiting ?? false,
        canWrite,
        canCreateLink:
          canWrite && managedCapabilityDenial(config?.managedPolicy, "remoteClients") === undefined,
        lists,
        approvalRequired: config?.settings.requireConnectDeviceApproval,
        scopes:
          session === null
            ? null
            : AUTH_SCOPE_OPTIONS.flatMap(({ scope }) =>
                sessionGrantsScope(session, scope) ? [scope] : [],
              ),
      };
    }).pipe(Atom.withLabel(`access-environment:${environmentId}`)),
  );
  return Atom.make((get) =>
    [...get(input.presentationsAtom).keys()].flatMap((id) => get(environmentAtom(id)) ?? []),
  ).pipe(Atom.withLabel("access-environments"));
}

/** What one environment reports about a client: its sessions, or a standing approval. */
export interface AccessPlace {
  readonly environment: AccessEnvironment;
  /** The one connected last comes first. */
  readonly sessions: ReadonlyArray<AccessClientSession>;
  /** The T3 Connect approval, which lets a device in even while it has no session. */
  readonly approved: AuthConnectDevice | null;
}

interface Client {
  /** Null for a session the environment names no key for. */
  readonly proofKey: string | null;
  /** See `AccessClientRow.deviceId`. */
  readonly deviceId?: string | null;
  readonly self: boolean;
  readonly place: AccessPlace;
}

const lastConnectedMs = (session: AccessClientSession) =>
  isClientSessionLive(session)
    ? Number.POSITIVE_INFINITY
    : session.lastConnectedAt === null
      ? Number.NEGATIVE_INFINITY
      : Date.parse(session.lastConnectedAt);

/**
 * An environment's clients. Sessions are one client only when they share a device key. `deviceKey`
 * is this device's own; an environment's word for which key this device has is never taken.
 * `sharedKeys` are held by several devices, which `client.deviceId` tells apart.
 */
function environmentClients(
  environment: AccessEnvironment,
  deviceKey: string | null,
  sharedKeys: ReadonlySet<string>,
): Client[] {
  const { lists } = environment;
  if (lists === null) return [];
  const own: AccessClientSession[] = [];
  const byKey = new Map<string, AccessClientSession[]>();
  const clients: Client[] = [];
  const ownId = lists.clientSessions.find(({ current }) => current)?.client.deviceId;
  const others = new Map<string, { readonly key: string; readonly deviceId: string | null }>();
  for (const session of lists.clientSessions) {
    const key = session.proofKeyThumbprint;
    const deviceId = session.client.deviceId ?? null;
    const otherDevice = deviceId !== null && ownId !== undefined && deviceId !== ownId;
    if (session.current || (key !== undefined && key === deviceKey && !otherDevice)) {
      own.push(session);
    } else if (key === undefined) {
      clients.push({
        proofKey: null,
        self: false,
        place: { environment, sessions: [session], approved: null },
      });
    } else {
      const shared = sharedKeys.has(key) || key === deviceKey;
      const device = shared ? `${key}:${deviceId ?? ""}` : key;
      if (shared) others.set(device, { key, deviceId });
      byKey.set(device, [...(byKey.get(device) ?? []), session]);
    }
  }
  const approvals = new Map(
    lists.connectDevices?.map((device) => [device.proofKeyThumbprint, device]),
  );
  const ownApproval = deviceKey === null ? undefined : approvals.get(deviceKey);
  const recent = (sessions: ReadonlyArray<AccessClientSession>) =>
    [...sessions].sort((left, right) => lastConnectedMs(right) - lastConnectedMs(left) || 0);
  if (own.length > 0 || ownApproval !== undefined) {
    clients.push({
      proofKey: deviceKey,
      self: true,
      place: { environment, sessions: recent(own), approved: ownApproval ?? null },
    });
  }
  const splitKeys = new Set([...others.values()].map(({ key }) => key));
  for (const device of new Set([...byKey.keys(), ...approvals.keys()])) {
    if (device === deviceKey || splitKeys.has(device)) continue;
    const { key, deviceId } = others.get(device) ?? { key: device };
    clients.push({
      proofKey: key,
      ...(deviceId === undefined ? {} : { deviceId }),
      self: false,
      place: {
        environment,
        sessions: recent(byKey.get(device) ?? []),
        approved: approvals.get(key) ?? null,
      },
    });
  }
  return clients;
}

/** Keys whose sessions name more than one device, as after iOS copied a key to a new phone. */
function keysOnSeveralDevices(environments: ReadonlyArray<AccessEnvironment>): ReadonlySet<string> {
  const devices = new Map<string, string>();
  const shared = new Set<string>();
  for (const { proofKeyThumbprint: key, client } of environments.flatMap(
    ({ lists }) => lists?.clientSessions ?? [],
  )) {
    if (key === undefined || client.deviceId === undefined) continue;
    if ((devices.get(key) ?? client.deviceId) !== client.deviceId) shared.add(key);
    devices.set(key, client.deviceId);
  }
  return shared;
}

/** When a client last connected to a place, on this device's clock so that places compare. */
const placeConnectedMs = ({ environment, sessions: [session] }: AccessPlace) =>
  session === undefined
    ? Number.NEGATIVE_INFINITY
    : lastConnectedMs(session) - toServerClock(environment.environmentId, 0);

const latestPlace = (places: ReadonlyArray<AccessPlace>) =>
  places.reduce((left, right) => (placeConnectedMs(right) > placeConnectedMs(left) ? right : left));

/** The name an environment has for a client. */
function accessPlaceName(
  { sessions, approved }: Pick<AccessPlace, "sessions" | "approved">,
  resolve: M,
): string {
  const session = sessions[0];
  return session === undefined ? deviceName(approved, resolve) : clientSessionName(session);
}

/** What a T3 Connect device calls itself. */
const deviceName = (
  device: { readonly client?: AuthClientMetadata | undefined } | null | undefined,
  resolve: M,
) =>
  device?.client?.label ??
  device?.client?.os ??
  device?.client?.browser ??
  resolve(msg("Unknown device"));

const isLive = ({ sessions }: AccessPlace) => sessions.some(isClientSessionLive);

const serverNow = (environment: MatrixEnvironment, nowMs: number) =>
  toServerClock(environment.environmentId, nowMs);

/** Whether a place is only remembered, because its environment stopped answering. */
const isUnanswered = ({ environment }: AccessPlace) => environment.read !== "ready";

/** What a client's page says about its access to an environment. */
export const accessPlaceLabel = (place: AccessPlace, nowMs: number, resolve: M): string =>
  resolve(
    isUnanswered(place)
      ? msg({ context: "whether a client still has access" })`Unknown`
      : accessPlaceState(place, nowMs, resolve).text,
  );

/** When a client last connected to an environment, or that it can without ever having. */
function accessPlaceState(
  place: AccessPlace,
  nowMs: number,
  resolve: M,
): { readonly kind: "on"; readonly text: string | Msg } | Extract<MatrixState, { kind: "time" }> {
  if (isLive(place)) {
    return { kind: "time", now: true, text: msg({ context: "a client is connected" })`Now` };
  }
  const last = place.sessions[0]?.lastConnectedAt;
  return last == null
    ? { kind: "on", text: msg("Can connect") }
    : {
        kind: "time",
        now: false,
        text: formatRelativeTimeLabel(last, resolve, serverNow(place.environment, nowMs)),
      };
}

/** What one environment says about a client on its page: name, address, and when it paired. */
export function accessPlaceDetails(
  place: AccessPlace,
  kind: AccessClientRow["kind"],
  formatDate: (iso: string) => string,
  resolve: M,
): string {
  const [session] = place.sessions;
  const address = session?.client.ipAddress;
  return [
    // The sessions on a look-alikes page share their name, which is its title.
    kind === "sessions" ? null : accessPlaceName(place, resolve),
    address,
    kind === "sessions" && session !== undefined
      ? resolve(msg`Paired ${{ date: formatDate(session.issuedAt) }}`)
      : null,
    place.sessions.length > 1 ? sessionCount(place.sessions.length, resolve) : null,
  ]
    .filter((part) => typeof part === "string")
    .join(" · ");
}

/** `accessPlaceDetails` cut to what fits one line on a phone. */
export function accessPlaceSummary(
  { sessions }: AccessPlace,
  kind: AccessClientRow["kind"],
  formatDate: (iso: string) => string,
  resolve: M,
): string | null {
  const [session] = sessions;
  if (session === undefined) return null;
  return kind === "sessions"
    ? resolve(msg`Paired ${{ date: formatDate(session.issuedAt) }}`)
    : sessions.length > 1
      ? sessionCount(sessions.length, resolve)
      : (session.client.ipAddress ?? null);
}

/** What a client's page explains about it, or null when its rows say enough. */
export function clientPageNote(
  row: AccessClientRow,
  revocation: DeviceRevocation | null,
  resolve: M,
): string | null {
  const lines: Array<string | Msg> = [];
  const unanswered = row.places.filter(isUnanswered).map(({ environment }) => environment);
  if (unanswered.length > 0) {
    lines.push(
      msg`May still have access to ${{ environments: labels([...new Set(unanswered)]) }}.`,
    );
  }
  const locked =
    revocation?.locked ??
    (row.kind === "sessions"
      ? row.places
          .filter((place) => !isUnanswered(place) && !place.environment.canWrite)
          .map(({ environment }) => environment)
      : []);
  if (row.kind === "device" && revocation === null) {
    // A browser without secure storage or a secure address has no key to compare with.
    lines.push(msg("This may be the device you're using."));
  } else if (row.kind === "self") {
    lines.push(msg("You can't revoke the device you're using."));
  } else if (row.kind === "sessions" && row.machine === null && row.places.length > 1) {
    lines.push(msg("They look the same, but may be different devices."));
  } else if (locked.length > 0) {
    lines.push(msg`You can't revoke clients on ${{ environments: labels(locked) }}.`);
  }
  return lines.length === 0 ? null : lines.map((line) => resolve(line)).join("\n");
}

/**
 * A client's row for its open page. `seen` is what the page showed before: an environment that has
 * stopped answering since keeps its place there, because the client may still have access to it.
 */
export function withUnansweredPlaces(
  row: AccessClientRow | undefined,
  seen: AccessClientRow | undefined,
  environments: ReadonlyArray<AccessEnvironment>,
): AccessClientRow | undefined {
  const unanswered = (seen?.places ?? []).flatMap((place): AccessPlace[] => {
    const environment = environments.find(
      ({ environmentId }) => environmentId === place.environment.environmentId,
    );
    return environment?.read === "pending" || environment?.read === "failed"
      ? [{ ...place, environment }]
      : [];
  });
  const base = row ?? seen;
  return base === undefined || (row === undefined && unanswered.length === 0)
    ? undefined
    : { ...base, places: [...(row?.places ?? []), ...unanswered] };
}

/** Changes when a client's page has other places to remember. */
export const accessPlacesKey = (row: AccessClientRow | undefined): string =>
  JSON.stringify(
    row?.places.map(({ environment, sessions, approved }) => [
      environment.environmentId,
      approved !== null,
      ...sessions.map(({ sessionId }) => sessionId),
    ]) ?? null,
  );

export interface AccessClientRow extends MatrixRow {
  /**
   * "self": this device. "device": one device key. "sessions": sessions without a key that look
   * alike, one per place, and which may be different devices. "request": waits for approval.
   * "link": a pairing link nobody has used yet.
   */
  readonly kind: "self" | "device" | "sessions" | "request" | "link";
  readonly deviceType: AuthClientMetadata["deviceType"];
  /** The icon of a row that is another machine linked to these, see `linkedMachineName`. */
  readonly machine: AccessEnvironment["machine"] | null;
  readonly proofKey: string | null;
  /**
   * Which of the devices that hold `proofKey` this is, null for sessions that name none. Absent
   * when only one device is known to hold it.
   */
  readonly deviceId?: string | null;
  readonly places: ReadonlyArray<AccessPlace>;
  /** The second line where the row has no columns. */
  readonly note: { readonly tone: "warning" | "muted"; readonly text: string } | null;
  /** What a "request" or "link" row stands for. */
  readonly link: AccessPairingLink | null;
}

/** The environments that get a column: reachable, and willing to say who has access. */
export const accessColumns = (environments: ReadonlyArray<AccessEnvironment>) =>
  environments.filter(({ online, read }) => online && read !== "denied");

const canOperate = (session: AccessClientSession) =>
  session.scopes.includes(AuthTerminalOperateScope) ||
  session.scopes.includes(AuthOrchestrationOperateScope);

/** The key of a device's row, for opening its page. */
export const deviceRowKey = (proofKeyThumbprint: string) => `device:${proofKeyThumbprint}`;

/**
 * Every client once: what waits for approval, this device, the others by name, then the pairing
 * links still open.
 */
export function buildAccessClientRows(
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
  nowMs: number,
  resolve: M,
): AccessClientRow[] {
  const columns = accessColumns(environments);
  const single = columns.length === 1;
  const groups = new Map<
    string,
    Pick<AccessClientRow, "key" | "kind" | "proofKey" | "deviceId"> & {
      readonly places: AccessPlace[];
    }
  >();
  const requests: AccessClientRow[] = [];
  const links: AccessClientRow[] = [];
  const statesOf = (
    has: (environment: AccessEnvironment) => MatrixState | undefined,
  ): ReadonlyMap<EnvironmentId, MatrixState> =>
    new Map(
      columns.map((environment) => [
        environment.environmentId,
        environment.read === "ready"
          ? (has(environment) ?? { kind: "none", text: msg("No access") })
          : { kind: "unknown", failed: environment.read === "failed" },
      ]),
    );

  const sharedKeys = keysOnSeveralDevices(columns);
  for (const environment of columns) {
    for (const { proofKey, deviceId, self, place } of environmentClients(
      environment,
      deviceKey,
      sharedKeys,
    )) {
      const kind = self ? "self" : proofKey === null ? "sessions" : "device";
      const key = self
        ? "self"
        : proofKey === null
          ? `sessions:${lookAlikeKey(place.sessions[0]!)}`
          : deviceId === undefined
            ? deviceRowKey(proofKey)
            : `${deviceRowKey(proofKey)}:${deviceId ?? ""}`;
      const group = groups.get(key) ?? {
        key,
        kind,
        proofKey,
        ...(deviceId === undefined ? {} : { deviceId }),
        places: [],
      };
      group.places.push(place);
      groups.set(key, group);
    }
    for (const link of openRequests(environment, nowMs)) {
      const client = link.connectDeviceRequest?.client;
      requests.push({
        key: `request:${environment.environmentId}:${link.id}`,
        kind: "request",
        name: deviceName({ client }, resolve),
        detail: resolve(msg("Wants access")),
        detailTone: "warning",
        note: {
          tone: "warning",
          text: single
            ? resolve(msg("Wants access"))
            : resolve(msg`Wants access to ${{ environment: environment.label }}`),
        },
        link,
        count: null,
        deviceType: client?.deviceType ?? "unknown",
        machine: null,
        proofKey: null,
        places: [{ environment, sessions: [], approved: null }],
        states: statesOf((column) => (column === environment ? { kind: "waiting" } : undefined)),
        added: new Set(),
      });
    }
    for (const link of openLinks(environment, nowMs)) {
      const left = openLinkLeft(Date.parse(link.expiresAt) - serverNow(environment, nowMs));
      const open = resolve(msg("Pairing link open"));
      links.push({
        key: linkRowKey(environment.environmentId, link.id),
        kind: "link",
        name: link.label ?? resolve(msg("Pairing link")),
        detail: open,
        note: { tone: "muted", text: single ? open : `${open} · ${resolve(left)}` },
        count: single ? left : environment.label,
        link,
        deviceType: "unknown",
        machine: null,
        proofKey: null,
        places: [{ environment, sessions: [], approved: null }],
        states: statesOf((column) =>
          column === environment ? { kind: "time", now: false, text: left } : undefined,
        ),
        added: new Set([environment.environmentId]),
      });
    }
  }

  const rows = [...groups.values()].map((group): AccessClientRow => {
    const { key, kind, proofKey, places } = group;
    const best = latestPlace(places);
    const linked = linkedMachine(kind, places);
    const limited =
      places.some(({ sessions }) => sessions.length > 0) &&
      places.every(({ sessions }) => !sessions.some(canOperate));
    const marks = [
      ...(linked !== null
        ? [resolve(msg("Linked machine"))]
        : kind === "sessions" && places.length > 1
          ? [sessionCount(places.length, resolve)]
          : []),
      ...(limited ? [resolve(msg({ context: "a client with few permissions" })`Limited`)] : []),
    ];
    const has = new Set(places.map(({ environment }) => environment.environmentId));
    const thisDevice = resolve(msg("This device"));
    return {
      key,
      kind,
      name: linked ?? reportedName(places, resolve),
      ...(kind === "self"
        ? { detail: thisDevice }
        : marks.length > 0
          ? { detail: marks.join(" · ") }
          : {}),
      note:
        kind === "self"
          ? { tone: "muted", text: thisDevice }
          : single
            ? marks.length === 0
              ? null
              : { tone: "muted", text: marks.join(" · ") }
            : {
                tone: "muted",
                text: [
                  ...(linked === null ? [] : [marks[0]!]),
                  activityLabel(best, nowMs, resolve),
                  ...(limited ? [marks.at(-1)!] : []),
                ].join(" · "),
              },
      link: null,
      count: single
        ? accessPlaceState(best, nowMs, resolve).text
        : kind === "sessions" && places.length > 1 && linked === null
          ? sessionCount(places.length, resolve)
          : has.size === 1
            ? places[0]!.environment.label
            : msg`${{ count: has.size }} of ${{ total: columns.length }}`,
      deviceType: (best.sessions[0]?.client ?? best.approved?.client)?.deviceType ?? "unknown",
      machine:
        linked === null
          ? null
          : (environments.find(({ label }) => label === linked)?.machine ?? "server"),
      proofKey,
      ...(group.deviceId === undefined ? {} : { deviceId: group.deviceId }),
      places,
      states: statesOf((environment) => {
        const here = places.filter((place) => place.environment === environment);
        if (here.length === 0) return undefined;
        return accessPlaceState(latestPlace(here), nowMs, resolve);
      }),
      added: has,
    };
  });
  const rank = { request: 0, self: 1, device: 2, sessions: 3, link: 4 } as const;
  return [...requests, ...rows, ...links].sort(
    (left, right) =>
      rank[left.kind] - rank[right.kind] ||
      left.name.localeCompare(right.name) ||
      left.key.localeCompare(right.key),
  );
}

/**
 * The machine a session says it is, for one signed in with the machine-to-machine flow. Only for
 * display: outside agents use the same flow, and any of them can take such a name.
 */
function linkedMachineName(
  session: Pick<AccessClientSession, "subject" | "client">,
): string | null {
  const label = session.client.label;
  return session.subject === MCP_CLIENT_SUBJECT && label?.startsWith(LINKED_MACHINE_PREFIX)
    ? label.slice(LINKED_MACHINE_PREFIX.length).trim() || null
    : null;
}

const linkedMachine = (kind: AccessClientRow["kind"], places: ReadonlyArray<AccessPlace>) =>
  kind === "sessions" ? linkedMachineName(places[0]!.sessions[0]!) : null;

const lookAlikeKey = (session: AccessClientSession) =>
  JSON.stringify([
    linkedMachineName(session) !== null,
    clientSessionName(session),
    session.client.deviceType,
    session.client.os ?? null,
    session.client.browser ?? null,
  ]);

const sessionCount = (count: number, resolve: M) =>
  resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} session`,
        other: part`${{ count }} sessions`,
      },
    )}`,
  );

/** The name most environments report, and among equals the one from the latest connection. */
function reportedName(places: ReadonlyArray<AccessPlace>, resolve: M): string {
  const names = new Map<string, { count: number; last: number }>();
  for (const place of places) {
    const name = accessPlaceName(place, resolve);
    const last = placeConnectedMs(place);
    const seen = names.get(name);
    names.set(name, {
      count: (seen?.count ?? 0) + 1,
      last: Math.max(seen?.last ?? Number.NEGATIVE_INFINITY, last),
    });
  }
  return [...names].reduce((left, right) =>
    right[1].count > left[1].count ||
    (right[1].count === left[1].count && right[1].last > left[1].last)
      ? right
      : left,
  )[0];
}

function activityLabel(place: AccessPlace, nowMs: number, resolve: M): string {
  const state = accessPlaceState(place, nowMs, resolve);
  if (state.kind === "on") return resolve(state.text);
  return state.now
    ? resolve(msg("Connected now"))
    : resolve(msg`Last connected ${{ time: resolve(state.text) }}`);
}

const openRequests = (environment: AccessEnvironment, nowMs: number) =>
  waitingRequests(environment.lists?.connectDeviceRequests ?? [], serverNow(environment, nowMs));

const waitingRequests = (requests: ReadonlyArray<AccessPairingLink>, serverNowMs: number) =>
  requests.filter((link) => Date.parse(link.expiresAt) > serverNowMs);

const openLinks = (environment: AccessEnvironment, nowMs: number) =>
  waitingRequests(environment.lists?.pairingLinks ?? [], serverNow(environment, nowMs));

const linkRowKey = (environmentId: EnvironmentId, linkId: string) =>
  `link:${environmentId}:${linkId}`;

/** Whether time runs down on the list, which then needs a clock that is right to the second. */
export const hasOpenAccessLinks = (environments: ReadonlyArray<AccessEnvironment>) =>
  environments.some(({ lists }) => lists !== null && lists.pairingLinks.length > 0);

/** How long a link still works, in whole minutes, hours or days. */
export function openLinkLeft(leftMs: number): string | Msg {
  const minutes = Math.floor(leftMs / 60_000);
  if (minutes < 1) return msg({ context: "a pairing link's remaining time, short" })`<1m left`;
  if (minutes < 60) {
    return msg({
      context: "a pairing link's remaining time, short",
    })`${{ count: minutes }}m left`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48
    ? msg({ context: "a pairing link's remaining time, short" })`${{ count: hours }}h left`
    : msg({
        context: "a pairing link's remaining time, short",
      })`${{ count: Math.floor(hours / 24) }}d left`;
}

/** Why a waiting device can't be answered from here, or null when it can. */
export function waitingDevicesNote(access: {
  readonly canWrite: boolean;
  readonly approvalRequired: boolean | undefined;
}): string | Msg | null {
  // Turning approval off leaves old requests listed, but no longer holds the device back.
  if (access.approvalRequired !== true) {
    return msg(
      "This environment no longer asks for approval, so a waiting device gets in the next time it connects.",
    );
  }
  return access.canWrite
    ? null
    : msg("Only a device that can manage access to this environment can approve it.");
}

/** Why some environments are missing from the clients list, or null when none are. */
export function hiddenAccessNote(
  environments: ReadonlyArray<AccessEnvironment>,
): string | Msg | null {
  const hidden = environments.filter(({ online, read }) => online && read === "denied");
  return hidden.length === 0
    ? null
    : msg`Can't see clients on ${{ environments: labels(hidden) }}.`;
}

/** Where an organization's policy forbids new pairing links, or null when nowhere does. */
export function pairingLinksDeniedNote(
  environments: ReadonlyArray<AccessEnvironment>,
): string | Msg | null {
  const denied = environments.filter(
    ({ online, canWrite, canCreateLink }) => online && canWrite && !canCreateLink,
  );
  return denied.length === 0
    ? null
    : msg`Pairing links are off by policy on ${{ environments: labels(denied) }}.`;
}

/**
 * What an empty clients list says. A failed or denied read doesn't mean that nobody has access: a
 * failed one has its own row and no text here, and denied ones are named.
 */
export function emptyAccessNote(
  environments: ReadonlyArray<AccessEnvironment>,
): string | Msg | null {
  const columns = accessColumns(environments);
  if (columns.some(({ read }) => read === "pending")) return msg("Checking…");
  if (!environments.some(({ online }) => online)) return msg("No connected environments.");
  const hidden = hiddenAccessNote(environments);
  if (hidden !== null) return hidden;
  return columns.every(({ read }) => read === "ready") ? msg("No authorized clients.") : null;
}

/** Which environments the clients list leaves out while they're offline, or null for none. */
export function offlineAccessNote(
  environments: ReadonlyArray<AccessEnvironment>,
): string | Msg | null {
  const offline = environments.filter(({ online }) => !online);
  return offline.length === 0
    ? null
    : msg`Not shown while offline: ${{ environments: labels(offline) }}`;
}

const labels = (environments: ReadonlyArray<MatrixEnvironment>) =>
  environments.map(({ label }) => label).join(", ");

/** Where a device can be revoked from here. Empty when nothing can be. */
export interface DeviceRevocation {
  readonly proofKey: string;
  readonly deviceId?: string | null;
  readonly name: string;
  /** The only environments a confirmed revoke writes to. */
  readonly targets: ReadonlyArray<AccessEnvironment>;
  /** It has access there, and this client may not take it away. */
  readonly locked: ReadonlyArray<AccessEnvironment>;
  /** Whether it has access there can't be known now. */
  readonly unknown: ReadonlyArray<AccessEnvironment>;
}

/**
 * What revoking a device would do, or null for anything but another device's row. The key only
 * groups sessions, because an environment can claim any key: `targets` never holds more than the
 * environments that list it themselves. While this device's own key is unknown, the row could be
 * this device, and a revoke would lock its user out.
 */
export function deviceRevocation(
  row: AccessClientRow,
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
): DeviceRevocation | null {
  if (
    row.kind !== "device" ||
    row.proofKey === null ||
    deviceKey === null ||
    (row.proofKey === deviceKey && row.deviceId == null)
  ) {
    return null;
  }
  const holders = row.places
    .filter((place) => !isUnanswered(place))
    .map(({ environment }) => environment);
  return {
    proofKey: row.proofKey,
    ...(row.deviceId === undefined ? {} : { deviceId: row.deviceId }),
    name: row.name,
    targets: holders.filter(({ canWrite }) => canWrite),
    locked: holders.filter(({ canWrite }) => !canWrite),
    unknown: environments.filter(({ read }) => read !== "ready"),
  };
}

/**
 * Revokes the device on `environments`, one write each. An environment the confirmation didn't name
 * is left alone.
 */
export const revokeDevice = (
  { proofKey, deviceId, targets }: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  commands: {
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
    readonly canWrite: (environmentId: EnvironmentId) => boolean;
    readonly revoke: (
      environmentId: EnvironmentId,
      device: AuthRevokeConnectDeviceInput,
    ) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Promise<EnvironmentWriteOutcome<AccessEnvironment>> =>
  revokeOnEnvironments(
    environments.filter(({ environmentId }) =>
      targets.some((target) => target.environmentId === environmentId),
    ),
    {
      ...commands,
      revoke: (environmentId) =>
        commands.revoke(environmentId, {
          proofKeyThumbprint: proofKey,
          ...(deviceId === undefined ? {} : { deviceId }),
        }),
    },
  );

const notConnected = (environment: string) => msg`${{ environment }} isn't connected.`;

/** One revoke per environment, refused where this client has lost the connection or permission. */
export const revokeOnEnvironments = (
  environments: ReadonlyArray<AccessEnvironment>,
  commands: {
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
    readonly canWrite: (environmentId: EnvironmentId) => boolean;
    readonly revoke: (environmentId: EnvironmentId) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Promise<EnvironmentWriteOutcome<AccessEnvironment>> =>
  writeToEnvironments(environments, async ({ environmentId, label }) => {
    if (!commands.isConnected(environmentId)) {
      return { refused: notConnected(label) };
    }
    return commands.canWrite(environmentId)
      ? commands.revoke(environmentId)
      : { refused: msg`You can't manage access to ${{ environment: label }}.` };
  });

export function deviceRevocationCopy(
  { name, targets, locked, unknown }: DeviceRevocation,
  row: Pick<AccessClientRow, "places">,
  resolve: M,
): { readonly title: string; readonly message: string; readonly confirm: string } {
  const kept = [...unknown, ...locked];
  const lookAlike = targets.some(({ lists }) =>
    lists?.clientSessions.some(
      (session) =>
        !session.current &&
        session.proofKeyThumbprint === undefined &&
        clientSessionName(session) === name,
    ),
  );
  const returns = targets.filter(({ approvalRequired }) => approvalRequired !== true);
  const usesConnect = row.places.some(
    ({ approved, sessions }) => approved !== null || sessions.some(isConnectClientSession),
  );
  const single = targets.length === 1;
  return {
    title: single
      ? resolve(msg`Revoke ${{ name }} on ${{ environment: targets[0]!.label }}?`)
      : resolve(msg`Revoke ${{ name }} on ${{ count: targets.length }} environments?`),
    message: [
      resolve(msg`This signs this client out of ${{ environments: labels(targets) }}.`),
      ...(lookAlike
        ? [resolve(msg`If the other ${{ name }} is the same device, revoke that one too.`)]
        : []),
      ...(kept.length === 0
        ? []
        : [resolve(msg`It may keep its access to ${{ environments: labels(kept) }}.`)]),
      ...(usesConnect && returns.length > 0
        ? [
            resolve(
              msg`On ${{ environments: labels(returns) }} it can sign back in through T3 Connect, because approval is off.`,
            ),
          ]
        : []),
    ].join("\n\n"),
    confirm: single ? resolve(msg("Revoke")) : resolve(msg`Revoke on ${{ count: targets.length }}`),
  };
}

/** Where a device still has access after a revoke that partly failed, or null when it all worked. */
export function deviceRevocationFailure(
  { saved, failed }: EnvironmentWriteOutcome<MatrixEnvironment>,
  name: string,
  resolve: M,
): { readonly title: string; readonly message: string } | null {
  return writeFailure({ saved, failed }, resolve(msg`${{ name }} may still have access`), resolve);
}

function writeFailure(
  { saved, failed }: EnvironmentWriteOutcome<MatrixEnvironment>,
  title: string,
  resolve: M,
): { readonly title: string; readonly message: string } | null {
  if (failed.length === 0) return null;
  return {
    title,
    message: [
      ...failed.map(({ environment: { label }, error, reason, refused }) => {
        if (refused === true) return reason(resolve);
        // Nothing is known of an interrupted write but that its connection went away.
        if (error === undefined) return resolve(notConnected(label));
        const failure = environmentRequestFailure(error, label);
        return failure === null ? `${label}: ${reason(resolve)}` : resolve(failure);
      }),
      ...(saved.length === 0 ? [] : [resolve(msg`Revoked on: ${{ environments: labels(saved) }}`)]),
    ].join("\n"),
  };
}

/** Shown before one session is revoked. */
export function sessionRevocationCopy(
  { environment, sessions }: AccessPlace,
  deviceKey: string | null,
  formatDate: (iso: string) => string,
  resolve: M,
): { readonly title: string; readonly message: string } {
  const session = sessions[0]!;
  const name = clientSessionName(session);
  const address = session.client.ipAddress;
  const paired = formatDate(session.issuedAt);
  return {
    title: resolve(msg`Revoke this session on ${{ environment: environment.label }}?`),
    message: [
      address === undefined
        ? resolve(msg`${{ name }}, paired ${{ date: paired }}.`)
        : resolve(msg`${{ name }} at ${{ address }}, paired ${{ date: paired }}.`),
      revokeClientConsequence(session, deviceKey, environment.approvalRequired, resolve),
    ].join("\n\n"),
  };
}

/** Why a change to one environment's access failed, or null when nothing is known. */
export const accessFailureMessage = (
  error: unknown,
  environment: string,
  resolve: M,
): string | null => {
  const failure = environmentRequestFailure(error, environment);
  return failure === null ? errorDisplayMessage(error, resolve) : resolve(failure);
};

/** What this client may do on the environments in view, or null until one has said. */
export function permissionsSummary(
  environments: ReadonlyArray<Pick<AccessEnvironment, "scopes">>,
): string | Msg | null {
  const [first, ...others] = environments.flatMap(({ scopes }) =>
    scopes === null ? [] : [scopes],
  );
  if (first === undefined) return null;
  const key = (scopes: ReadonlyArray<string>) => scopes.join();
  return others.some((scopes) => key(scopes) !== key(first))
    ? msg({ context: "values differ across targets" })`Mixed`
    : grantedPermissionsLabel(first);
}

/** Every permission once, with the environments that grant it to this client. */
export const permissionRows = (
  environments: ReadonlyArray<AccessEnvironment>,
  resolve: M,
): ReadonlyArray<MatrixRow> =>
  AUTH_SCOPE_OPTIONS.map(({ scope, title }): MatrixRow => {
    const states = environments.map(
      ({ environmentId, scopes, read }): [EnvironmentId, MatrixState] => [
        environmentId,
        scopes === null
          ? { kind: "unknown", failed: read === "failed" }
          : scopes.includes(scope)
            ? { kind: "on", text: msg({ context: "a permission a client has" })`Allowed` }
            : { kind: "none", text: msg({ context: "a permission a client lacks" })`Not granted` },
      ],
    );
    const added = new Set(states.flatMap(([id, { kind }]) => (kind === "on" ? [id] : [])));
    return {
      key: scope,
      name: resolve(title),
      states: new Map(states),
      added,
    };
  });

/** One permission on every environment, for a row whose columns don't fit. */
export const permissionDetails = (
  row: MatrixRow,
  environments: ReadonlyArray<AccessEnvironment>,
  resolve: M,
): string =>
  environments
    .map(
      (environment) =>
        `${environment.label}: ${resolve(matrixStateLabel(row.states.get(environment.environmentId) ?? { kind: "none" }))}`,
    )
    .join("\n");

/** What a set of scopes amounts to, in a word. */
export function grantedPermissionsLabel(scopes: ReadonlyArray<AuthEnvironmentScope>): string | Msg {
  const known = AUTH_SCOPE_OPTIONS.map(({ scope }) => scope);
  if (known.every((scope) => scopes.includes(scope))) {
    return msg({ context: "a client with every permission" })`Full`;
  }
  const granted = known.filter((scope) => scopes.includes(scope));
  switch (matchingPairingScopePreset(granted, known)) {
    case "standard":
      return msg({ context: "standard permission preset" })`Standard`;
    case "read-only":
      return msg("Read only");
    case null:
      return msg({ context: "permissions that match no preset" })`Custom`;
  }
}

/**
 * A client as the columns of a permission table: its environments with what it was granted there, or
 * the first one alone when all of them agree.
 */
export function clientPermissions(
  row: Pick<AccessClientRow, "places" | "link">,
): ReadonlyArray<AccessEnvironment> {
  const granted = new Map<EnvironmentId, AccessEnvironment>();
  for (const { environment, sessions } of row.places) {
    const scopes =
      row.link === null ? sessions.flatMap((session) => session.scopes) : row.link.scopes;
    if (scopes.length === 0) continue;
    const known = granted.get(environment.environmentId)?.scopes ?? [];
    const all = new Set([...known, ...scopes]);
    granted.set(environment.environmentId, {
      ...environment,
      scopes: AUTH_SCOPE_OPTIONS.flatMap(({ scope }) => (all.has(scope) ? [scope] : [])),
    });
  }
  const columns = [...granted.values()];
  const key = ({ scopes }: AccessEnvironment) => scopes?.join();
  return columns.every((column) => key(column) === key(columns[0]!))
    ? columns.slice(0, 1)
    : columns;
}

/** The environments where "revoke others" has something to revoke and this client may do it. */
export const otherClientsTargets = (
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
) =>
  environments.filter(
    ({ online, canWrite, read, lists }) =>
      online &&
      canWrite &&
      read !== "pending" &&
      (canRevokeOtherClients(lists, deviceKey) || (lists?.pairingLinks.length ?? 0) > 0),
  );

/** Where "sign out all other clients" applies, for the line under it. */
export const otherClientsScope = (environments: ReadonlyArray<AccessEnvironment>): string | Msg =>
  environments.length === 1
    ? msg`On ${{ environment: environments[0]!.label }}`
    : msg`On ${{ count: environments.length }} environments`;

/** Shown before every other client is revoked, which also cancels unused pairing links. */
export function otherClientsRevocationCopy(
  environments: ReadonlyArray<AccessEnvironment>,
  resolve: M,
): { readonly title: string; readonly message: string } {
  const [first] = environments;
  const machines = new Set(
    environments.flatMap(({ lists }) =>
      (lists?.clientSessions ?? []).flatMap((session) => linkedMachineName(session) ?? []),
    ),
  );
  const returns = environments.filter(
    ({ lists, approvalRequired }) => approvalRequired !== true && revokesConnectDevices(lists),
  );
  return {
    title:
      environments.length === 1 && first !== undefined
        ? resolve(msg`Sign out all other clients on ${{ environment: first.label }}?`)
        : resolve(
            msg`Sign out all other clients on ${{ count: environments.length }} environments?`,
          ),
    message: [
      resolve(
        msg`This signs every other client out of ${{ environments: labels(environments) }} and ends unused pairing links.`,
      ),
      ...(machines.size === 0
        ? []
        : [
            resolve(
              msg`Links from other machines stop working: ${{ machines: [...machines].join(", ") }}.`,
            ),
          ]),
      ...(returns.length === 0
        ? []
        : [
            resolve(
              msg`On ${{ environments: labels(returns) }} they can sign back in through T3 Connect, because approval is off.`,
            ),
          ]),
    ].join("\n\n"),
  };
}

/** Where other clients may still be signed in after a revoke, or null when it worked everywhere. */
export const otherClientsRevocationFailure = (
  outcome: EnvironmentWriteOutcome<MatrixEnvironment>,
  resolve: M,
) => writeFailure(outcome, resolve(msg("Could not revoke other clients")), resolve);
