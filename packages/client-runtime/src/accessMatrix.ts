import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthAccessStreamEvent,
  type AuthConnectDevice,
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
import { type M, msg, type Msg, part, plural } from "gt-i18n";

import { toServerClock } from "./clock.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { managedCapabilityDenial } from "./contractLabels.ts";
import {
  type AccessClientSession,
  type AccessPairingLink,
  canRevokeOtherClients,
  clientSessionName,
  connectDeviceReturnsWarning,
  type EnvironmentAccessLists,
  environmentAccessLists,
  isClientSessionLive,
  isConnectClientSession,
  revokeClientConsequence,
  revokeOtherClientsConsequence,
  revokesConnectDevices,
} from "./environmentAccess.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixEnvironment,
  type MatrixRow,
  type MatrixState,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { formatRelativeTimeLabel } from "./relativeTime.ts";
import { environmentRequestFailure } from "./rpc/http.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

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
  readonly permissions: "full" | "limited" | null;
}

/** Who can reach each environment that is switched on, whatever the Settings filter shows. */
export function createAccessEnvironmentsAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly accessChanges: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: null;
  }) => Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, unknown>>;
}): Atom.Atom<ReadonlyArray<AccessEnvironment>> {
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
        permissions:
          session === null
            ? null
            : AUTH_SCOPE_OPTIONS.every(({ scope }) => sessionGrantsScope(session, scope))
              ? "full"
              : "limited",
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
 */
function environmentClients(environment: AccessEnvironment, deviceKey: string | null): Client[] {
  const { lists } = environment;
  if (lists === null) return [];
  const own: AccessClientSession[] = [];
  const byKey = new Map<string, AccessClientSession[]>();
  const clients: Client[] = [];
  for (const session of lists.clientSessions) {
    const key = session.proofKeyThumbprint;
    if (session.current || (key !== undefined && key === deviceKey)) own.push(session);
    else if (key === undefined) {
      clients.push({
        proofKey: null,
        self: false,
        place: { environment, sessions: [session], approved: null },
      });
    } else byKey.set(key, [...(byKey.get(key) ?? []), session]);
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
  for (const key of new Set([...byKey.keys(), ...approvals.keys()])) {
    if (key === deviceKey) continue;
    clients.push({
      proofKey: key,
      self: false,
      place: {
        environment,
        sessions: recent(byKey.get(key) ?? []),
        approved: approvals.get(key) ?? null,
      },
    });
  }
  return clients;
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
export const deviceName = (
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
      msg`It may still have access to ${{ environments: labels([...new Set(unanswered)]) }}. T3 Code can't check until the connection is back.`,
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
    lines.push(
      msg(
        "T3 Code can't tell whether this is the device you're using, so its sessions can only be revoked one environment at a time.",
      ),
    );
  } else if (row.kind === "self") {
    lines.push(msg("You're using this device, so you can't revoke it here."));
  } else if (row.kind === "sessions" && row.places.length > 1) {
    lines.push(msg("They look the same, but may be different devices."));
  } else if (locked.length > 0) {
    lines.push(
      msg`This device isn't allowed to revoke clients on ${{ environments: labels(locked) }}.`,
    );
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
  readonly proofKey: string | null;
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
    Pick<AccessClientRow, "key" | "kind" | "proofKey"> & { readonly places: AccessPlace[] }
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

  for (const environment of columns) {
    for (const { proofKey, self, place } of environmentClients(environment, deviceKey)) {
      const kind = self ? "self" : proofKey === null ? "sessions" : "device";
      const key = self
        ? "self"
        : proofKey === null
          ? `sessions:${lookAlikeKey(place.sessions[0]!)}`
          : deviceRowKey(proofKey);
      const group = groups.get(key) ?? { key, kind, proofKey, places: [] };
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
        proofKey: null,
        places: [{ environment, sessions: [], approved: null }],
        states: statesOf((column) =>
          column === environment ? { kind: "time", now: false, text: left } : undefined,
        ),
        added: new Set([environment.environmentId]),
      });
    }
  }

  const rows = [...groups.values()].map(({ key, kind, proofKey, places }): AccessClientRow => {
    const best = latestPlace(places);
    const limited =
      places.some(({ sessions }) => sessions.length > 0) &&
      places.every(({ sessions }) => !sessions.some(canOperate));
    const marks = [
      ...(kind === "sessions" && places.length > 1 ? [sessionCount(places.length, resolve)] : []),
      ...(limited ? [resolve(msg({ context: "a client with few permissions" })`Limited`)] : []),
    ];
    const has = new Set(places.map(({ environment }) => environment.environmentId));
    const thisDevice = resolve(msg("This device"));
    return {
      key,
      kind,
      name: reportedName(places, resolve),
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
                  activityLabel(best, nowMs, resolve),
                  ...(limited ? [marks.at(-1)!] : []),
                ].join(" · "),
              },
      link: null,
      count: single
        ? accessPlaceState(best, nowMs, resolve).text
        : kind === "sessions" && places.length > 1
          ? sessionCount(places.length, resolve)
          : has.size === 1
            ? places[0]!.environment.label
            : msg`${{ count: has.size }} of ${{ total: columns.length }}`,
      deviceType: (best.sessions[0]?.client ?? best.approved?.client)?.deviceType ?? "unknown",
      proofKey,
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

const lookAlikeKey = (session: AccessClientSession) =>
  JSON.stringify([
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

export const linkRowKey = (environmentId: EnvironmentId, linkId: string) =>
  `link:${environmentId}:${linkId}`;

/**
 * How long a link still works. The list's clock can be a minute behind, so that minute is taken
 * off: it never promises more time than is left.
 */
function openLinkLeft(leftMs: number): string | Msg {
  const minutes = Math.floor((leftMs - 60_000) / 60_000);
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

/** The devices an environment holds back, each with the code its own screen shows. */
export const waitingConnectDevices = (
  requests: ReadonlyArray<AccessPairingLink>,
  serverNowMs: number,
  resolve: M,
): ReadonlyArray<{ readonly id: string; readonly name: string; readonly code: string }> =>
  waitingRequests(requests, serverNowMs).flatMap(({ id, connectDeviceRequest }) =>
    connectDeviceRequest === undefined
      ? []
      : [
          {
            id,
            name: deviceName(connectDeviceRequest, resolve),
            code: connectDeviceRequest.verificationCode,
          },
        ],
  );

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
    : msg`Not shown because this device can't see who has access: ${{ environments: labels(hidden) }}`;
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
    row.proofKey === deviceKey
  ) {
    return null;
  }
  const holders = row.places
    .filter((place) => !isUnanswered(place))
    .map(({ environment }) => environment);
  return {
    proofKey: row.proofKey,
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
  { proofKey, targets }: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  commands: {
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
    readonly canWrite: (environmentId: EnvironmentId) => boolean;
    readonly revoke: (
      environmentId: EnvironmentId,
      proofKeyThumbprint: string,
    ) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Promise<EnvironmentWriteOutcome<AccessEnvironment>> =>
  revokeOnEnvironments(
    environments.filter(({ environmentId }) =>
      targets.some((target) => target.environmentId === environmentId),
    ),
    { ...commands, revoke: (environmentId) => commands.revoke(environmentId, proofKey) },
  );

/** One revoke per environment, refused where this client has lost the connection or permission. */
export const revokeOnEnvironments = (
  environments: ReadonlyArray<AccessEnvironment>,
  commands: {
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
    readonly canWrite: (environmentId: EnvironmentId) => boolean;
    readonly revoke: (environmentId: EnvironmentId) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Promise<EnvironmentWriteOutcome<AccessEnvironment>> =>
  writeToEnvironments(environments, async ({ environmentId }) => {
    if (!commands.isConnected(environmentId)) {
      return { refused: msg("Connect this environment to manage who can access it.") };
    }
    return commands.canWrite(environmentId)
      ? commands.revoke(environmentId)
      : { refused: msg("This connection does not have permission to manage access.") };
  });

export function deviceRevocationCopy(
  { name, targets, locked, unknown }: DeviceRevocation,
  row: Pick<AccessClientRow, "places">,
  resolve: M,
): { readonly title: string; readonly message: string; readonly confirm: string } {
  const offline = unknown.filter(({ online }) => !online);
  const unread = unknown.filter(({ online }) => online);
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
      resolve(
        msg`This signs this client out of ${{ environments: labels(targets) }}. If it's also listed as a separate client, revoke that one too.`,
      ),
      ...(offline.length === 0
        ? []
        : [
            resolve(
              msg`Any access it has to ${{ environments: labels(offline) }} stays, because T3 Code can't reach that now.`,
            ),
          ]),
      ...(unread.length === 0
        ? []
        : [
            resolve(
              msg`Its access to ${{ environments: labels(unread) }} couldn't be checked and doesn't change.`,
            ),
          ]),
      ...(locked.length === 0
        ? []
        : [
            resolve(
              msg`It keeps its access to ${{ environments: labels(locked) }}, where you can't revoke clients.`,
            ),
          ]),
      ...(usesConnect && returns.length > 0
        ? [
            returns.length === targets.length
              ? connectDeviceReturnsWarning(resolve)
              : `${labels(returns)}: ${connectDeviceReturnsWarning(resolve)}`,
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
      ...failed.map(({ environment: { label }, error, reason }) => {
        const failure = environmentRequestFailure(error, label);
        return failure === null ? `${label}: ${reason(resolve)}` : resolve(failure);
      }),
      ...(saved.length === 0 ? [] : [resolve(msg`Revoked on: ${{ environments: labels(saved) }}`)]),
    ].join("\n"),
  };
}

/**
 * Shown before every other client of an environment is revoked, which also cancels its unused
 * pairing links. Null lists are ones this client may not read, so nobody can be named.
 */
export function otherClientsRevocationCopy(
  environment: Pick<AccessEnvironment, "label" | "lists" | "approvalRequired">,
  deviceKey: string | null,
  resolve: M,
): { readonly title: string; readonly message: string } {
  const { lists } = environment;
  const sessions = lists?.clientSessions ?? [];
  const others = sessions.filter(({ current }) => !current);
  // The host keeps the device whose key signed the asking session.
  const signed = sessions.some(({ current, method }) => current && method === "dpop-access-token");
  const listed = new Set(others.map(({ proofKeyThumbprint }) => proofKeyThumbprint));
  const names = new Map<string, number>();
  for (const name of [
    ...others.map(clientSessionName),
    ...(lists?.connectDevices ?? []).flatMap(({ proofKeyThumbprint: key, client }) =>
      listed.has(key) || (signed && key === deviceKey) ? [] : [deviceName({ client }, resolve)],
    ),
  ]) {
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const clients = [...names].map(([name, count]) => (count === 1 ? name : `${name} ×${count}`));
  return {
    title: resolve(msg`Revoke all other clients on ${{ environment: environment.label }}?`),
    message: [
      ...(clients.length === 0
        ? []
        : [resolve(msg`This signs out: ${{ clients: clients.join(", ") }}.`)]),
      ...(lists !== null && lists.pairingLinks.length === 0
        ? []
        : [resolve(msg("Unused pairing links stop working too."))]),
      revokeOtherClientsConsequence(lists, environment.approvalRequired, resolve),
    ].join("\n\n"),
  };
}

/** Shown before one session is revoked. `others` counts the sessions beside it. */
export function sessionRevocationCopy(
  { environment, sessions }: AccessPlace,
  others: number,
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
      // A key the server doesn't name can cover the other sessions too.
      ...(others === 0 || session.method === "dpop-access-token"
        ? []
        : [
            resolve(
              msg`${plural(
                { count: others },
                {
                  one: part`The other session keeps its access.`,
                  other: part`The other ${{ count: others }} sessions keep their access.`,
                },
              )}`,
            ),
          ]),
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
  environments: ReadonlyArray<Pick<AccessEnvironment, "permissions">>,
): string | Msg | null {
  const [first, ...others] = new Set(environments.flatMap(({ permissions }) => permissions ?? []));
  if (first === undefined) return null;
  if (others.length > 0) return msg({ context: "values differ across targets" })`Mixed`;
  return first === "full"
    ? msg({ context: "a client with every permission" })`Full`
    : msg({ context: "a client with few permissions" })`Limited`;
}

/** The scopes a client was granted, listed once per set of environments that agree. */
export function grantedScopes(row: Pick<AccessClientRow, "places" | "link">): ReadonlyArray<{
  readonly environments: ReadonlyArray<AccessEnvironment>;
  readonly scopes: AccessClientSession["scopes"];
}> {
  const groups = new Map<
    string,
    { environments: AccessEnvironment[]; scopes: AccessClientSession["scopes"] }
  >();
  for (const { environment, sessions } of row.places) {
    const granted = row.link === null ? sessions.map(({ scopes }) => scopes) : [row.link.scopes];
    if (granted.length === 0) continue;
    const scopes = [...new Set(granted.flat())];
    const key = JSON.stringify([...scopes].sort());
    const group = groups.get(key) ?? { environments: [], scopes };
    if (!group.environments.includes(environment)) group.environments.push(environment);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The environments where "revoke others" has something to revoke and this client may do it. */
export const otherClientsTargets = (
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
) =>
  environments.filter(
    ({ online, canWrite, read, lists }) =>
      online && canWrite && read !== "pending" && canRevokeOtherClients(lists, deviceKey),
  );

/** Shown before every other client of several environments is revoked. */
export function allOtherClientsRevocationCopy(
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
  resolve: M,
): { readonly title: string; readonly message: string } {
  const [first] = environments;
  if (environments.length === 1 && first !== undefined) {
    return otherClientsRevocationCopy(first, deviceKey, resolve);
  }
  const returns = environments.filter(
    ({ lists, approvalRequired }) => approvalRequired !== true && revokesConnectDevices(lists),
  );
  return {
    title: resolve(
      msg`Revoke all other clients on ${{ count: environments.length }} environments?`,
    ),
    message: [
      resolve(msg`This signs every other client out of ${{ environments: labels(environments) }}.`),
      ...(environments.every(({ lists }) => lists !== null && lists.pairingLinks.length === 0)
        ? []
        : [resolve(msg("Unused pairing links stop working too."))]),
      resolve(msg("Other paired clients will need a new pairing link before reconnecting.")),
      ...(returns.length === 0
        ? []
        : [`${labels(returns)}: ${connectDeviceReturnsWarning(resolve)}`]),
    ].join("\n\n"),
  };
}

/** Where other clients may still be signed in after a revoke, or null when it worked everywhere. */
export const otherClientsRevocationFailure = (
  outcome: EnvironmentWriteOutcome<MatrixEnvironment>,
  resolve: M,
) => writeFailure(outcome, resolve(msg("Could not revoke other clients")), resolve);
