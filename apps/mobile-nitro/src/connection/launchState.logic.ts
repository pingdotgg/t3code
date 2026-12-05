import {
  addressKeepsItsHost,
  credentialConnectionId,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type { Persistence, ShellCacheOrigin } from "@t3tools/client-runtime/platform";
import { ORCHESTRATION_V2_WS_METHODS, ThreadId, WS_METHODS } from "@t3tools/contracts";

import { serverConfigOptions } from "./sessionOptions.ts";

export const LAUNCH_STATE_VERSION = 1;
export const MAX_THREAD_CURSORS = 20;
// Mirrors client-runtime's shell state: older rows reload instead of resuming.
const CACHE_RESUME_MAX_AGE_MILLIS = 12 * 60 * 60 * 1000;

/** Where each cached record stops, so a cold start can resume before the record is read. */
export interface LaunchCursor {
  readonly shellSequence?: number;
  readonly origin?: ShellCacheOrigin;
  readonly knownConfigDigest?: string;
  readonly threadSequences?: Readonly<Record<string, number>>;
}

/**
 * What native needs to open an environment's socket at the next launch, before JavaScript loads.
 * It holds no secret: `credential` names the Keychain catalog entry that holds the token.
 */
export interface LaunchSocket {
  readonly url: string;
  readonly scheme: "DPoP" | "Bearer";
  readonly credential: {
    readonly store: "credentials" | "remoteDpopTokens";
    readonly key: string;
  };
}

export interface LaunchEnvironment {
  readonly cursor?: LaunchCursor;
  readonly socket?: LaunchSocket;
}

export type LaunchEnvironments = ReadonlyMap<string, LaunchEnvironment>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSequence = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function parseOrigin(value: unknown): ShellCacheOrigin | undefined {
  if (!isRecord(value)) return undefined;
  const migration = value.databaseMigration;
  if (
    typeof value.serverVersion !== "string" ||
    !(migration === null || (typeof migration === "number" && Number.isInteger(migration))) ||
    typeof value.omitIdleSubagents !== "boolean" ||
    typeof value.omitOlderSettled !== "boolean" ||
    typeof value.snapshotAt !== "number" ||
    !Number.isFinite(value.snapshotAt)
  ) {
    return undefined;
  }
  return {
    serverVersion: value.serverVersion,
    databaseMigration: migration,
    omitIdleSubagents: value.omitIdleSubagents,
    omitOlderSettled: value.omitOlderSettled,
    snapshotAt: value.snapshotAt,
    ...(typeof value.knownProjectIdentities === "string"
      ? { knownProjectIdentities: value.knownProjectIdentities }
      : {}),
  };
}

function parseCursor(value: unknown): LaunchCursor | undefined {
  if (!isRecord(value)) return undefined;
  const origin = parseOrigin(value.origin);
  let threadSequences: Record<string, number> | undefined;
  if (isRecord(value.threadSequences)) {
    for (const [threadId, sequence] of Object.entries(value.threadSequences)) {
      if (threadId.length > 0 && isSequence(sequence) && sequence > 0) {
        (threadSequences ??= {})[threadId] = sequence;
      }
    }
  }
  const cursor: LaunchCursor = {
    ...(isSequence(value.shellSequence) ? { shellSequence: value.shellSequence } : {}),
    ...(origin === undefined ? {} : { origin }),
    ...(typeof value.knownConfigDigest === "string" && value.knownConfigDigest.length > 0
      ? { knownConfigDigest: value.knownConfigDigest }
      : {}),
    ...(threadSequences === undefined ? {} : { threadSequences }),
  };
  return Object.keys(cursor).length === 0 ? undefined : cursor;
}

function parseSocket(value: unknown): LaunchSocket | undefined {
  if (!isRecord(value) || !isRecord(value.credential)) return undefined;
  const { url, scheme, credential } = value;
  if (
    typeof url !== "string" ||
    (scheme !== "DPoP" && scheme !== "Bearer") ||
    (credential.store !== "credentials" && credential.store !== "remoteDpopTokens") ||
    typeof credential.key !== "string" ||
    credential.key.length === 0
  ) {
    return undefined;
  }
  return { url, scheme, credential: { store: credential.store, key: credential.key } };
}

/** Reads the stored document, keeping only what still has the expected shape. */
export function parseLaunchState(raw: string | undefined): Map<string, LaunchEnvironment> {
  const environments = new Map<string, LaunchEnvironment>();
  if (raw === undefined || raw === "") return environments;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return environments;
  }
  if (!isRecord(parsed) || parsed.version !== LAUNCH_STATE_VERSION) return environments;
  if (!isRecord(parsed.environments)) return environments;
  for (const [environmentId, value] of Object.entries(parsed.environments)) {
    if (!isRecord(value)) continue;
    const cursor = parseCursor(value.cursor);
    // Native reads the socket from `hint`, which also carries the requests to send.
    const socket = parseSocket(value.hint);
    if (cursor === undefined && socket === undefined) continue;
    environments.set(environmentId, {
      ...(cursor === undefined ? {} : { cursor }),
      ...(socket === undefined ? {} : { socket }),
    });
  }
  return environments;
}

const canResumeShell = (cursor: LaunchCursor, nowMs: number) =>
  cursor.shellSequence !== undefined &&
  cursor.origin !== undefined &&
  nowMs - cursor.origin.snapshotAt >= 0 &&
  nowMs - cursor.origin.snapshotAt < CACHE_RESUME_MAX_AGE_MILLIS;

/**
 * The requests a session sends first on a cold start, as the RPC client encodes them. Native
 * sends them when its socket opens; the session adopts each one whose payload matches its own
 * request, and cancels the rest.
 */
export function bootstrapFrames(
  cursor: LaunchCursor | undefined,
  nowMs: number,
): ReadonlyArray<string> {
  const request = (id: string, tag: string, payload: Record<string, unknown>) =>
    JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] });
  const frames = [
    request("boot:config", WS_METHODS.subscribeServerConfig, {
      ...serverConfigOptions,
      workspaceSnapshotsOnDemand: true,
      ...(cursor?.knownConfigDigest === undefined
        ? {}
        : { knownConfigDigest: cursor.knownConfigDigest }),
    }),
  ];
  if (cursor !== undefined && canResumeShell(cursor, nowMs)) {
    const origin = cursor.origin!;
    frames.push(
      request("boot:shell", ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
        afterSequence: cursor.shellSequence,
        httpSnapshotFallback: true,
        ...(origin.knownProjectIdentities === undefined
          ? {}
          : { knownProjectIdentities: origin.knownProjectIdentities }),
        ...(origin.omitIdleSubagents ? { omitIdleSubagents: true } : {}),
        ...(origin.omitOlderSettled ? { omitOlderSettled: true } : {}),
        requestCompletionMarker: true,
      }),
    );
  }
  return frames;
}

function isSocketUrl(socketUrl: string): boolean {
  try {
    const { protocol } = new URL(socketUrl);
    return protocol === "wss:" || protocol === "ws:";
  } catch {
    return false;
  }
}

const authorizationHeader = (headers: Readonly<Record<string, string>> | undefined) =>
  headers === undefined
    ? undefined
    : Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];

/**
 * The socket native may open early for a validated header connection, or undefined when it
 * may not. Native still checks the address against the saved routes before it dials, and reads
 * the environment descriptor first unless a key-bound token goes to TLS or loopback.
 */
export function launchSocketFor(
  prepared: PreparedConnection,
  socketUrl: string,
): LaunchSocket | undefined {
  const authorization = prepared.httpAuthorization;
  if (authorization === null || !isSocketUrl(socketUrl)) return undefined;
  const header = authorizationHeader(prepared.socketHeaders);
  if (authorization._tag === "Dpop") {
    if (header !== `DPoP ${authorization.accessToken}`) return undefined;
    if (authorization.directConnection !== undefined) {
      return {
        url: socketUrl,
        scheme: "DPoP",
        credential: { store: "credentials", key: authorization.directConnection.connectionId },
      };
    }
    // A relay token has no descriptor read to fall back on, so its address must prove its host.
    if (!addressKeepsItsHost(prepared.httpBaseUrl)) return undefined;
    return {
      url: socketUrl,
      scheme: "DPoP",
      credential: { store: "remoteDpopTokens", key: prepared.environmentId },
    };
  }
  if (prepared.target._tag !== "BearerConnectionTarget") return undefined;
  if (header !== `Bearer ${authorization.token}`) return undefined;
  return {
    url: socketUrl,
    scheme: "Bearer",
    credential: {
      store: "credentials",
      key: credentialConnectionId(prepared.target.connectionId),
    },
  };
}

/** The document native and the next launch read. */
export function encodeLaunchState(environments: LaunchEnvironments, nowMs: number): string {
  const encoded: Record<string, unknown> = {};
  for (const [environmentId, { cursor, socket }] of environments) {
    encoded[environmentId] = {
      ...(cursor === undefined ? {} : { cursor }),
      ...(socket === undefined
        ? {}
        : {
            hint: {
              ...socket,
              protocols: [],
              environmentId,
              bootstrapFrames: bootstrapFrames(cursor, nowMs),
            },
          }),
    };
  }
  return JSON.stringify({ version: LAUNCH_STATE_VERSION, environments: encoded });
}

export function bootSyncCursor(
  cursor: LaunchCursor | undefined,
): Persistence.BootSyncCursor | undefined {
  if (cursor === undefined) return undefined;
  return {
    ...(cursor.shellSequence === undefined ? {} : { shellSequence: cursor.shellSequence }),
    ...(cursor.origin === undefined
      ? {}
      : {
          origin: cursor.origin,
          ...(cursor.origin.knownProjectIdentities === undefined
            ? {}
            : { knownProjectIdentities: cursor.origin.knownProjectIdentities }),
        }),
    ...(cursor.knownConfigDigest === undefined
      ? {}
      : { knownConfigDigest: cursor.knownConfigDigest }),
    ...(cursor.threadSequences === undefined
      ? {}
      : {
          threadSequences: new Map(
            Object.entries(cursor.threadSequences).map(([threadId, sequence]) => [
              ThreadId.make(threadId),
              sequence,
            ]),
          ),
        }),
  };
}

/** Keeps the most recently saved threads, newest last. */
export function withThreadSequence(
  cursor: LaunchCursor | undefined,
  threadId: string,
  sequence: number | undefined,
): LaunchCursor | undefined {
  const entries = Object.entries(cursor?.threadSequences ?? {}).filter(([id]) => id !== threadId);
  if (sequence !== undefined) entries.push([threadId, sequence]);
  const { threadSequences: _previous, ...rest } = cursor ?? {};
  const next: LaunchCursor = {
    ...rest,
    ...(entries.length === 0
      ? {}
      : { threadSequences: Object.fromEntries(entries.slice(-MAX_THREAD_CURSORS)) }),
  };
  return Object.keys(next).length === 0 ? undefined : next;
}

export interface LaunchStateBackend {
  /** The stored document, read once on first use; it runs on the launch path. */
  readonly read: () => string | undefined;
  readonly write: (contents: string) => Promise<void>;
  readonly now: () => number;
  /** Runs `flush` once after a pause, so a burst of cursor updates is one write. */
  readonly schedule: (flush: () => void) => void;
}

/**
 * Launch cursors and sockets for the registered environments. Nothing is kept for an
 * environment that is not registered, so a removed one cannot come back through a late save.
 */
export function makeLaunchState(backend: LaunchStateBackend) {
  let environments: Map<string, LaunchEnvironment> | undefined;
  let registered: ReadonlySet<string> | undefined;
  let scheduled = false;
  let writing = false;
  let dirty = false;

  const load = () => {
    if (environments === undefined) {
      let raw: string | undefined;
      try {
        raw = backend.read();
      } catch {
        raw = undefined;
      }
      environments = parseLaunchState(raw);
    }
    return environments;
  };

  const flush = () => {
    scheduled = false;
    if (!dirty || writing) return;
    dirty = false;
    writing = true;
    void backend
      .write(encodeLaunchState(load(), backend.now()))
      .catch(() => undefined)
      .then(() => {
        writing = false;
        // A change made during the write goes out next, so the newest document lands last.
        if (dirty) flush();
      });
  };

  const changed = () => {
    dirty = true;
    if (scheduled) return;
    scheduled = true;
    backend.schedule(flush);
  };

  const set = (environmentId: string, next: LaunchEnvironment) => {
    if (registered !== undefined && !registered.has(environmentId)) return;
    const current = load();
    if (next.cursor === undefined && next.socket === undefined) {
      if (!current.delete(environmentId)) return;
    } else {
      current.set(environmentId, next);
    }
    changed();
  };

  return {
    cursor: (environmentId: string) => load().get(environmentId)?.cursor,
    updateCursor(
      environmentId: string,
      update: (cursor: LaunchCursor | undefined) => LaunchCursor | undefined,
    ): void {
      const current = load().get(environmentId);
      const cursor = update(current?.cursor);
      if (cursor === current?.cursor) return;
      const { cursor: _previous, ...rest } = current ?? {};
      set(environmentId, cursor === undefined ? rest : { ...rest, cursor });
    },
    setSocket(environmentId: string, socket: LaunchSocket | undefined): void {
      const current = load().get(environmentId);
      const previous = current?.socket;
      if (
        previous?.url === socket?.url &&
        previous?.scheme === socket?.scheme &&
        previous?.credential.store === socket?.credential.store &&
        previous?.credential.key === socket?.credential.key
      ) {
        return;
      }
      const { socket: _previous, ...rest } = current ?? {};
      set(environmentId, socket === undefined ? rest : { ...rest, socket });
    },
    forget(environmentId: string): void {
      if (load().delete(environmentId)) changed();
    },
    /** Called with the catalog's environments whenever it is read or changed. */
    setRegistered(environmentIds: ReadonlySet<string>): void {
      registered = environmentIds;
      let removed = false;
      for (const environmentId of load().keys()) {
        if (!environmentIds.has(environmentId)) {
          load().delete(environmentId);
          removed = true;
        }
      }
      if (!removed) return;
      // At once: the app may be closed right after an environment is removed.
      dirty = true;
      flush();
    },
    flush(): void {
      flush();
    },
  };
}
