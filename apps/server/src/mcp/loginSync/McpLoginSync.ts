// Keeps this environment's MCP logins in step with its linked environments and the account backup.
// Each login is sealed here before it leaves and opened here before it is used, and what doesn't
// open, or belongs to an account that can't be compared, leaves the local login alone.
import type {
  McpServerConfig,
  McpServerProjectOverride,
  McpServerVariable,
  ResolvedMcpServer,
} from "@t3tools/contracts/agentTools";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import type {
  PeerLoginSyncKeyAnswer,
  PeerLoginSyncKeyClaim,
} from "@t3tools/contracts/environmentHttp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Equal from "effect/Equal";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  exportMcpServerSecretValues,
  exportProjectMcpServerSecretValues,
  withMcpServerSecretValues,
} from "../../mcpServerSecrets.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { expandMcpServers } from "../expandMcpServers.ts";
import {
  excludedHelperFiles,
  helperHome,
  helperHomes,
  listHelperFiles,
  readHelperFile,
  removeHelperFile,
  writeHelperFile,
} from "./McpHelperFiles.ts";
import * as McpClientOAuth from "../McpClientOAuth.ts";
import * as McpAccountBackup from "./McpAccountBackup.ts";
import {
  accountIdentity,
  type McpLoginAccount,
  McpLoginGrantPayload,
  splitServerName,
} from "./McpLoginGrantRecord.ts";
import {
  addUnknownSecrets,
  type MergedSecrets,
  mergeSecrets,
  moveSecrets,
  removesAnother,
  revisionsOf,
  trackSecrets,
} from "./McpLoginSecrets.ts";
import * as Crypto from "./McpLoginSyncCrypto.ts";
import * as McpLoginSyncPeer from "./McpLoginSyncPeer.ts";
import * as McpLoginSyncStore from "./McpLoginSyncStore.ts";

type SealedGrant = McpLoginSyncStore.McpLoginSyncGrant;
type SignIn = NonNullable<McpLoginSyncStore.McpLoginState["signIn"]>;

/** Names a server on every environment and at the relay, which learns neither its name nor URL. */
export const serverKeyOf = (name: string, url: string): string =>
  Crypto.sha256Hex(`${name}\u0000${url}`);

/** Why a grant was, or wasn't, taken here. */
export type McpLoginSyncOutcome = "stored" | "stale" | "ignored";

export class McpLoginSync extends Context.Service<
  McpLoginSync,
  {
    /**
     * Seals this server's login if it changed and offers it to linked environments and the backup.
     * One that doesn't answer never undoes the local login.
     */
    readonly publish: (server: ResolvedMcpServer) => Effect.Effect<void>;
    /** Takes the newest login a linked environment or the backup has, if it is newer than here. */
    readonly pull: (server: ResolvedMcpServer) => Effect.Effect<void>;
    /** Pulls and publishes every shared server, as at startup. */
    readonly sync: Effect.Effect<void>;
    /** Waits out the work started in the background. */
    readonly drain: Effect.Effect<void>;
    /**
     * Opens a grant that came from elsewhere and puts it in place. `ignored`: it doesn't open, isn't
     * what it says, isn't shared here, was signed out or lapsed here, or can't be told apart by
     * account.
     */
    readonly receive: (
      grant: SealedGrant,
    ) => Effect.Effect<McpLoginSyncOutcome, McpLoginSyncStore.McpLoginSyncStoreError>;
    /** The sealed login a linked environment may have; none when it isn't shared. */
    readonly offer: (
      serverKey: string,
    ) => Effect.Effect<Option.Option<SealedGrant>, McpLoginSyncStore.McpLoginSyncStoreError>;
    /** Settles with a linked environment which sync key both keep, and says what is held here. */
    readonly answerKey: (
      environmentId: EnvironmentId,
      claim: PeerLoginSyncKeyClaim | undefined,
    ) => Effect.Effect<
      typeof PeerLoginSyncKeyAnswer.Type,
      McpLoginSyncStore.McpLoginSyncStoreError
    >;
    /**
     * Signs out here, then revokes the login on every linked environment that is online and in the
     * account backup. An environment that is off signs out when it next pulls the backup.
     */
    readonly signOutEverywhere: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<
      void,
      McpClientOAuth.McpClientOAuthError | McpLoginSyncStore.McpLoginSyncStoreError
    >;
    /** Deletes one helper file here, or here and on every synced environment. */
    readonly signOutHelper: (
      relative: string,
      scope: "this-environment" | "every-environment",
    ) => Effect.Effect<void, McpLoginSyncStore.McpLoginSyncStoreError>;
    /** Sharing and the last environment that updated the login. Never a token. */
    readonly status: (server: ResolvedMcpServer) => Effect.Effect<
      {
        readonly shareLogin: boolean;
        readonly lastUpdatedBy: string | undefined;
        readonly splitFrom: string | undefined;
      },
      McpLoginSyncStore.McpLoginSyncStoreError
    >;
  }
>()("t3/mcp/loginSync/McpLoginSync") {}

/** One of this environment's own HTTP servers, as agents reach it. */
interface LocalServer {
  readonly name: string;
  readonly url: string;
  /** As written in settings: `url` can hold what a `${NAME}` in it stands for, so it isn't saved. */
  readonly configuredUrl: string;
  readonly serverKey: string;
  readonly config: McpServerConfig;
  readonly server: ResolvedMcpServer;
  readonly secrets: Readonly<Record<string, string>>;
  /** Every variable it has, secret or not, by `kind:variable`. */
  readonly configured: ReadonlySet<string>;
  readonly shared: boolean;
  /** The projects' own servers that use the same login. */
  readonly projects: ReadonlyArray<ProjectServer>;
}

/** A project's own HTTP server. One by an environment server's name and address shares its login. */
interface ProjectServer {
  readonly projectId: ProjectId;
  readonly serverKey: string;
  readonly entry: McpServerProjectOverride;
  readonly secrets: Readonly<Record<string, string>>;
}

/** A login as sealed here, with what decides whether a sign-out elsewhere refuses it. */
interface OwnGrant {
  readonly grant: SealedGrant;
  readonly signInVersion: number;
}

/** Whether `left` was issued after `right`, as far as their expiry tells. */
const isLater = (
  left: McpClientOAuth.StoredToken | undefined,
  right: McpClientOAuth.StoredToken | undefined,
) =>
  left?.expiresAt !== undefined &&
  right?.expiresAt !== undefined &&
  left.expiresAt > right.expiresAt;

const PayloadJson = Schema.fromJsonString(McpLoginGrantPayload);
const encodePayload = Schema.encodeEffect(PayloadJson);
const decodePayload = Schema.decodeUnknownOption(PayloadJson);

/** Whether two servers' secrets give one name different values. */
const conflict = (
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
) => Object.entries(right).some(([name, value]) => (left[name] ?? value) !== value);

/** The headers that are sent. One not marked secret counts: it may name a key, or be one. */
const headersOf = (transport: McpServerProjectOverride["transport"]) =>
  transport?.type === "http" ? transport.headers.filter(({ value }) => value !== "") : [];

const plainHeadersOf = (config: McpServerConfig) =>
  headersOf(config.transport).filter(({ sensitive }) => !sensitive);

/** `config` with `change` applied to its headers. */
const withHeaders = (
  config: McpServerConfig,
  change: (headers: ReadonlyArray<McpServerVariable>) => ReadonlyArray<McpServerVariable>,
): McpServerConfig =>
  config.transport.type === "http"
    ? { ...config, transport: { ...config.transport, headers: change(config.transport.headers) } }
    : config;

const bytes = (text: string) => new TextEncoder().encode(text);
const digestOf = (grant: { readonly sealed: Uint8Array }) => Crypto.sha256Hex(grant.sealed);

/** Undefined unless it opens and says inside what it is labelled as outside. */
const openGrant = (
  key: Uint8Array,
  grant: McpAccountBackup.McpBackupGrant,
): McpLoginGrantPayload | undefined => {
  const opened = Crypto.open(key, grant.sealed, bytes(grant.serverKey));
  if (opened === undefined) return undefined;
  const payload = Option.getOrUndefined(decodePayload(new TextDecoder().decode(opened)));
  return payload !== undefined &&
    payload.version === grant.version &&
    payload.revoked === grant.revoked &&
    serverKeyOf(payload.serverName, payload.url) === grant.serverKey &&
    (payload.oauth === undefined || payload.oauth.url === payload.url)
    ? payload
    : undefined;
};

/**
 * Whether `left` is the key both environments keep. The one that sealed a grant first is, so the
 * backup it made still opens. Both sides decide the same way.
 */
const keepsKey = (left: PeerLoginSyncKeyClaim, right: PeerLoginSyncKeyClaim) => {
  const [leftUsed, rightUsed] = [left.firstUsedAt ?? Infinity, right.firstUsedAt ?? Infinity];
  return leftUsed === rightUsed ? left.keyId < right.keyId : leftUsed < rightUsed;
};

/** One line without the cause, which could hold a token. */
const logFailure = (operation: string, cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void;
  const error = Cause.squash(cause);
  return Effect.logWarning("mcp-login-sync.failed", {
    operation,
    cause: Predicate.hasProperty(error, "_tag") ? error._tag : "defect",
  });
};

const make = Effect.gen(function* () {
  const backup = yield* McpAccountBackup.McpAccountBackup;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = yield* PeerLinks.PeerLinks;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const peers = yield* McpLoginSyncPeer.McpLoginSyncPeer;
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* McpLoginSyncStore.McpLoginSyncStore;
  const expanded = expandMcpServers(
    yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  );
  const context = yield* Effect.context<never>();
  const fibers = yield* FiberSet.make<void>();
  // By URL, so a server and the ones split from it change together. Held only for local work,
  // never while asking a peer or the relay. A name ending in `Locked` runs under it.
  const lock = yield* KeyedLock.make<string>();
  const keyLock = yield* Semaphore.make(1);
  /** Whose sign-in each is, where the tokens don't say and the issuer did. */
  const identified = new Map<string, McpLoginAccount>();
  /** The sync key whose copy for this environment is at the relay. */
  let backedUpKey: string | undefined;

  const off = () => McpLoginSyncPeer.loginSyncOff(links, settings);

  /**
   * Runs `effect` behind the caller. It gets this service's own context: a recovery's would tie a
   * later import to sign-outs counted when that recovery began.
   */
  const background = <E>(operation: string, effect: Effect.Effect<void, E>) =>
    FiberSet.run(
      fibers,
      effect.pipe(
        Effect.catchCause((cause) => logFailure(operation, cause)),
        Effect.updateContext((_: Context.Context<never>) => context),
      ),
      { startImmediately: true },
    ).pipe(Effect.asVoid);

  const keyOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? serverKeyOf(server.name, server.transport.url) : undefined;

  /** None when settings can't be read: then nothing is synced. */
  const readSettings = settings.getSettings.pipe(
    Effect.catch((error) =>
      logFailure("read-settings", Cause.fail(error)).pipe(Effect.as(undefined)),
    ),
  );

  const serversBy = Effect.fnUntraced(function* (expand: ReturnType<typeof expandMcpServers>) {
    const current = yield* readSettings;
    if (current === undefined) return { locals: [], projects: [] };
    const entries = Object.entries(current.mcpServers);
    const owned = Object.entries(current.projectSettingsOverrides).flatMap(([id, overrides]) =>
      Object.entries(overrides.mcpServers ?? {}).flatMap(([name, entry]) =>
        entry.transport?.type === "http"
          ? [{ projectId: ProjectId.make(id), name, entry, url: entry.transport.url }]
          : [],
      ),
    );
    const servers = yield* expand([
      ...entries.map(([name, config]) => ({ name, transport: config.transport })),
      // Only their addresses matter here, so nothing else in them is looked up.
      ...owned.map(({ name, url }) => ({
        name,
        transport: { type: "http" as const, url, headers: [] },
      })),
    ]);
    const projects = owned.flatMap(
      ({ projectId, name, entry }, index): ReadonlyArray<ProjectServer> => {
        const serverKey = keyOf(servers[entries.length + index]!);
        if (serverKey === undefined) return [];
        const secrets = exportProjectMcpServerSecretValues(current, projectId, name);
        return [{ projectId, serverKey, entry, secrets }];
      },
    );
    const locals = entries.flatMap(([name, config], index): ReadonlyArray<LocalServer> => {
      const server = servers[index]!;
      const { transport } = config;
      if (server.transport.type !== "http" || transport.type !== "http") return [];
      const { url } = server.transport;
      const serverKey = serverKeyOf(name, url);
      return [
        {
          name,
          url,
          configuredUrl: transport.url,
          serverKey,
          config,
          server,
          secrets: exportMcpServerSecretValues(current, name, new Map()),
          configured: new Set([
            ...transport.headers.map((header) => `header:${header.name}`),
            ...(transport.oauth?.clientSecret === undefined ? [] : ["oauth:clientSecret"]),
          ]),
          // An unset `${NAME}` leaves the address unknown here.
          shared: config.shareLogin !== false && !url.includes("${"),
          projects: projects.filter((project) => project.serverKey === serverKey),
        },
      ];
    });
    return { locals, projects };
  });

  const servers = serversBy(expanded);
  const locals = Effect.map(servers, (all) => all.locals);

  const localOf = (serverKey: string) =>
    Effect.map(locals, (all) => all.find((local) => local.serverKey === serverKey));

  const newSignIn = Effect.map(Clock.currentTimeMillis, (at): SignIn => ({
    id: Crypto.newSignInId(),
    version: undefined,
    at,
  }));

  /**
   * Records a login stored here that has no sign-in, as one from before login sync: once it ends,
   * only that tells its server from one that never had a login. Asks nobody, and also covers what
   * isn't shared, now or under a policy, isn't in settings, or no longer fits the server's client.
   */
  const recordLocked = Effect.fnUntraced(function* (serverKey: string, server: ResolvedMcpServer) {
    const login = yield* store.login(serverKey);
    if (login.signedOut || login.signIn !== undefined) return;
    if (!(yield* oauth.storesGrant(server))) return;
    yield* store.saveLogin(serverKey, { ...login, signIn: yield* newSignIn });
  });
  const recordStored = Effect.fnUntraced(function* (server: ResolvedMcpServer) {
    const serverKey = keyOf(server);
    if (serverKey === undefined || server.transport.type !== "http") return;
    yield* lock.withLock(
      server.transport.url,
      Effect.uninterruptible(recordLocked(serverKey, server)),
    );
  });
  /** For a login that isn't about to be forgotten, or is recorded again before that. */
  const tryRecord = (server: ResolvedMcpServer) =>
    Effect.catchCause(recordStored(server), (cause) => logFailure("record-login", cause));
  const recordAll = (servers: ReadonlyArray<LocalServer>) =>
    Effect.forEach(servers, ({ server }) => tryRecord(server), { discard: true });

  /** The key this environment trusts. A lost one comes back only as the very same key. */
  const trustedKey = Effect.gen(function* () {
    const held = yield* store.syncKey;
    if (held.key !== undefined || held.claim === undefined) return held.key;
    const { keyId, firstUsedAt } = held.claim;
    const wrapped = yield* backup.downloadWrappedKey.pipe(Effect.orElseSucceed(() => undefined));
    const { privateKey } = yield* store.wrapKeyPair;
    const key = wrapped && Crypto.unwrapKey(privateKey, wrapped);
    // The relay can wrap a key of its own to this environment, so its word is not enough.
    if (key === undefined || Crypto.sha256Hex(key) !== keyId) return undefined;
    yield* store.saveSyncKey(key, firstUsedAt);
    return key;
  }).pipe(keyLock.withPermit);

  /** The key to seal with, made on first use; none while a trusted one is lost. */
  const sealingKey = Effect.gen(function* () {
    const { key, claim } = yield* store.syncKey;
    if (key === undefined && claim !== undefined) return undefined;
    const sealing = key ?? Crypto.generateSyncKey();
    if (claim?.firstUsedAt == null) {
      yield* store.saveSyncKey(sealing, yield* Clock.currentTimeMillis);
    }
    return sealing;
  }).pipe(keyLock.withPermit);

  /** Pins the peer's wrap key as it gives it now, over the full-access link. */
  const pinned = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const publicKey = yield* peers.wrapKey(environmentId);
    if (Option.isSome(publicKey)) yield* store.pin(environmentId, publicKey.value);
    return publicKey;
  });

  // Dies without the cause, which would quote the payload.
  const sealPayload = (key: Uint8Array, serverKey: string, payload: McpLoginGrantPayload) =>
    encodePayload(payload).pipe(
      Effect.catch(() => Effect.die("An MCP login could not be encoded.")),
      Effect.map((text) => Crypto.seal(key, bytes(text), bytes(serverKey))),
    );

  /**
   * Replaces what is held for a signed-out server with `payload` less its tokens. It is never
   * offered; its secrets tell which ones the user changes before the next sign-in.
   */
  const keepSignedOutLocked = Effect.fnUntraced(function* (
    held: SealedGrant,
    payload: McpLoginGrantPayload,
  ) {
    const { oauth: _tokens, ...rest } = payload;
    const { key } = yield* store.syncKey;
    yield* store.remove(held.serverKey);
    if (key === undefined) return;
    yield* store.save({ ...held, sealed: yield* sealPayload(key, held.serverKey, rest) });
  });

  /**
   * Seals every record with the key that replaced `replaced`, also of servers that aren't shared: a
   * login that lapses later leaves only its record to tell whose the secrets here are.
   */
  const resealRecords = Effect.fnUntraced(function* (replaced: Uint8Array) {
    for (const { serverKey, url } of yield* locals) {
      yield* lock.withLock(
        url,
        Effect.gen(function* () {
          const { signedOut } = yield* store.login(serverKey);
          const held = Option.getOrUndefined(yield* store.load(serverKey));
          const payload = held && openGrant(replaced, held);
          if (held === undefined || payload === undefined) return;
          if (signedOut) return yield* keepSignedOutLocked(held, payload);
          const { key } = yield* store.syncKey;
          if (key === undefined) return;
          // A new version, or the backup would keep the one only the old key opens.
          const version = held.version + 1;
          yield* store.save({
            ...held,
            version,
            sealed: yield* sealPayload(key, serverKey, { ...payload, version }),
            updatedByEnvironmentId: yield* environment.getEnvironmentId,
          });
        }).pipe(Effect.uninterruptible),
      );
    }
  });

  /** Replaces this environment's key with the peer's. Only ever called with a peer's answer. */
  const adoptKey = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    claim: PeerLoginSyncKeyClaim,
    wrappedKey: string,
  ) {
    // Taken only from a peer whose own wrap key is pinned here first.
    if (Option.isNone(yield* pinned(environmentId))) return false;
    const { privateKey } = yield* store.wrapKeyPair;
    const wrapped = Result.getOrUndefined(Base64.decode(wrappedKey));
    const key = wrapped && Crypto.unwrapKey(privateKey, wrapped);
    if (key === undefined || Crypto.sha256Hex(key) !== claim.keyId) return false;
    const { adopted, replaced } = yield* Effect.gen(function* () {
      const held = yield* store.syncKey;
      if (held.key !== undefined && held.claim !== undefined && !keepsKey(claim, held.claim)) {
        return { adopted: false, replaced: undefined };
      }
      yield* store.saveSyncKey(key, claim.firstUsedAt);
      return { adopted: true, replaced: held.key };
    }).pipe(keyLock.withPermit, Effect.uninterruptible);
    // Not under the key's lock, which sealing takes under a server's.
    if (replaced !== undefined) yield* resealRecords(replaced);
    return adopted;
  });

  /** Leaves this environment's own copy of the key at the relay, for when it loses the key. */
  const backUpKey = Effect.gen(function* () {
    const { key, claim } = yield* store.syncKey;
    if (key === undefined || claim === undefined || claim.keyId === backedUpKey) return;
    const environmentId = yield* environment.getEnvironmentId;
    const { publicKey } = yield* store.wrapKeyPair;
    yield* backup.publishWrapKey(publicKey);
    const stored = yield* backup.uploadWrappedKeys([
      { environmentId, wrappedKey: Crypto.wrapKey(publicKey, key) },
    ]);
    if (stored.includes(environmentId)) backedUpKey = claim.keyId;
  });

  /** Whether a header or secret, of `local` or of a project's server, goes out with its login. */
  const sendsOwn = (local: LocalServer) =>
    [
      { transport: local.config.transport, secrets: local.secrets },
      ...local.projects.map(({ entry, secrets }) => ({ transport: entry.transport, secrets })),
    ].some(
      ({ transport, secrets }) =>
        Object.keys(secrets).length > 0 || headersOf(transport).length > 0,
    );

  const openHeld = Effect.fnUntraced(function* (serverKey: string) {
    const held = Option.getOrUndefined(yield* store.load(serverKey));
    const { key } = yield* store.syncKey;
    return { held, payload: held && key && openGrant(key, held) };
  });

  /**
   * Counts a login that lapsed before it was ever sealed as signed out if headers or secrets went
   * out with it: nothing says whose they are, so they may join no login until the user signs in
   * again. A secret removed since counts too, or sharing its removal would make a record that names
   * nobody.
   */
  const retireLocked = Effect.fnUntraced(function* (
    local: LocalServer,
    grant: McpClientOAuth.StoredToken | undefined,
  ) {
    if (grant !== undefined) return;
    const login = yield* store.login(local.serverKey);
    if (Object.keys(login.secrets).length === 0 && !sendsOwn(local)) return;
    if (login.signedOut || login.signIn === undefined || login.signIn.version !== undefined) return;
    const { held, payload } = yield* openHeld(local.serverKey);
    yield* store.saveLogin(local.serverKey, {
      ...login,
      signedOut: true,
      floor: Math.max(login.floor, held?.version ?? 0),
    });
    // An earlier sign-in's. One that doesn't open may yet be sealed again with the new key.
    if (held !== undefined && payload) yield* keepSignedOutLocked(held, payload);
  });

  /** Whose login a server has here, as far as anything has said. */
  const accountOf = (
    grant: McpClientOAuth.StoredToken | undefined,
    signInId: string | undefined,
    held: McpLoginGrantPayload | undefined,
  ): McpLoginAccount => {
    const named = grant && accountIdentity(grant);
    if (named !== undefined && named.accountId !== "unknown") return named;
    if (signInId !== undefined && held?.signIn?.id === signInId && held.accountId !== "unknown") {
      return { accountId: held.accountId, accountLabel: held.accountLabel };
    }
    return (
      (signInId === undefined ? undefined : identified.get(signInId)) ?? {
        accountId: "unknown",
        accountLabel: undefined,
      }
    );
  };

  /** Asks the issuer whose login this is when nothing here says. Not under the lock. */
  const identify = Effect.fnUntraced(function* (local: LocalServer) {
    const grant = yield* oauth.exportGrant(local.server);
    const { signIn } = yield* store.login(local.serverKey);
    if (grant === undefined || signIn === undefined || identified.has(signIn.id)) return;
    const { payload } = yield* openHeld(local.serverKey);
    if (accountOf(grant, signIn.id, payload).accountId !== "unknown") return;
    const account = yield* oauth.identify(local.server, grant);
    // No answer is asked for again: the issuer may be down, or the token expired.
    if (account.accountId !== "unknown") identified.set(signIn.id, account);
  });

  /**
   * This server's login, sealed. It gets a new version, above `above`, only when it differs from
   * what was last sealed. Undefined when there is none to share.
   */
  const sealLocked = Effect.fnUntraced(function* (
    local: LocalServer,
    above = 0,
    // Its secrets were just put in place, so none of them is a change made here.
    installed = false,
  ): Effect.fn.Return<OwnGrant | undefined, McpLoginSyncStore.McpLoginSyncStoreError> {
    if (!local.shared) return undefined;
    const grant = yield* oauth.exportGrant(local.server);
    if (!installed) {
      // The server may only just have been added, and be asked about before a sync.
      yield* recordLocked(local.serverKey, local.server);
      yield* retireLocked(local, grant);
    }
    const login = yield* store.login(local.serverKey);
    const { held, payload } = yield* openHeld(local.serverKey);
    const same =
      login.signIn !== undefined && payload?.signIn?.id === login.signIn.id ? payload : undefined;
    const { secrets, tracked } = trackSecrets({
      tracked: login.secrets,
      values: local.secrets,
      configured: local.configured,
      last: (installed ? same : payload)?.secrets ?? {},
      sameLogin: same !== undefined,
    });
    const secretRevisions = revisionsOf(tracked, secrets);
    if (login.signedOut) {
      // Still noted, or the next login to arrive would bring back what was removed meanwhile.
      if (!Equal.equals(tracked, login.secrets)) {
        if (held !== undefined && payload) {
          yield* keepSignedOutLocked(held, { ...payload, secrets, secretRevisions });
        }
        yield* store.saveLogin(local.serverKey, { ...login, secrets: tracked });
      }
      return undefined;
    }
    const unread = held !== undefined && payload === undefined;
    // Only that record says whose these are, so it isn't replaced with one that can't.
    if (unread && !installed && grant === undefined) {
      // Removals are still noted, or the next login to arrive would bring back what they removed.
      const removed = Object.entries(tracked).filter(([, { state }]) => state === "removed");
      const noted = { ...login.secrets, ...Object.fromEntries(removed) };
      if (!Equal.equals(noted, login.secrets)) {
        yield* store.saveLogin(local.serverKey, { ...login, secrets: noted });
      }
      return undefined;
    }
    const signIn = login.signIn ?? (yield* newSignIn);
    const removals = Object.values(tracked).some(({ state }) => state === "removed");
    if (grant === undefined && Object.keys(local.secrets).length === 0 && !removals) {
      return undefined;
    }
    const key = yield* sealingKey;
    if (key === undefined) return undefined;
    const account = accountOf(grant, signIn.id, payload);
    const unchanged =
      same !== undefined &&
      (grant === undefined || Equal.equals(same.oauth, grant)) &&
      Equal.equals(same.secrets, secrets) &&
      Equal.equals(same.secretRevisions, secretRevisions) &&
      same.accountId === account.accountId;
    if (held !== undefined && same?.signIn !== undefined && unchanged && held.version > above) {
      return { grant: held, signInVersion: same.signIn.version };
    }
    const version = Math.max(held?.version ?? 0, login.floor, above) + 1;
    const signInVersion = signIn.version ?? version;
    const { transport } = local.config;
    const client = transport.type === "http" ? transport.oauth : undefined;
    const sealedPayload = yield* sealPayload(key, local.serverKey, {
      version,
      serverName: local.name,
      url: local.url,
      accountId: account.accountId,
      ...(account.accountLabel === undefined ? {} : { accountLabel: account.accountLabel }),
      ...((grant ?? same?.oauth) === undefined ? {} : { oauth: grant ?? same?.oauth }),
      secrets,
      secretRevisions,
      revoked: false,
      signIn: { id: signIn.id, version: signInVersion, at: signIn.at },
      definition: {
        url: local.configuredUrl,
        ...(client === undefined
          ? {}
          : {
              oauth: {
                clientId: client.clientId,
                ...(client.issuer === undefined ? {} : { issuer: client.issuer }),
                ...(client.tokenEndpoint === undefined
                  ? {}
                  : { tokenEndpoint: client.tokenEndpoint }),
              },
            }),
      },
    });
    const sealed: SealedGrant = {
      serverKey: local.serverKey,
      version,
      revoked: false,
      sealed: sealedPayload,
      updatedByEnvironmentId: yield* environment.getEnvironmentId,
    };
    yield* store.saveLogin(local.serverKey, {
      ...login,
      signIn: { ...signIn, version: signInVersion },
      secrets: tracked,
    });
    yield* store.save(sealed);
    return { grant: sealed, signInVersion };
  });

  // Uninterruptible, as is `receive`: a recovery that times out must not leave a login in place
  // under another sign-in's record.
  // Read again under the lock: `local` may be from before a login arrived, and what that changed
  // would look like the user changing it back.
  const seal = (local: LocalServer, above?: number) =>
    lock.withLock(
      local.url,
      Effect.uninterruptible(
        Effect.flatMap(localOf(local.serverKey), (now) =>
          now === undefined ? Effect.undefined : sealLocked(now, above),
        ),
      ),
    );

  /** Asked right before a login leaves: sharing may have been turned off since it was sealed. */
  const sharedNow = (serverKey: string) =>
    Effect.map(localOf(serverKey), (now) => !off() && now?.shared === true);

  /**
   * The server `payload` describes, without its secrets. Undefined unless `configured` leads to its
   * address here: a `${NAME}` in it may stand for a secret, so what it expands to is never saved.
   */
  const configOf = Effect.fnUntraced(function* (
    payload: McpLoginGrantPayload,
    configured = payload.definition?.url,
  ) {
    if (configured === undefined) return undefined;
    const [server] = yield* expanded([
      { name: payload.serverName, transport: { type: "http", url: configured, headers: [] } },
    ]);
    if (server?.transport.type !== "http" || server.transport.url !== payload.url) return undefined;
    const oauth = payload.definition?.oauth;
    const config: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: configured,
        headers: [],
        ...(oauth === undefined ? {} : { oauth }),
      },
    };
    return config;
  });

  /**
   * Puts a login in place under `name`, adding the server when `local` is missing. Undefined, with
   * settings and the login as they were, when it isn't shared, or settings or the sign-in refuse it.
   * `undo` puts them back later.
   */
  const installLocked = Effect.fnUntraced(function* (input: {
    readonly name: string;
    readonly local: LocalServer | undefined;
    /** What to save, apart from `secrets`. */
    readonly config: McpServerConfig;
    readonly url: string;
    /** Absent, the tokens held here stay. */
    readonly oauth: McpClientOAuth.StoredToken | undefined;
    /** What was held when it was decided to replace it. */
    readonly replacing: McpClientOAuth.StoredToken | undefined;
    /** No login was stored by this name when it was decided to add the server, nor may be now. */
    readonly unused?: boolean;
    readonly secrets: MergedSecrets;
    readonly signIn: SignIn | undefined;
  }) {
    const { name, local, config, secrets } = input;
    if (local?.shared === false) return undefined;
    const next = withMcpServerSecretValues(config, secrets.set, secrets.removed);
    const serverKey = serverKeyOf(name, input.url);
    const login = yield* store.login(serverKey);
    let replaced:
      | {
          readonly before: McpServerConfig | undefined;
          readonly after: McpServerConfig | undefined;
        }
      | undefined;
    let imported:
      | { readonly server: ResolvedMcpServer; readonly grant: McpClientOAuth.StoredToken }
      | undefined;
    const undo = Effect.gen(function* () {
      if (imported !== undefined) {
        const { server, grant } = imported;
        const undone = yield* local === undefined || input.replacing === undefined
          ? oauth.discardGrant(server, grant)
          : oauth.importGrant(local.server, input.replacing, { grant }).pipe(Effect.as(true));
        // Signed in again or refreshed since: that login needs what was put in place with it.
        if (!undone) return;
      }
      // Settings are put back even so: this may be what failed in the first place.
      yield* store
        .saveLogin(serverKey, login)
        .pipe(Effect.catchCause((cause) => logFailure("undo", cause)));
      if (replaced === undefined) return;
      const { before, after } = replaced;
      yield* settings.updateSettings({ mcpServers: { [name]: before ?? null } }, (current) =>
        // Edited since: that edit stays.
        Equal.equals(current.mcpServers[name], after),
      );
    }).pipe(Effect.catchCause((cause) => logFailure("undo", cause)));
    const refused = Effect.as(undo, undefined);

    // What the login is put in place with. A secret the user removes from here on is still tracked
    // as being here, so that sealing notices.
    let present = local?.secrets ?? {};
    if (local === undefined || !Equal.equals(next, local.config)) {
      let before: McpServerConfig | undefined;
      // A refused guard saves nothing, and doesn't fail.
      let allowed = false;
      const saved = yield* settings
        .updateSettings({ mcpServers: { [name]: next } }, (current) => {
          // Changed or added here since it was read: that edit stays.
          const now = current.mcpServers[name];
          before = now;
          allowed = Equal.equals(now, local?.config);
          return allowed;
        })
        .pipe(
          Effect.map((current) => (allowed ? current : undefined)),
          Effect.catch((error) =>
            logFailure("save-server", Cause.fail(error)).pipe(Effect.as(undefined)),
          ),
        );
      if (saved === undefined) return undefined;
      // As saved, not read again: an edit made right after must not be taken for this one.
      replaced = { before, after: saved.mcpServers[name] };
      present = exportMcpServerSecretValues(saved, name, new Map());
    }
    const placed = yield* localOf(serverKey);
    if (placed === undefined || !placed.shared) return yield* refused;
    // Nothing had to be saved, so nothing has compared it yet.
    if (replaced === undefined && !Equal.equals(placed.config, next)) return yield* refused;
    if (input.oauth !== undefined) {
      // A login left under a name that no server had is no one's, unless told otherwise.
      const replacing =
        local === undefined && input.unused !== true ? undefined : { grant: input.replacing };
      const taken = yield* oauth.importGrant(placed.server, input.oauth, replacing).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!taken) return yield* refused;
      imported = { server: placed.server, grant: input.oauth };
    }
    const saveLogin = store.saveLogin(serverKey, {
      signedOut: false,
      floor: login.floor,
      signIn: input.signIn,
      // One this environment has as plain text, or has no place for, is only passed on.
      secrets: Object.fromEntries(
        Object.entries(secrets.tracked).map(([secret, known]) => [
          secret,
          known.state === "here" && present[secret] === undefined
            ? { ...known, state: "elsewhere" as const }
            : known,
        ]),
      ),
    });
    yield* saveLogin.pipe(Effect.tapError(() => undo));
    return { placed, undo };
  });

  /** Every name a server has in `current`, a project's own included. */
  const namesIn = (current: ServerSettingsValue | undefined) =>
    new Set([
      ...Object.keys(current?.mcpServers ?? {}),
      ...Object.values(current?.projectSettingsOverrides ?? {}).flatMap(({ mcpServers }) =>
        Object.keys(mcpServers ?? {}),
      ),
    ]);

  /**
   * Renames projects' own servers that use the login of `local` to `name`, where that login now is
   * too. Returns what puts them back; undefined, with none moved, when settings refuse it.
   */
  const moveProjectsLocked = Effect.fnUntraced(function* (local: LocalServer, name: string) {
    let undo: Effect.Effect<void> = Effect.void;
    /** Sets one server of a project, unless it was edited since. Its value as saved. */
    const set = Effect.fnUntraced(function* (
      projectId: ProjectId,
      server: string,
      before: McpServerProjectOverride | undefined,
      after: McpServerProjectOverride | undefined,
    ) {
      const entryIn = (current: ServerSettingsValue) =>
        current.projectSettingsOverrides[projectId]?.mcpServers?.[server];
      let allowed = false;
      const saved = yield* settings.updateSettings(
        after === undefined
          ? { removeProjectMcpServer: { projectId, name: server } }
          : { setProjectMcpServer: { projectId, name: server, server: after } },
        (current) => (allowed = Equal.equals(entryIn(current), before)),
      );
      return { allowed, after: entryIn(saved) };
    });
    const move = Effect.fnUntraced(function* (
      projectId: ProjectId,
      server: string,
      before: McpServerProjectOverride | undefined,
      after: McpServerProjectOverride | undefined,
    ) {
      const done = yield* set(projectId, server, before, after).pipe(
        Effect.catch((error) =>
          Effect.as(logFailure("move-project-server", Cause.fail(error)), undefined),
        ),
      );
      if (done?.allowed !== true) return false;
      undo = Effect.andThen(
        set(projectId, server, done.after, before).pipe(
          Effect.catchCause((cause) => logFailure("undo", cause)),
        ),
        undo,
      );
      return true;
    });
    for (const { projectId, entry } of local.projects) {
      const current = yield* readSettings;
      const there = current?.projectSettingsOverrides[projectId]?.mcpServers?.[name];
      // The project has its own server by that name. Its old one gets a name without a login.
      const taken = there?.transport !== undefined && !Equal.equals(there, entry);
      const names = namesIn(current);
      let to = taken ? splitServerName(name, names, undefined) : name;
      while (taken && (yield* oauth.storesGrant({ ...local.server, name: to }))) {
        to = splitServerName(name, names.add(to), undefined);
      }
      const moved =
        (yield* move(projectId, to, taken ? undefined : there, entry)) &&
        // Switched off there, the other account's server isn't switched on instead.
        (yield* move(projectId, local.name, entry, entry.enabled ? undefined : { enabled: false }));
      if (!moved) {
        yield* undo;
        return undefined;
      }
    }
    return undo;
  });

  /** Keeps two accounts' logins to one server: the earlier sign-in keeps the name. */
  const splitLocked = Effect.fnUntraced(function* (
    local: LocalServer,
    own: {
      readonly account: McpLoginAccount;
      readonly payload: McpLoginGrantPayload;
      readonly grant: McpClientOAuth.StoredToken | undefined;
    },
    theirs: McpLoginGrantPayload,
  ) {
    // Neither keeps its record where it goes, and the tokens may not say whose they are. Unknown
    // there, a login that arrives again would be split off again.
    for (const { signIn, accountId, accountLabel } of [own.payload, theirs]) {
      if (signIn !== undefined && accountId !== "unknown") {
        identified.set(signIn.id, { accountId, accountLabel });
      }
    }
    const [ownAt, theirsAt] = [own.payload.signIn?.at ?? 0, theirs.signIn?.at ?? Infinity];
    const theyKeepName =
      theirsAt === ownAt ? theirs.accountId < own.account.accountId : theirsAt < ownAt;
    const moving = theyKeepName ? own.payload : theirs;
    const movingConfig = theyKeepName ? local.config : yield* configOf(theirs, local.configuredUrl);

    // Split before, here or on another environment, this account already has its server.
    let target: LocalServer | undefined;
    let targetAt = -Infinity;
    let targetGrant: McpClientOAuth.StoredToken | undefined;
    let targetSignIn: SignIn | undefined;
    for (const other of yield* locals) {
      if (other.url !== local.url || other.serverKey === local.serverKey) continue;
      const login = yield* store.login(other.serverKey);
      // Signed out of on purpose: this sign-in must not come back under that name, or another.
      if (login.signedOut && login.signIn !== undefined && login.signIn.id === moving.signIn?.id) {
        return "ignored" as const;
      }
      const grant = yield* oauth.exportGrant(other.server);
      const { payload } = yield* openHeld(other.serverKey);
      if (accountOf(grant, login.signIn?.id, payload).accountId !== moving.accountId) continue;
      // The user keeps this account's server to themselves here.
      if (!other.shared) return "ignored" as const;
      // Notes a header removed there since, which this login must not bring back.
      yield* sealLocked(other);
      target = other;
      targetGrant = grant;
      targetSignIn = login.signIn;
      targetAt = grant === undefined ? -Infinity : (login.signIn?.at ?? 0);
    }
    const movingAt = moving.signIn?.at ?? 0;
    let undoMove: Effect.Effect<void> = Effect.void;
    // What is known where the login comes from, when that is here.
    const from = theyKeepName ? (yield* store.login(local.serverKey)).secrets : {};
    const known = target && (yield* store.login(target.serverKey)).secrets;
    // The other headers of this server go where its login goes, but replace none there, nor bring
    // back a secret removed there.
    const added =
      target === undefined || !theyKeepName
        ? []
        : plainHeadersOf(local.config).filter(({ name }) => {
            const state = known?.[`header:${name}`]?.state;
            return (
              (state === undefined || state === "elsewhere") &&
              !headersOf(target?.config.transport).some(
                (header) => header.name.toLowerCase() === name.toLowerCase(),
              )
            );
          });
    const targetConfig = target && withHeaders(target.config, (headers) => [...headers, ...added]);
    if (target === undefined || targetAt < movingAt) {
      const current = yield* readSettings;
      const name =
        target?.name ?? splitServerName(local.name, namesIn(current), moving.accountLabel);
      const config = targetConfig ?? movingConfig;
      if (config === undefined) return "ignored" as const;
      const moved = yield* installLocked({
        name,
        local: target,
        config,
        url: moving.url,
        oauth: moving.oauth,
        replacing: targetGrant,
        secrets: moveSecrets(from, known ?? {}, moving),
        signIn: {
          id: moving.signIn?.id ?? Crypto.newSignInId(),
          version: undefined,
          at: movingAt,
        },
      });
      // Nothing has been overwritten yet, so both logins stay where they were.
      if (moved === undefined) return "ignored" as const;
      target = moved.placed;
      undoMove = moved.undo;
    } else {
      // Its login is the newer one and stays, but what only the older one has is about to go.
      const secrets = addUnknownSecrets(known ?? {}, from, moving);
      if (secrets !== undefined || added.length > 0) {
        const moved = yield* installLocked({
          name: target.name,
          local: target,
          config: targetConfig ?? target.config,
          url: moving.url,
          oauth: undefined,
          replacing: targetGrant,
          secrets: secrets ?? { set: {}, removed: new Set(), tracked: known ?? {} },
          signIn: targetSignIn,
        });
        if (moved === undefined) return "ignored" as const;
        target = moved.placed;
        undoMove = moved.undo;
      }
    }
    let kept = local;
    if (theyKeepName) {
      // The name goes to another account, so projects' own servers by it follow their login.
      const undoProjects = yield* moveProjectsLocked(local, target.name);
      if (undoProjects === undefined) {
        yield* undoMove;
        return "ignored" as const;
      }
      undoMove = Effect.andThen(undoProjects, undoMove);
      // Not merged: what this server had belongs to the account that moved, so all of it goes.
      const merged = mergeSecrets({}, theirs);
      const others = Object.keys(local.secrets).filter((name) => merged.set[name] === undefined);
      const installed = yield* installLocked({
        name: local.name,
        local,
        config: withHeaders(local.config, (headers) =>
          headers.filter(({ sensitive, value }) => sensitive || value === ""),
        ),
        url: theirs.url,
        oauth: theirs.oauth,
        replacing: own.grant,
        secrets: { ...merged, removed: new Set([...merged.removed, ...others]) },
        signIn: theirs.signIn,
      }).pipe(Effect.tapError(() => undoMove));
      if (installed === undefined) {
        // The account that moved still has its login here, and two copies would spend each other's.
        yield* undoMove;
        return "ignored" as const;
      }
      kept = installed.placed;
    }
    // Only now, as a sealed login can reach other environments.
    yield* sealLocked(target, 0, true);
    // Above both, so every environment and the backup settle on the login that kept the name.
    yield* sealLocked(kept, theirs.version, true);
    for (const { serverKey } of [local, target]) yield* background("share", share(serverKey));
    return "stored" as const;
  });

  /**
   * A sign-out everywhere. The sealed payload must say it is revoked, and its version must be newer
   * than the sign-in held here. The grant is dropped without the sign-out hook: that hook takes the
   * same lock this already holds.
   */
  const revokeLocked = (
    grant: SealedGrant,
    opened: McpLoginGrantPayload,
  ): Effect.Effect<McpLoginSyncOutcome, McpLoginSyncStore.McpLoginSyncStoreError> =>
    lock.withLock(
      opened.url,
      Effect.gen(function* () {
        const local = yield* localOf(grant.serverKey);
        if (local?.shared === false) return "ignored" as const;
        const login = yield* store.login(grant.serverKey);
        if (opened.version <= login.floor && login.signedOut) return "stale" as const;
        const signInVersion = login.signIn?.version ?? 0;
        if (opened.version <= signInVersion) return "stale" as const;
        if (local !== undefined) {
          const held = yield* oauth.exportGrant(local.server);
          if (held !== undefined) {
            yield* oauth.discardGrant(local.server, held).pipe(Effect.orDie);
          }
        }
        yield* store.saveLogin(grant.serverKey, {
          ...login,
          signedOut: true,
          floor: Math.max(login.floor, opened.version),
        });
        yield* store.save({ ...grant, revoked: true });
        return "stored" as const;
      }),
    );

  /** `refused`: the refresh token held here that the issuer no longer takes, while recovering. */
  const receive = Effect.fn("McpLoginSync.receive")(function* (
    grant: SealedGrant,
    refused?: string,
  ): Effect.fn.Return<McpLoginSyncOutcome, McpLoginSyncStore.McpLoginSyncStoreError> {
    const { key } = yield* store.syncKey;
    if (off() || key === undefined) return "ignored" as const;
    if (grant.serverKey.startsWith("helper-")) return yield* receiveHelper(grant, key);
    const opened = openGrant(key, grant);
    if (opened === undefined) return "ignored" as const;
    if (grant.revoked) return yield* revokeLocked(grant, opened);
    return yield* lock.withLock(
      opened.url,
      Effect.gen(function* () {
        const local = yield* localOf(grant.serverKey);
        if (local?.shared === false) return "ignored" as const;
        if (local === undefined) {
          // The name is taken by a server at another address.
          const current = yield* readSettings;
          if (current === undefined || current.mcpServers[opened.serverName] !== undefined) {
            return "ignored" as const;
          }
        }
        const login = yield* store.login(grant.serverKey);
        if (local === undefined) {
          // Without a server here, a login by this name and address is a project's, or left from a
          // removed server. Nothing is sealed to compare it with, so it is never replaced, nor is
          // another put with the headers of one that ended.
          const projects = (yield* servers).projects.filter(
            (project) => project.serverKey === grant.serverKey,
          );
          const stored = yield* oauth.storesGrant({
            name: opened.serverName,
            transport: { type: "http", url: opened.url, headers: [] },
          });
          // Signed out of with no project using it, a newer sign-in may bring the server back.
          const used = login.signedOut ? projects.length > 0 : login.signIn !== undefined;
          const conflicts = projects.some(({ secrets }) => conflict(secrets, opened.secrets));
          const headed = projects.some(({ entry }) => headersOf(entry.transport).length > 0);
          if (stored || used || conflicts || (headed && login.signIn !== undefined)) {
            return "ignored" as const;
          }
        }
        const before = Option.getOrUndefined(yield* store.load(grant.serverKey));
        // Signed out of or removed here: only a sign-in made after that brings it back.
        if (login.signedOut || (local === undefined && before !== undefined)) {
          const floor = Math.max(login.floor, before?.version ?? 0);
          if ((opened.signIn?.version ?? 0) <= floor) return "ignored" as const;
        }

        const own = local && (yield* sealLocked(local));
        const ownGrant = local && (yield* oauth.exportGrant(local.server));
        // For another OAuth client than this server's: a project's own by its name may be using it.
        if (local !== undefined && local.projects.length > 0 && ownGrant === undefined) {
          if (yield* oauth.storesGrant(local.server)) return "ignored" as const;
        }
        // Read again: another key may have been adopted while this waited, and what is here is
        // sealed with that one. Unless both open, there is no telling whose login is replaced.
        const { key: current } = yield* store.syncKey;
        const theirs = current && openGrant(current, grant);
        const mine = current && own && openGrant(current, own.grant);
        if (current === undefined || theirs === undefined) return "ignored" as const;
        if (ownGrant !== undefined && mine === undefined) return "ignored" as const;
        // Signed out or lapsed, there is no login to compare, but the headers here are still the
        // account's that was. Only a record of that very sign-in tells whose: there is none if it
        // wasn't shared, and an earlier one can be another account's.
        const inUse = local !== undefined && sendsOwn(local);
        // Only secrets are compared: others aren't sent, and may be no one's.
        const conflicts =
          local !== undefined &&
          [local, ...local.projects].some(({ secrets }) => conflict(secrets, theirs.secrets));
        if (local !== undefined && mine === undefined && inUse) {
          // Read again: sealing records a login nobody had, and that one ended.
          const { signedOut, signIn } = yield* store.login(grant.serverKey);
          const had = signedOut || signIn !== undefined || before !== undefined;
          // A header or secret with no sign-in behind it never went out with a login, so it may take one.
          if (had) {
            const kept = before && openGrant(current, before);
            if (kept?.signIn === undefined || kept.signIn.id !== signIn?.id) {
              return "ignored" as const;
            }
            const comparable = kept.accountId !== "unknown" && theirs.accountId !== "unknown";
            if (!comparable || kept.accountId !== theirs.accountId) return "ignored" as const;
          } else if (conflicts) {
            // None of the server's own is secret, and there never was a login: it may take one that fits.
            return "ignored" as const;
          }
        }

        const dead = refused !== undefined && ownGrant?.refreshToken === refused;
        if (dead && theirs.oauth?.refreshToken === refused) return "stale" as const;
        const related = mine?.signIn !== undefined && mine.signIn.id === theirs.signIn?.id;
        const holds = ownGrant !== undefined || inUse;
        if (local !== undefined && mine !== undefined && holds) {
          const account = accountOf(ownGrant, mine.signIn?.id, mine);
          const comparable = account.accountId !== "unknown" && theirs.accountId !== "unknown";
          if (!related && comparable && account.accountId !== theirs.accountId) {
            return yield* splitLocked(local, { account, payload: mine, grant: ownGrant }, theirs);
          }
          if (!related && !comparable) {
            // The secrets of a login that ended are still its account's. Its record keeps the old
            // tokens; a server that only ever had secrets has none, and may take a login.
            const ended = ownGrant === undefined ? mine.oauth !== undefined : dead;
            if (ended && inUse) return "ignored" as const;
            // Whose login each is can't be told, so nothing that still works here may be replaced.
            const { secrets: tracked } = yield* store.login(grant.serverKey);
            const works = ownGrant !== undefined || removesAnother(tracked, theirs);
            if ((works && !dead) || conflicts) return "ignored" as const;
          }
        }

        const held = Option.getOrUndefined(yield* store.load(grant.serverKey));
        const heldPayload = held && openGrant(current, held);
        // A refused login's version says nothing for it against one issued later.
        const revives = dead && isLater(theirs.oauth, ownGrant);
        if (held !== undefined && heldPayload !== undefined && !revives) {
          if (held.version > grant.version) return "stale" as const;
          if (held.version === grant.version) {
            // Two environments sealed this version at once; both must pick the same one.
            const [heldAt, theirsAt] = [heldPayload.signIn?.at ?? 0, theirs.signIn?.at ?? 0];
            const wins = theirsAt === heldAt ? digestOf(grant) > digestOf(held) : theirsAt > heldAt;
            if (!wins) return "stale" as const;
          }
        }
        const config = local?.config ?? (yield* configOf(theirs));
        if (config === undefined) return "ignored" as const;
        const { secrets: tracked } = yield* store.login(grant.serverKey);
        const installed = yield* installLocked({
          name: theirs.serverName,
          local,
          config,
          url: theirs.url,
          // One sign-in's newest version can still carry older tokens, when it was only sealed
          // again for a changed secret. The issuer has already spent those.
          oauth: related && !dead && isLater(ownGrant, theirs.oauth) ? undefined : theirs.oauth,
          replacing: ownGrant,
          // A project's sign-in that completes meanwhile isn't replaced either.
          unused: local === undefined,
          secrets: mergeSecrets(local === undefined ? {} : tracked, theirs),
          signIn: theirs.signIn,
        });
        if (installed === undefined) return "ignored" as const;
        // Not newer by number than what is held: sealed again above it, so the number only grows.
        // Also sealed again when something from here was kept, which the others then need.
        const saved = yield* store.save(grant);
        const merged = yield* sealLocked(
          installed.placed,
          saved === "stale" ? grant.version : 0,
          true,
        );
        if (merged !== undefined && merged.grant.version > grant.version) {
          yield* background("share", share(grant.serverKey));
        }
        return "stored" as const;
      }).pipe(Effect.uninterruptible),
    );
  });

  const heldHere = Effect.gen(function* () {
    const held: Array<(typeof PeerLoginSyncKeyAnswer.Type)["held"][number]> = [];
    for (const local of yield* locals) {
      if (!local.shared) continue;
      yield* seal(local);
      const { serverKey } = local;
      const login = yield* store.login(serverKey);
      if (login.signedOut) {
        held.push({ serverKey, version: login.floor, digest: null });
        continue;
      }
      const grant = yield* store.load(serverKey);
      if (Option.isSome(grant)) {
        held.push({ serverKey, version: grant.value.version, digest: digestOf(grant.value) });
      }
    }
    return held;
  });

  const answerKey = Effect.fn("McpLoginSync.answerKey")(function* (
    environmentId: EnvironmentId,
    claim: PeerLoginSyncKeyClaim | undefined,
  ) {
    const held = yield* heldHere;
    const key = yield* trustedKey;
    const { claim: own } = yield* store.syncKey;
    const kept = key === undefined ? undefined : own;
    let wrappedKey: string | null = null;
    if (key !== undefined && kept !== undefined && kept.keyId !== claim?.keyId) {
      if (claim === undefined || keepsKey(kept, claim)) {
        const publicKey = yield* pinned(environmentId).pipe(
          Effect.catchTags({ McpLoginSyncPeerError: () => Effect.succeedNone }),
        );
        if (Option.isSome(publicKey)) {
          wrappedKey = Base64.encode(Crypto.wrapKey(publicKey.value, key));
        }
      }
    }
    // The caller's key is the one to keep. It comes only in answer to a request made from here.
    if (
      claim !== undefined &&
      (kept === undefined || (kept.keyId !== claim.keyId && keepsKey(claim, kept)))
    ) {
      yield* background("sync-peer", syncPeer(environmentId));
    }
    return { claim: kept ?? null, wrappedKey, held };
  });

  /** What the peer holds, and whether both now have one key. */
  const exchange = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const key = yield* trustedKey;
    const { claim } = yield* store.syncKey;
    const answer = Option.getOrUndefined(
      yield* peers.exchangeKey(environmentId, key === undefined ? undefined : claim),
    );
    if (answer === undefined) return { held: [], sameKey: false };
    if (answer.claim !== null && answer.wrappedKey !== null) {
      if (yield* adoptKey(environmentId, answer.claim, answer.wrappedKey)) {
        // Everything sealed with the old key has to be sealed again and offered around.
        yield* background("sync", sync);
      }
    }
    const now = yield* store.syncKey;
    return {
      held: answer.held,
      sameKey: now.key !== undefined && now.claim?.keyId === answer.claim?.keyId,
    };
  });

  /** Takes what is newer there and offers what is newer here; one server's, or all. */
  const syncPeer = Effect.fn("McpLoginSync.syncPeer")(function* (
    environmentId: EnvironmentId,
    only?: string,
  ): Effect.fn.Return<
    void,
    McpLoginSyncStore.McpLoginSyncStoreError | McpLoginSyncPeer.McpLoginSyncPeerError
  > {
    const { held, sameKey } = yield* exchange(environmentId);
    // With another key there, the peer adopts this one and then asks here itself.
    if (!sameKey) return;
    const wanted = (serverKey: string) => only === undefined || only === serverKey;
    const known = yield* locals;
    for (const theirs of held) {
      if (theirs.digest === null || !wanted(theirs.serverKey)) continue;
      if (known.find((local) => local.serverKey === theirs.serverKey)?.shared === false) continue;
      const { held: own, payload } = yield* openHeld(theirs.serverKey);
      if (own !== undefined && payload !== undefined) {
        if (own.version > theirs.version || digestOf(own) === theirs.digest) continue;
      }
      const grant = yield* peers.pull(environmentId, theirs.serverKey);
      if (Option.isSome(grant)) yield* receive(grant.value);
    }
    for (const local of yield* locals) {
      if (!wanted(local.serverKey)) continue;
      const own = yield* seal(local);
      if (own === undefined) continue;
      const theirs = held.find((entry) => entry.serverKey === local.serverKey);
      const refused =
        theirs !== undefined &&
        (theirs.digest === null
          ? own.signInVersion <= theirs.version
          : own.grant.version < theirs.version || digestOf(own.grant) === theirs.digest);
      if (!refused) {
        yield* peers.push(environmentId, own.grant, sharedNow(local.serverKey));
      }
    }
  });

  const peerIds = links.names.pipe(
    Effect.map((names) => names.map((link) => link.environmentId)),
    Effect.orElseSucceed((): ReadonlyArray<EnvironmentId> => []),
  );

  /** Runs `use` for every linked environment at once; one that fails holds up no other. */
  const eachPeer = <A, E>(
    operation: string,
    use: (environmentId: EnvironmentId) => Effect.Effect<A, E>,
  ) =>
    peerIds.pipe(
      Effect.flatMap(
        Effect.forEach(
          (environmentId) =>
            use(environmentId).pipe(
              Effect.asSome,
              // A machine that is off is the normal case, not a warning.
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.succeedNone
                  : Effect.logDebug("mcp-login-sync.peer-skipped", {
                      operation,
                      environmentId,
                    }).pipe(Effect.as(Option.none<A>())),
              ),
            ),
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map((results) => results.flatMap(Option.toArray)),
    );

  const downloadGrant = Effect.fnUntraced(function* (serverKey: string) {
    const found = yield* backup.downloadGrant(serverKey);
    if (found === undefined) return undefined;
    const { environmentId, updatedAt: _updatedAt, ...grant } = found;
    return { ...grant, updatedByEnvironmentId: environmentId };
  });

  /** As with a peer: what is newer in the backup is taken first, so an upload can't bury it. */
  const syncBackup = Effect.fnUntraced(function* (local: LocalServer) {
    const { serverKey } = local;
    const remote = yield* downloadGrant(serverKey);
    if (remote !== undefined) {
      const { held, payload } = yield* openHeld(serverKey);
      const known =
        payload !== undefined &&
        held !== undefined &&
        (held.version > remote.version || digestOf(held) === digestOf(remote));
      if (!known) yield* receive(remote);
    }
    const own = yield* seal(local);
    if (own === undefined || own.grant.version <= (remote?.version ?? 0)) return;
    if (remote?.revoked === true && own.signInVersion <= remote.version) return;
    if (yield* sharedNow(serverKey)) yield* backup.uploadGrant(own.grant);
  });

  const share = Effect.fnUntraced(function* (serverKey: string) {
    const local = yield* localOf(serverKey);
    if (off() || local === undefined || !local.shared) return;
    yield* Effect.all(
      [
        eachPeer("share", (environmentId) => syncPeer(environmentId, serverKey)),
        syncBackup(local).pipe(
          Effect.andThen(backUpKey),
          Effect.catchCause((cause) => logFailure("back-up", cause)),
        ),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });

  /** The newest version anyone reachable has, so a sign-in made now goes above it. */
  const newestElsewhere = Effect.fnUntraced(function* (serverKey: string) {
    const [answers, remote] = yield* Effect.all(
      [
        eachPeer("exchange-key", exchange),
        downloadGrant(serverKey).pipe(Effect.orElseSucceed(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );
    const { key } = yield* store.syncKey;
    // The relay could name any number, so its version counts only when the grant opens.
    const backedUp = remote && key && openGrant(key, remote);
    return Math.max(
      backedUp?.version ?? 0,
      ...answers.flatMap(({ held }) =>
        held.filter((entry) => entry.serverKey === serverKey).map((entry) => entry.version),
      ),
    );
  });

  const publishLocal = Effect.fnUntraced(function* (serverKey: string, signedIn: boolean) {
    const local = yield* localOf(serverKey);
    if (off() || local === undefined || !local.shared) return;
    const above = signedIn ? yield* newestElsewhere(serverKey) : 0;
    yield* identify(local);
    if ((yield* seal(local, above)) !== undefined) yield* share(serverKey);
  });

  const publish = Effect.fn("McpLoginSync.publish")(
    function* (server: ResolvedMcpServer) {
      const serverKey = keyOf(server);
      if (serverKey !== undefined) yield* publishLocal(serverKey, false);
    },
    Effect.catchCause((cause) => logFailure("publish", cause)),
  );

  const pull = Effect.fn("McpLoginSync.pull")(
    function* (server: ResolvedMcpServer, refused?: string) {
      // Before anything else: a recovery that finds nothing ends the login. The server may be a
      // project's, which settings here don't have.
      yield* tryRecord(server);
      const serverKey = keyOf(server);
      if (serverKey === undefined || off()) return;
      if ((yield* localOf(serverKey))?.shared === false) return;
      yield* trustedKey;
      const [fromPeers, backedUp] = yield* Effect.all(
        [
          eachPeer("pull", (environmentId) => peers.pull(environmentId, serverKey)),
          downloadGrant(serverKey).pipe(Effect.orElseSucceed(() => undefined)),
        ],
        { concurrency: "unbounded" },
      );
      const found = [
        ...fromPeers.flatMap(Option.toArray),
        ...(backedUp === undefined ? [] : [backedUp]),
      ].toSorted((left, right) => right.version - left.version);
      for (const grant of found) {
        if ((yield* receive(grant, refused)) === "stored") return;
      }
    },
    Effect.catchCause((cause) => logFailure("pull", cause)),
  );

  const sync: Effect.Effect<void> = Effect.gen(function* () {
    yield* recordAll(yield* locals);
    if (off()) return;
    yield* trustedKey;
    yield* Effect.forEach(
      yield* locals,
      (local) => (local.shared ? identify(local) : Effect.void),
      { concurrency: 4, discard: true },
    );
    yield* eachPeer("sync", (environmentId) => syncPeer(environmentId));
    yield* Effect.forEach(
      yield* locals,
      (local) =>
        local.shared
          ? syncBackup(local).pipe(Effect.catchCause((cause) => logFailure("back-up", cause)))
          : Effect.void,
      { concurrency: 4, discard: true },
    );
    yield* backUpKey;
    yield* syncHelpers;
  }).pipe(
    Effect.catchCause((cause) => logFailure("sync", cause)),
    Effect.withSpan("McpLoginSync.sync"),
  );

  const helperKey = (relative: string) => `helper-${Crypto.sha256Hex(relative)}`;

  const HelperPayload = Schema.Struct({
    path: Schema.String,
    version: Schema.Number,
    body: Schema.optional(Schema.String),
    revoked: Schema.Boolean,
  });
  const decodeHelper = Schema.decodeUnknownOption(Schema.fromJsonString(HelperPayload));
  const encodeHelper = Schema.encodeEffect(Schema.fromJsonString(HelperPayload));

  const receiveHelper = Effect.fn("McpLoginSync.receiveHelper")(function* (
    grant: SealedGrant,
    key: Uint8Array,
  ) {
    const home = helperHomes.get(yield* environment.getEnvironmentId) ?? helperHome();
    if (home === undefined) return "ignored" as const;
    const opened = Crypto.open(key, grant.sealed, bytes(grant.serverKey));
    if (opened === undefined) return "ignored" as const;
    const payload = Option.getOrUndefined(decodeHelper(new TextDecoder().decode(opened)));
    if (
      payload === undefined ||
      payload.version !== grant.version ||
      payload.revoked !== grant.revoked ||
      helperKey(payload.path) !== grant.serverKey
    ) {
      return "ignored" as const;
    }
    const login = yield* store.login(grant.serverKey);
    if (grant.version <= login.floor) return "stale" as const;
    if (excludedHelperFiles(home).has(payload.path)) return "ignored" as const;
    // Signed out here: a copy still held elsewhere does not put the file back.
    if (login.signedOut && !grant.revoked) return "ignored" as const;
    if (grant.revoked) removeHelperFile(payload.path, home);
    else if (payload.body !== undefined) {
      writeHelperFile(payload.path, Uint8Array.from(Buffer.from(payload.body, "base64")), home);
    } else return "ignored" as const;
    yield* store.saveLogin(grant.serverKey, {
      ...login,
      floor: grant.version,
      signedOut: grant.revoked,
    });
    yield* store.save(grant);
    return "stored" as const;
  });

  const HELPER_INDEX = "helper-index";
  const HelperIndex = Schema.fromJsonString(Schema.Struct({ paths: Schema.Array(Schema.String) }));
  const decodeHelperIndex = Schema.decodeUnknownOption(HelperIndex);
  const encodeHelperIndex = Schema.encodeEffect(HelperIndex);

  const pullHelper = Effect.fnUntraced(function* (serverKey: string, key: Uint8Array) {
    const login = yield* store.login(serverKey);
    const remote = yield* downloadGrant(serverKey).pipe(Effect.orElseSucceed(() => undefined));
    const peersHeld = yield* eachPeer("helper-pull", (environmentId) =>
      peers.pull(environmentId, serverKey),
    );
    const self = yield* environment.getEnvironmentId;
    const found = [
      ...peersHeld.flatMap(Option.toArray),
      ...(remote === undefined ? [] : [{ ...remote, updatedByEnvironmentId: self }]),
    ].toSorted((left, right) => right.version - left.version);
    for (const grant of found) {
      if (grant.version > login.floor) yield* receiveHelper(grant, key);
    }
  });

  const syncHelpers = Effect.gen(function* () {
    const home = helperHomes.get(yield* environment.getEnvironmentId) ?? helperHome();
    const { key } = yield* store.syncKey;
    if (home === undefined || key === undefined || off()) return;
    const index = yield* downloadGrant(HELPER_INDEX).pipe(Effect.orElseSucceed(() => undefined));
    if (index !== undefined) {
      const opened = Crypto.open(key, index.sealed, bytes(HELPER_INDEX));
      const paths =
        opened === undefined
          ? []
          : (Option.getOrUndefined(decodeHelperIndex(new TextDecoder().decode(opened)))?.paths ??
            []);
      for (const relative of paths) yield* pullHelper(helperKey(relative), key);
    }
    const excluded = excludedHelperFiles(home);
    for (const relative of listHelperFiles(home)) {
      if (excluded.has(relative)) continue;
      const serverKey = helperKey(relative);
      const body = readHelperFile(relative, home);
      if (body === undefined) continue;
      const login = yield* store.login(serverKey);
      // A local edit after signing out is a new file, and may be shared again.
      if (login.signedOut) {
        yield* store.saveLogin(serverKey, { ...login, signedOut: false });
      }
      const current = yield* store.login(serverKey);
      const remote = yield* downloadGrant(serverKey).pipe(Effect.orElseSucceed(() => undefined));
      if (remote !== undefined && remote.version > current.floor) {
        yield* receiveHelper(remote, key);
        continue;
      }
      const held = Option.getOrUndefined(yield* store.load(serverKey));
      const previous =
        held === undefined ? undefined : Crypto.open(key, held.sealed, bytes(serverKey));
      if (previous !== undefined) {
        const last = Option.getOrUndefined(decodeHelper(new TextDecoder().decode(previous)));
        if (last?.body === Buffer.from(body).toString("base64")) continue;
      }
      const version = login.floor + 1;
      const encoded = yield* encodeHelper({
        path: relative,
        version,
        body: Buffer.from(body).toString("base64"),
        revoked: false,
      }).pipe(Effect.orDie);
      const sealed: SealedGrant = {
        serverKey,
        version,
        revoked: false,
        sealed: Crypto.seal(key, bytes(encoded), bytes(serverKey)),
        updatedByEnvironmentId: yield* environment.getEnvironmentId,
      };
      yield* store.saveLogin(serverKey, { ...current, floor: version, signedOut: false });
      yield* store.save(sealed);
      yield* eachPeer("helper", (environmentId) => peers.push(environmentId, sealed));
      yield* backup
        .uploadGrant(sealed)
        .pipe(Effect.catchCause((cause) => logFailure("helper", cause)));
    }
    const paths = listHelperFiles(home).filter((relative) => !excluded.has(relative));
    const indexLogin = yield* store.login(HELPER_INDEX);
    const indexVersion = indexLogin.floor + 1;
    const indexBody = yield* encodeHelperIndex({ paths }).pipe(Effect.orDie);
    const indexSealed: SealedGrant = {
      serverKey: HELPER_INDEX,
      version: indexVersion,
      revoked: false,
      sealed: Crypto.seal(key, bytes(indexBody), bytes(HELPER_INDEX)),
      updatedByEnvironmentId: yield* environment.getEnvironmentId,
    };
    yield* store.saveLogin(HELPER_INDEX, { ...indexLogin, floor: indexVersion });
    yield* store.save(indexSealed);
    yield* backup
      .uploadGrant(indexSealed)
      .pipe(Effect.catchCause((cause) => logFailure("helper-index", cause)));
  }).pipe(Effect.catchCause((cause) => logFailure("helper-sync", cause)));

  const offer = Effect.fn("McpLoginSync.offer")(function* (serverKey: string) {
    if (serverKey.startsWith("helper-")) {
      if (off()) return Option.none<SealedGrant>();
      const home = helperHomes.get(yield* environment.getEnvironmentId) ?? helperHome();
      const login = yield* store.login(serverKey);
      if (login.signedOut) return Option.none<SealedGrant>();
      const held = Option.getOrUndefined(yield* store.load(serverKey));
      const { key } = yield* store.syncKey;
      if (held === undefined || home === undefined || key === undefined) {
        return Option.none<SealedGrant>();
      }
      const opened = Crypto.open(key, held.sealed, bytes(serverKey));
      const payload =
        opened === undefined
          ? undefined
          : Option.getOrUndefined(decodeHelper(new TextDecoder().decode(opened)));
      if (payload !== undefined && excludedHelperFiles(home).has(payload.path)) {
        return Option.none<SealedGrant>();
      }
      return Option.some(held);
    }
    const local = yield* localOf(serverKey);
    if (off() || local === undefined || !local.shared) return Option.none<SealedGrant>();
    // A refresh that was just saved may not be sealed yet, and a peer that lost the race asks now.
    yield* seal(local);
    const { signedOut } = yield* store.login(serverKey);
    const grant = yield* store.load(serverKey);
    return !signedOut && (yield* sharedNow(serverKey)) ? grant : Option.none<SealedGrant>();
  });

  yield* oauth.onGrantChanged((server, change) => {
    const serverKey = keyOf(server);
    if (serverKey === undefined || server.transport.type !== "http") return Effect.void;
    const { url } = server.transport;
    const signedIn = change === "signed-in";
    // Recorded even while not shared, so a later change of mind shares the right sign-in. It queues
    // for the lock before the sign-in returns, so a sign-out that follows comes after it.
    const record = lock.withLock(
      url,
      Effect.gen(function* () {
        if ((yield* oauth.exportGrant(server)) === undefined) return;
        yield* store.saveLogin(serverKey, {
          ...(yield* store.login(serverKey)),
          signedOut: false,
          signIn: yield* newSignIn,
        });
      }),
    );
    return background(
      "publish",
      (signedIn ? record : Effect.void).pipe(Effect.andThen(publishLocal(serverKey, signedIn))),
    );
  });

  // Fails the sign-out when it can't be recorded: a peer would otherwise bring the login back.
  yield* oauth.onSignOut((server) => {
    const serverKey = keyOf(server);
    if (serverKey === undefined || server.transport.type !== "http") return Effect.void;
    return lock
      .withLock(
        server.transport.url,
        Effect.gen(function* () {
          const login = yield* store.login(serverKey);
          const { held, payload } = yield* openHeld(serverKey);
          yield* store.saveLogin(serverKey, {
            ...login,
            signedOut: true,
            floor: Math.max(login.floor, held?.version ?? 0),
          });
          // It holds the same tokens the sign-out is about to forget.
          if (held !== undefined && payload) yield* keepSignedOutLocked(held, payload);
          else yield* store.remove(serverKey);
        }),
      )
      .pipe(
        Effect.tapError((error) => logFailure("sign-out", Cause.fail(error))),
        Effect.mapError(
          () =>
            new McpClientOAuth.McpClientOAuthError({
              server: server.name,
              detail: `Couldn't sign out of ${server.name}.`,
            }),
        ),
      );
  });

  yield* oauth.setRecoverGrant(pull);
  // Fails when it can't be recorded, so the login is kept until it can.
  yield* oauth.onGrantLapse((server) =>
    recordStored(server).pipe(
      Effect.tapError((error) => logFailure("record-login", Cause.fail(error))),
      Effect.mapError(
        () =>
          new McpClientOAuth.McpClientOAuthError({
            server: server.name,
            detail: `Couldn't record the end of the sign-in to ${server.name}.`,
          }),
      ),
    ),
  );

  // Before anything can use a login, and so end it. The login shell is slow to ask, so it is only
  // asked at startup when an address needs it.
  const { locals: atStart } = yield* serversBy(expandMcpServers(Option.none()));
  yield* recordAll(atStart.some(({ url }) => url.includes("${")) ? yield* locals : atStart);

  const signOutEverywhere = Effect.fn("McpLoginSync.signOutEverywhere")(function* (
    server: ResolvedMcpServer,
  ) {
    yield* oauth.signOut(server);
    const serverKey = keyOf(server);
    if (serverKey === undefined || server.transport.type !== "http" || off()) return;
    const local = yield* localOf(serverKey);
    if (local === undefined || !local.shared) return;
    const { key } = yield* store.syncKey;
    if (key === undefined) return;
    const login = yield* store.login(serverKey);
    const version = Math.max(login.floor, yield* newestElsewhere(serverKey)) + 1;
    const payload: McpLoginGrantPayload = {
      version,
      serverName: local.name,
      url: local.url,
      accountId: "unknown",
      secrets: {},
      revoked: true,
    };
    const sealed: SealedGrant = {
      serverKey,
      version,
      revoked: true,
      sealed: yield* sealPayload(key, serverKey, payload),
      updatedByEnvironmentId: yield* environment.getEnvironmentId,
    };
    yield* store.saveLogin(serverKey, { ...login, signedOut: true, floor: version });
    yield* store.save(sealed);
    yield* eachPeer("revoke", (environmentId) =>
      peers.push(environmentId, sealed, sharedNow(serverKey)),
    );
    yield* backup
      .uploadGrant(sealed)
      .pipe(Effect.catchCause((cause) => logFailure("revoke", cause)));
  });

  const signOutHelper = Effect.fn("McpLoginSync.signOutHelper")(function* (
    relative: string,
    scope: "this-environment" | "every-environment",
  ) {
    const home = helperHomes.get(yield* environment.getEnvironmentId) ?? helperHome();
    if (home === undefined) return;
    const serverKey = helperKey(relative);
    const login = yield* store.login(serverKey);
    removeHelperFile(relative, home);
    const floor = login.floor;
    yield* store.saveLogin(serverKey, { ...login, signedOut: true, floor });
    if (scope !== "every-environment" || off()) return;
    const { key } = yield* store.syncKey;
    if (key === undefined) return;
    const version = floor + 1;
    const encoded = yield* encodeHelper({
      path: relative,
      version,
      revoked: true,
    }).pipe(Effect.orDie);
    const sealed: SealedGrant = {
      serverKey,
      version,
      revoked: true,
      sealed: Crypto.seal(key, bytes(encoded), bytes(serverKey)),
      updatedByEnvironmentId: yield* environment.getEnvironmentId,
    };
    yield* store.saveLogin(serverKey, { ...login, signedOut: true, floor: version });
    yield* store.save(sealed);
    yield* eachPeer("helper-revoke", (environmentId) => peers.push(environmentId, sealed));
    yield* backup
      .uploadGrant(sealed)
      .pipe(Effect.catchCause((cause) => logFailure("helper-revoke", cause)));
  });

  const status = Effect.fn("McpLoginSync.status")(function* (server: ResolvedMcpServer) {
    const serverKey = keyOf(server);
    const current = yield* readSettings;
    const config = current?.mcpServers[server.name];
    const shareLogin = config?.shareLogin !== false;
    if (serverKey === undefined) {
      return { shareLogin, lastUpdatedBy: undefined, splitFrom: undefined };
    }
    const held = Option.getOrUndefined(yield* store.load(serverKey));
    const self = yield* environment.getEnvironmentId;
    let lastUpdatedBy: string | undefined;
    if (held !== undefined) {
      if (held.updatedByEnvironmentId === self) {
        lastUpdatedBy = (yield* environment.getDescriptor).label;
      } else {
        const link = yield* links
          .get(held.updatedByEnvironmentId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        lastUpdatedBy = Option.isSome(link) ? link.value.label : held.updatedByEnvironmentId;
      }
    }
    const siblings = (yield* locals).filter(
      (other) =>
        other.url === (server.transport.type === "http" ? server.transport.url : "") &&
        other.name !== server.name,
    );
    const splitFrom = siblings.find((other) => server.name.startsWith(`${other.name}-`))?.name;
    return { shareLogin, lastUpdatedBy, splitFrom };
  });

  return McpLoginSync.of({
    publish,
    pull,
    sync,
    drain: FiberSet.awaitEmpty(fibers),
    receive,
    offer,
    answerKey,
    signOutEverywhere,
    signOutHelper,
    status,
  });
});

export const layer = Layer.effect(McpLoginSync, make);
