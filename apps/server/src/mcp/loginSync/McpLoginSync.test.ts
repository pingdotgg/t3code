import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpClientOAuth from "../McpClientOAuth.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpLoginSyncHttp from "./http.ts";
import * as McpAccountBackup from "./McpAccountBackup.ts";
import { accountIdentity } from "./McpLoginGrantRecord.ts";
import { moveSecrets, type TrackedSecrets } from "./McpLoginSecrets.ts";
import * as McpLoginSync from "./McpLoginSync.ts";
import * as Crypto from "./McpLoginSyncCrypto.ts";
import * as McpLoginSyncPeer from "./McpLoginSyncPeer.ts";
import * as McpLoginSyncStore from "./McpLoginSyncStore.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const desk = descriptorOf("environment-desk", "Desk");
const NoTools = Toolkit.make();

class LoginSyncApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.peerLoginSync,
) {}

const SERVER_URL = "https://mcp.cloudflare.test/mcp";
const PROJECT = ProjectId.make("project-site");
const ISSUER = "https://issuer.cloudflare.test";
const bytes = (text: string) => new TextEncoder().encode(text);

const cloudflare = (extra: { readonly shareLogin?: boolean } = {}) => ({
  cloudflare: {
    enabled: true,
    transport: { type: "http" as const, url: SERVER_URL, headers: [] },
    ...extra,
  },
});

/** The same server with one secret header, or none. */
const cloudflareKeyed = (value?: string, extra: { readonly shareLogin?: boolean } = {}) => ({
  enabled: true,
  transport: {
    type: "http" as const,
    url: SERVER_URL,
    headers: value === undefined ? [] : [{ name: "X-Key", value, sensitive: true }],
  },
  ...extra,
});

/** The same server with one header that isn't marked secret. */
const cloudflarePlain = (value: string, extra: { readonly shareLogin?: boolean } = {}) => ({
  enabled: true,
  transport: {
    type: "http" as const,
    url: SERVER_URL,
    headers: [{ name: "X-Key", value, sensitive: false }],
  },
  ...extra,
});

/**
 * One OAuth server for every environment, whose refresh tokens work once. A sign-in's code names
 * its account; `opaque` accounts get tokens that don't say whose they are.
 */
const makeIssuer = Effect.gen(function* () {
  const arrived = yield* Queue.unbounded<string>();
  const issuer = {
    signIns: 0,
    /** Unset, a grant comes without a refresh token. */
    refreshable: true,
    /** Refresh tokens that still work, by the account they belong to. */
    live: new Map<string, string>(),
    /** Set, a refresh says it arrived and is answered only once this is done. */
    hold: undefined as Deferred.Deferred<void> | undefined,
    /** Answers the identity endpoint, which is only advertised when this is set. */
    userinfo: undefined as ((account: string) => { status: number; body: unknown }) | undefined,
    arrived,
  };
  /** The account behind each access token. */
  const holders = new Map<string, string>();
  let issued = 0;
  const grant = (account: string) => {
    issued += 1;
    const claims = { sub: `account-${account}`, email: `${account}@example.test`, n: issued };
    const refresh = `refresh-${issued}`;
    issuer.live.set(refresh, account);
    const access = account.startsWith("opaque")
      ? `opaque-token-${issued}`
      : `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    holders.set(access, account);
    return {
      access_token: access,
      ...(issuer.refreshable ? { refresh_token: refresh } : {}),
      expires_in: 3600,
    };
  };
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const json = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(200, { authorization_servers: [ISSUER] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          ...(issuer.userinfo === undefined ? {} : { userinfo_endpoint: `${ISSUER}/userinfo` }),
        });
      }
      if (url.pathname === "/userinfo" && issuer.userinfo !== undefined) {
        const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
        const { status, body } = issuer.userinfo(holders.get(token) ?? "nobody");
        return json(status, body);
      }
      if (url.pathname === "/register") return json(201, { client_id: "registered" });
      if (url.pathname !== "/token" || request.body._tag !== "Uint8Array") return json(404, {});
      const form = new URLSearchParams(new TextDecoder().decode(request.body.body));
      if (form.get("grant_type") === "authorization_code") {
        issuer.signIns += 1;
        return json(200, grant(form.get("code")!));
      }
      if (issuer.hold !== undefined) {
        const hold = issuer.hold;
        yield* Queue.offer(arrived, "refresh");
        yield* Deferred.await(hold);
      }
      const spent = form.get("refresh_token")!;
      const account = issuer.live.get(spent);
      if (account === undefined) return json(400, { error: "invalid_grant" });
      issuer.live.delete(spent);
      return json(200, grant(account));
    }),
  );
  return { issuer, client };
});

/** The account's relay, as environments see it: newest wins, and it can open nothing. */
const makeRelay = () => {
  const wrapKeys = new Map<string, Uint8Array>();
  const wraps = new Map<string, Uint8Array>();
  const grants = new Map<
    string,
    McpAccountBackup.McpBackupGrant & { environmentId: EnvironmentId }
  >();
  /** Set, no download is answered. */
  const outage = { on: false };
  const layer = (environmentId: EnvironmentId) =>
    Layer.succeed(McpAccountBackup.McpAccountBackup, {
      publishWrapKey: (key) => Effect.sync(() => void wrapKeys.set(environmentId, key)),
      uploadWrappedKeys: (uploads) =>
        Effect.sync(() =>
          uploads.flatMap((wrap) => {
            if (!wrapKeys.has(wrap.environmentId)) return [];
            wraps.set(wrap.environmentId, wrap.wrappedKey);
            return [wrap.environmentId];
          }),
        ),
      downloadWrappedKey: Effect.sync(() => wraps.get(environmentId)),
      uploadGrant: (grant) =>
        Effect.sync(() => {
          if ((grants.get(grant.serverKey)?.version ?? 0) >= grant.version) return "stale";
          grants.set(grant.serverKey, { ...grant, environmentId });
          return "stored";
        }),
      downloadGrant: (serverKey) =>
        Effect.suspend(() => {
          if (outage.on) {
            return Effect.fail(
              new McpAccountBackup.McpAccountBackupError({
                operation: "download-grant",
                cause: "down",
              }),
            );
          }
          const grant = grants.get(serverKey);
          return Effect.succeed(grant && { ...grant, updatedAt: "2026-01-01T00:00:00.000Z" });
        }),
    });
  return { layer, wrapKeys, wraps, grants, outage };
};

const world = Effect.map(makeIssuer, (made) => ({ ...made, relay: makeRelay() }));
type World = Effect.Success<typeof world>;

/** One environment as it runs: its settings, sign-ins, links and the routes it serves its peers. */
const makeEnvironment = Effect.fnUntraced(function* (
  { client, relay }: World,
  descriptor: ExecutionEnvironmentDescriptor,
  settings: ReturnType<typeof ServerSettings.layerTest> = ServerSettings.layerTest({
    mcpServers: cloudflare(),
  }),
  /** The account of a login already stored when login sync first starts here. */
  stored?: string,
) {
  // What happens, once, just before this environment's next step of that kind, or after `save`.
  const races: {
    login: Effect.Effect<void>;
    save: Effect.Effect<void>;
    /** Before a peer that asks for the wrap key here gets its answer. */
    asked: Effect.Effect<void>;
    saveLogin: Effect.Effect<void, McpLoginSyncStore.McpLoginSyncStoreError>;
    importGrant: Effect.Effect<void, McpClientOAuth.McpClientOAuthError>;
  } = {
    login: Effect.void,
    save: Effect.void,
    asked: Effect.void,
    saveLogin: Effect.void,
    importGrant: Effect.void,
  };
  const beforeLogin = Effect.suspend(() => {
    const race = races.login;
    races.login = Effect.void;
    return race;
  });
  const afterSave = Effect.suspend(() => {
    const race = races.save;
    races.save = Effect.void;
    return race;
  });
  const beforeSaveLogin = Effect.suspend(() => {
    const race = races.saveLogin;
    races.saveLogin = Effect.void;
    return race;
  });
  const beforeImport = Effect.suspend(() => {
    const race = races.importGrant;
    races.importGrant = Effect.void;
    return race;
  });
  const layerStore = Layer.effect(
    McpLoginSyncStore.McpLoginSyncStore,
    Effect.map(McpLoginSyncStore.McpLoginSyncStore, (store) => ({
      ...store,
      login: (serverKey) => Effect.andThen(beforeLogin, store.login(serverKey)),
      save: (grant) => Effect.tap(store.save(grant), () => afterSave),
      saveLogin: (...args) => Effect.andThen(beforeSaveLogin, store.saveLogin(...args)),
    })),
  ).pipe(Layer.provide(McpLoginSyncStore.layer));
  const layerOAuth = Layer.effect(
    McpClientOAuth.McpClientOAuth,
    Effect.map(
      // Nothing listens yet, so nothing records it: as an earlier build left it.
      Effect.tap(McpClientOAuth.McpClientOAuth, (oauth) =>
        stored === undefined ? Effect.void : signIn({ oauth }, stored),
      ),
      (oauth) => ({
        ...oauth,
        importGrant: (...args) => Effect.andThen(beforeImport, oauth.importGrant(...args)),
      }),
    ),
  ).pipe(
    Layer.provide(McpClientOAuth.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  const local = yield* Layer.build(
    Layer.fresh(
      McpLoginSync.layer.pipe(
        Layer.provideMerge(McpLoginSyncPeer.layer),
        Layer.provideMerge(layerStore),
        Layer.provideMerge(layerOAuth),
        Layer.provideMerge(relay.layer(descriptor.environmentId)),
        Layer.provideMerge(layerLinkingEnvironment(descriptor, undefined, undefined, settings)),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  );
  // Set, grants pushed here are lost on the way, as when this environment slept through them.
  const missesPushes = yield* Ref.make(false);
  const layerMissPushes = HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url.endsWith("/login-sync/wrap-key")) {
          const race = races.asked;
          races.asked = Effect.void;
          yield* race;
        }
        return request.method === "POST" &&
          request.url.endsWith("/login-sync/grant") &&
          (yield* Ref.get(missesPushes))
          ? HttpServerResponse.empty({ status: 503 })
          : yield* httpEffect;
      }),
    { global: true },
  );
  const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const served = yield* servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
    Layer.mergeAll(
      HttpApiBuilder.layer(LoginSyncApi).pipe(
        Layer.provide(McpLoginSyncHttp.layer),
        Layer.provide(Layer.succeedContext(local)),
      ),
      layerMissPushes,
    ),
  ).pipe(Effect.provideContext(server));
  return {
    id: descriptor.environmentId,
    served,
    races,
    missesPushes,
    links: Context.get(local, PeerLinks.PeerLinks),
    oauth: Context.get(local, McpClientOAuth.McpClientOAuth),
    peer: Context.get(local, McpLoginSyncPeer.McpLoginSyncPeer),
    secrets: Context.get(local, ServerSecretStore.ServerSecretStore),
    settings: Context.get(local, ServerSettings.ServerSettingsService),
    store: Context.get(local, McpLoginSyncStore.McpLoginSyncStore),
    sync: Context.get(local, McpLoginSync.McpLoginSync),
  };
});
type Environment = Effect.Success<ReturnType<typeof makeEnvironment>>;

const linkBoth = (a: Environment, b: Environment) =>
  linkTo(a.links, b.served, "full-access").pipe(
    Effect.andThen(linkTo(b.links, a.served, "full-access")),
  );
/** From here each environment reaches nothing but the relay. */
const unlinkBoth = (a: Environment, b: Environment) =>
  a.links.unlink(b.id).pipe(Effect.andThen(b.links.unlink(a.id)));

/** Waits out the work either environment started, which can start more at the other. */
const settle = (a: Environment, b: Environment) =>
  Effect.forEach([a, b, a, b, a, b], (environment) => environment.sync.drain, { discard: true });

const server = (name = "cloudflare"): ResolvedMcpServer => ({
  name,
  transport: { type: "http", url: SERVER_URL, headers: [] },
});
const SERVER_KEY = McpLoginSync.serverKeyOf("cloudflare", SERVER_URL);

const signIn = Effect.fnUntraced(function* (
  environment: { readonly oauth: McpClientOAuth.McpClientOAuth["Service"] },
  account: string,
  target = server(),
) {
  const { authorizationUrl } = yield* environment.oauth.start(target);
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", account);
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  yield* environment.oauth.complete(target, callback.toString());
});

const refreshTokenOf = (environment: Environment, name?: string) =>
  environment.oauth.exportGrant(server(name)).pipe(Effect.map((grant) => grant?.refreshToken));

/** Refreshes now, as after the upstream refused the token this environment holds. */
const refresh = Effect.fnUntraced(function* (environment: Environment) {
  const held = yield* environment.oauth.exportGrant(server());
  return yield* environment.oauth.accessToken(server(), held?.accessToken);
});

/** Ends the login without a sign-out: the issuer refuses its refresh token, or it has none. */
const lapse = Effect.fnUntraced(function* (w: World, environment: Environment) {
  const refreshToken = yield* refreshTokenOf(environment);
  if (refreshToken === undefined) yield* TestClock.adjust("2 hours");
  else {
    w.issuer.live.delete(refreshToken);
    expect(yield* refresh(environment)).toBeUndefined();
  }
  expect(yield* environment.oauth.status(server())).toBe("signedOut");
  yield* environment.sync.drain;
});

/** The secret header each server has here, by server name. */
const keysOf = Effect.fnUntraced(function* (environment: Environment) {
  const { mcpServers } = yield* environment.settings.getSettings;
  return Object.fromEntries(
    Object.entries(mcpServers).map(([name, { transport }]) => [
      name,
      transport.type === "http" ? transport.headers.map((header) => header.value) : [],
    ]),
  );
});

const accountsOf = Effect.fnUntraced(function* (environment: Environment) {
  const { mcpServers } = yield* environment.settings.getSettings;
  return yield* Effect.forEach(Object.keys(mcpServers).toSorted(), (name) =>
    environment.oauth
      .exportGrant(server(name))
      .pipe(Effect.map((grant) => [name, grant && accountIdentity(grant).accountId])),
  );
});

it.effect("a sign-in on one environment signs the other in, without a second approval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      // The box has never heard of the server: it learns the definition with the login.
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest());
      yield* linkBoth(a, b);
      expect(yield* b.oauth.holdsToken(server())).toBe(false);

      yield* signIn(a, "opaque");
      yield* settle(a, b);

      expect(yield* b.oauth.holdsToken(server())).toBe(true);
      expect(w.issuer.signIns).toBe(1);
      expect((yield* b.settings.getSettings).mcpServers).toEqual(cloudflare());
    }),
  ),
);

it.effect("with the other environment stopped, a copied login still refreshes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);
      const copied = yield* refreshTokenOf(b);

      yield* Ref.set(a.served.asleep, true);
      expect(yield* refresh(b)).toBeDefined();
      const refreshed = yield* refreshTokenOf(b);
      expect(refreshed).not.toBe(copied);
      expect(w.issuer.live.has(refreshed!)).toBe(true);
      expect(yield* b.oauth.holdsToken(server())).toBe(true);
    }),
  ),
);

it.effect("an environment with no peer left picks the newest login up from the backup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);

      yield* unlinkBoth(a, b);
      yield* refresh(a);
      yield* a.sync.drain;
      const newest = yield* refreshTokenOf(a);
      expect(yield* refreshTokenOf(b)).not.toBe(newest);

      yield* b.sync.pull(server());
      expect(yield* refreshTokenOf(b)).toBe(newest);
    }),
  ),
);

it.effect("when two refresh one grant, the refused one takes the winner's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);

      // The push doesn't arrive, so the loser has to ask for the winner's grant.
      yield* Ref.set(b.missesPushes, true);
      yield* refresh(a);
      yield* a.sync.drain;
      expect(yield* refreshTokenOf(b)).not.toBe(yield* refreshTokenOf(a));
      expect(yield* refresh(b)).toBe((yield* a.oauth.exportGrant(server()))?.accessToken);
      expect(yield* refreshTokenOf(b)).toBe(yield* refreshTokenOf(a));
      yield* Ref.set(b.missesPushes, false);
      yield* settle(a, b);

      // At once: both requests reach the issuer before it answers either.
      const release = yield* Deferred.make<void>();
      w.issuer.hold = release;
      const racing = yield* Effect.forEach([a, b], (environment) =>
        Effect.forkChild(refresh(environment)),
      );
      yield* Queue.take(w.issuer.arrived);
      yield* Queue.take(w.issuer.arrived);
      w.issuer.hold = undefined;
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(racing, Fiber.join);
      yield* settle(a, b);

      const winner = yield* refreshTokenOf(a);
      expect(w.issuer.live.has(winner!)).toBe(true);
      expect(yield* refreshTokenOf(b)).toBe(winner);
      expect(w.issuer.signIns).toBe(1);
    }),
  ),
);

it.effect("two accounts become two servers on both environments", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      // Signed in before they were linked, so each has also made a sync key of its own.
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* b.sync.drain;

      yield* linkBoth(a, b);
      yield* a.sync.sync;
      yield* settle(a, b);

      const both = [
        ["cloudflare", "account-personal"],
        ["cloudflare-work", "account-work"],
      ];
      expect(yield* accountsOf(a)).toEqual(both);
      expect(yield* accountsOf(b)).toEqual(both);
      for (const name of ["cloudflare", "cloudflare-work"]) {
        expect(yield* refreshTokenOf(a, name)).toBe(yield* refreshTokenOf(b, name));
      }
      expect((yield* a.store.syncKey).claim?.keyId).toBe((yield* b.store.syncKey).claim?.keyId);
      // The key passed only between environments that had pinned each other's wrap key.
      for (const [own, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const { publicKey } = yield* other.store.wrapKeyPair;
        expect(yield* own.store.pins).toEqual([{ environmentId: other.id, publicKey }]);
      }
    }),
  ),
);

it.effect("two accounts that become two servers keep their own header secrets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const withKey = (value: string) =>
        ServerSettings.layerTest({ mcpServers: { cloudflare: cloudflareKeyed(value) } });
      const a = yield* makeEnvironment(w, laptop, withKey("personal-key"));
      const b = yield* makeEnvironment(w, box, withKey("work-key"));
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* b.sync.drain;

      yield* linkBoth(a, b);
      yield* a.sync.sync;
      yield* settle(a, b);

      for (const environment of [a, b]) {
        expect(yield* keysOf(environment)).toEqual({
          cloudflare: ["personal-key"],
          "cloudflare-work": ["work-key"],
        });
      }
    }),
  ),
);

it.effect("a login that isn't shared stays where it is, in both directions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({ mcpServers: cloudflare({ shareLogin: false }) }),
      );
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);

      yield* signIn(a, "opaque-laptop");
      yield* a.sync.sync;
      yield* b.sync.sync;
      yield* settle(a, b);
      expect(yield* b.oauth.holdsToken(server())).toBe(false);
      expect(w.relay.grants.size).toBe(0);

      const own = yield* refreshTokenOf(a);
      yield* signIn(b, "opaque-box");
      yield* settle(a, b);
      yield* a.sync.pull(server());
      expect(yield* refreshTokenOf(a)).toBe(own);
    }),
  ),
);

it.effect(
  "a managed policy without the MCP gateway neither backs a login up nor restores one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop);
        const b = yield* makeEnvironment(
          w,
          box,
          ServerSettings.layerTest(
            { mcpServers: cloudflare() },
            { organization: "Acme", lockedSettings: [], limits: { mcpGateway: false } },
          ),
        );
        yield* signIn(a, "opaque");
        yield* a.sync.drain;
        const backedUp = w.relay.grants.get(SERVER_KEY);
        expect(backedUp).toBeDefined();
        // The box could open the backup, so only the policy keeps it from being restored.
        yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);

        yield* b.sync.pull(server());
        yield* b.sync.sync;
        expect(yield* b.oauth.holdsToken(server())).toBe(false);
        yield* signIn(b, "opaque");
        yield* b.sync.drain;
        yield* b.sync.publish(server());
        expect(w.relay.grants).toEqual(new Map([[SERVER_KEY, backedUp]]));
        expect(w.relay.wraps.has(b.id)).toBe(false);
      }),
    ),
);

it.effect("logins whose accounts can't be compared both stay, under the one name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, "opaque-laptop");
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "opaque-box");
      yield* b.sync.drain;
      const [ofA, ofB] = [yield* refreshTokenOf(a), yield* refreshTokenOf(b)];

      yield* linkBoth(a, b);
      yield* a.sync.sync;
      yield* b.sync.sync;
      yield* settle(a, b);

      expect(yield* refreshTokenOf(a)).toBe(ofA);
      expect(yield* refreshTokenOf(b)).toBe(ofB);
      for (const environment of [a, b]) {
        expect((yield* environment.settings.getSettings).mcpServers).toEqual(cloudflare());
      }
    }),
  ),
);

it.effect("a grant that doesn't open, or isn't what it says, never replaces the local one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      // The box has a second server at that address, which a mislabelled grant could land in.
      const b = yield* makeEnvironment(
        w,
        box,
        ServerSettings.layerTest({
          mcpServers: { ...cloudflare(), other: cloudflare().cloudflare },
        }),
      );
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);
      const local = yield* refreshTokenOf(b);
      const sent = Option.getOrThrow(yield* b.store.load(SERVER_KEY));
      const { key } = yield* a.store.syncKey;
      const opened = JSON.parse(
        new TextDecoder().decode(Crypto.open(key!, sent.sealed, bytes(SERVER_KEY))),
      );
      const newer = {
        ...opened,
        version: 90,
        oauth: { ...opened.oauth, refreshToken: "forged" },
      };
      const sealed = (payload: unknown, sealingKey = key!, aad = SERVER_KEY) =>
        Crypto.seal(sealingKey, bytes(JSON.stringify(payload)), bytes(aad));
      const forged = [
        { version: 90, sealed: sealed(newer, new Uint8Array(32).fill(9)), revoked: false },
        { version: 90, sealed: sealed(newer, key!, "another-server"), revoked: false },
        // Sealed with the right key, under metadata that says something else.
        { version: 91, sealed: sealed(newer), revoked: false },
        { version: 90, sealed: sealed(newer), revoked: true },
        { version: 90, sealed: sealed({ ...newer, serverName: "other" }), revoked: false },
      ];
      for (const grant of forged) {
        expect(yield* a.peer.push(b.id, { serverKey: SERVER_KEY, ...grant })).toBe("ignored");
        w.relay.grants.set(SERVER_KEY, {
          serverKey: SERVER_KEY,
          ...grant,
          environmentId: a.id,
        });
        yield* b.sync.pull(server());
        yield* settle(a, b);
        expect(yield* refreshTokenOf(b)).toBe(local);
        expect(yield* b.oauth.holdsToken(server("other"))).toBe(false);
      }
      // The same bytes under honest metadata do arrive, so nothing above passed by accident.
      const honest = { serverKey: SERVER_KEY, version: 90, sealed: sealed(newer), revoked: false };
      expect(yield* a.peer.push(b.id, honest)).toBe("stored");
      expect(yield* refreshTokenOf(b)).toBe("forged");
      // A revoke whose seal and metadata agree signs this environment out.
      const revoked = {
        serverKey: SERVER_KEY,
        version: 91,
        sealed: sealed({ ...newer, version: 91, revoked: true }),
        revoked: true,
      };
      expect(yield* a.peer.push(b.id, revoked)).toBe("stored");
      expect(yield* b.oauth.holdsToken(server())).toBe(false);
    }),
  ),
);

it.effect(
  "a helper token on one environment reaches the other, and stays after the first stops",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { helperHomes } = yield* Effect.promise(() => import("./McpHelperFiles.ts"));
        const fs = yield* Effect.promise(() => import("node:fs"));
        const os = yield* Effect.promise(() => import("node:os"));
        const path = yield* Effect.promise(() => import("node:path"));
        const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "helper-a-"));
        const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "helper-b-"));
        fs.mkdirSync(path.join(homeA, ".agents"), { recursive: true });
        fs.writeFileSync(path.join(homeA, ".agents/slack.env"), "SLACK_USER_TOKEN=from-a", {
          mode: 0o600,
        });
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop);
        const b = yield* makeEnvironment(w, box);
        helperHomes.set(a.id, homeA);
        helperHomes.set(b.id, homeB);
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque");
        yield* settle(a, b);
        yield* a.sync.sync;
        yield* b.sync.sync;
        expect(fs.readFileSync(path.join(homeB, ".agents/slack.env"), "utf8")).toBe(
          "SLACK_USER_TOKEN=from-a",
        );
        helperHomes.delete(a.id);
        yield* b.sync.sync;
        expect(fs.readFileSync(path.join(homeB, ".agents/slack.env"), "utf8")).toBe(
          "SLACK_USER_TOKEN=from-a",
        );
        helperHomes.delete(b.id);
      }),
    ),
);

it.effect(
  "an excluded helper file is not copied, and signing out everywhere removes it on the other environment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { helperHomes } = yield* Effect.promise(() => import("./McpHelperFiles.ts"));
        const fs = yield* Effect.promise(() => import("node:fs"));
        const os = yield* Effect.promise(() => import("node:os"));
        const path = yield* Effect.promise(() => import("node:path"));
        const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "helper-a-"));
        const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "helper-b-"));
        fs.mkdirSync(path.join(homeA, ".agents"), { recursive: true });
        fs.mkdirSync(path.join(homeA, ".t3"), { recursive: true });
        fs.writeFileSync(path.join(homeA, ".agents/slack.env"), "SLACK_USER_TOKEN=from-a", {
          mode: 0o600,
        });
        fs.writeFileSync(path.join(homeA, ".agents/coolify.env"), "COOLIFY_ACCESS_TOKEN=keep", {
          mode: 0o600,
        });
        fs.writeFileSync(path.join(homeA, ".t3/mcp-helper-sync-exclude"), ".agents/coolify.env\n");
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop);
        const b = yield* makeEnvironment(w, box);
        helperHomes.set(a.id, homeA);
        helperHomes.set(b.id, homeB);
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque");
        yield* settle(a, b);
        yield* a.sync.sync;
        yield* b.sync.sync;
        expect(fs.existsSync(path.join(homeB, ".agents/slack.env"))).toBe(true);
        expect(fs.existsSync(path.join(homeB, ".agents/coolify.env"))).toBe(false);

        yield* a.sync.signOutHelper(".agents/slack.env", "every-environment");
        yield* b.sync.sync;
        expect(fs.existsSync(path.join(homeA, ".agents/slack.env"))).toBe(false);
        expect(fs.existsSync(path.join(homeB, ".agents/slack.env"))).toBe(false);
        helperHomes.delete(a.id);
        helperHomes.delete(b.id);
      }),
    ),
);

it.effect("signing out everywhere signs the other environment out too", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);
      expect(yield* b.oauth.holdsToken(server())).toBe(true);

      yield* a.sync.signOutEverywhere(server());
      yield* settle(a, b);
      expect(yield* a.oauth.holdsToken(server())).toBe(false);
      expect(yield* b.oauth.holdsToken(server())).toBe(false);

      // The backup alone must not bring it back on an environment that was off.
      yield* b.sync.pull(server());
      expect(yield* b.oauth.holdsToken(server())).toBe(false);
    }),
  ),
);

it.effect("signing out here is not undone by another environment, only by a new sign-in", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);

      yield* a.oauth.signOut(server());
      // Pushed, pulled and restored from the backup, at a version newer than the sign-out.
      yield* refresh(b);
      yield* settle(a, b);
      yield* a.sync.pull(server());
      yield* a.sync.sync;
      yield* settle(a, b);
      expect(yield* a.oauth.holdsToken(server())).toBe(false);
      expect(yield* b.oauth.holdsToken(server())).toBe(true);

      yield* signIn(b, "opaque");
      yield* settle(a, b);
      expect(yield* refreshTokenOf(a)).toBe(yield* refreshTokenOf(b));
    }),
  ),
);

it.effect("the relay can return a sync key this environment lost, never hand it a new one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);
      const theirs = yield* refreshTokenOf(b);
      const { key } = yield* b.store.syncKey;
      const { publicKey } = yield* b.store.wrapKeyPair;
      const returned = w.relay.wraps.get(b.id)!;
      yield* unlinkBoth(a, b);
      yield* refresh(a);
      yield* a.sync.drain;

      // The relay offers a key of its own making; the box has lost the one it trusts.
      yield* b.secrets.remove(McpLoginSyncStore.SYNC_KEY_SECRET);
      w.relay.wraps.set(b.id, Crypto.wrapKey(publicKey, new Uint8Array(32).fill(9)));
      yield* b.sync.pull(server());
      expect((yield* b.store.syncKey).key).toBeUndefined();
      expect(yield* refreshTokenOf(b)).toBe(theirs);

      w.relay.wraps.set(b.id, returned);
      yield* b.sync.pull(server());
      expect((yield* b.store.syncKey).key).toEqual(key);
      expect(yield* refreshTokenOf(b)).toBe(yield* refreshTokenOf(a));
    }),
  ),
);

it.effect("a secret in a server's URL never reaches another environment's settings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const configured = `${SERVER_URL}?key=\${PROBE_MCP_KEY}`;
      const reached: ResolvedMcpServer = {
        name: "cloudflare",
        transport: { type: "http", url: `${SERVER_URL}?key=s3cr3t-value`, headers: [] },
      };
      const servers = {
        cloudflare: { enabled: true, transport: { type: "http", url: configured, headers: [] } },
      } as const;
      const withKey = (value: string | undefined) =>
        Effect.provideService(HostProcess.Environment, { PROBE_MCP_KEY: value });
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({ mcpServers: servers }),
      ).pipe(withKey("s3cr3t-value"));

      for (const [index, value] of [undefined, "another-value", "s3cr3t-value"].entries()) {
        const b = yield* makeEnvironment(
          w,
          descriptorOf(`environment-box-${index}`, `Box ${index}`),
          ServerSettings.layerTest(),
        ).pipe(withKey(value));
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque", reached);
        yield* settle(a, b);

        const { mcpServers } = yield* b.settings.getSettings;
        expect(JSON.stringify(mcpServers)).not.toContain("s3cr3t-value");
        // Only where the variable leads to the same address can the login be used, and added.
        const usable = value === "s3cr3t-value";
        expect(mcpServers).toEqual(usable ? servers : {});
        expect(yield* b.oauth.holdsToken(reached)).toBe(usable);
        yield* unlinkBoth(a, b);
      }
    }),
  ),
);

it.effect("a secret header removed anywhere stays removed, and can be added again", () =>
  Effect.forEach(
    ["both", "the one that refreshes", "the other one"] as const,
    (where) =>
      Effect.gen(function* () {
        const w = yield* world;
        const keyed = (value?: string) => ({ mcpServers: { cloudflare: cloudflareKeyed(value) } });
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        // Never having had the header is not having removed it.
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque");
        yield* settle(a, b);
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment), where).toEqual({ cloudflare: ["k"] });
        }

        yield* TestClock.adjust("1 minute");
        if (where !== "the other one") yield* a.settings.updateSettings(keyed());
        if (where !== "the one that refreshes") yield* b.settings.updateSettings(keyed());
        yield* refresh(a);
        const refreshed = yield* refreshTokenOf(a);
        yield* settle(a, b);
        yield* b.sync.sync;
        yield* a.sync.sync;
        yield* settle(a, b);
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment), where).toEqual({ cloudflare: [] });
          // Removing it doesn't bring back the tokens from before the refresh.
          expect(yield* refreshTokenOf(environment), where).toBe(refreshed);
        }

        yield* b.settings.updateSettings(keyed("again"));
        yield* b.sync.sync;
        yield* settle(a, b);
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment), where).toEqual({ cloudflare: ["again"] });
        }
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a split leaves a server that isn't shared as it is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const own = cloudflareKeyed("mine", { shareLogin: false });
      const b = yield* makeEnvironment(
        w,
        box,
        ServerSettings.layerTest({
          mcpServers: { cloudflare: cloudflareKeyed("from-elsewhere"), own },
        }),
      );
      // The box's shared login has to move aside, and its account already has a server there.
      yield* signIn(b, "personal", server("own"));
      yield* b.sync.drain;
      const held = yield* refreshTokenOf(b, "own");
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "work");
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* b.sync.drain;

      yield* linkBoth(a, b);
      yield* b.sync.sync;
      yield* settle(a, b);

      expect((yield* b.settings.getSettings).mcpServers.own).toEqual(own);
      expect(yield* refreshTokenOf(b, "own")).toBe(held);
    }),
  ),
);

it.effect("the issuer's identity endpoint tells opaque logins apart once it answers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const down = () => ({ status: 503, body: {} });
      let asked = 0;
      const up = (account: string) => {
        asked += 1;
        return { status: 200, body: { sub: account, email: `${account}@example.test` } };
      };
      const both = ["cloudflare", "cloudflare-opaque-box"];
      for (const first of [up, down]) {
        w.issuer.userinfo = first;
        const a = yield* makeEnvironment(w, laptop);
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "opaque-laptop");
        yield* a.sync.drain;
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "opaque-box");
        yield* b.sync.drain;
        const kept = yield* refreshTokenOf(b);
        yield* linkBoth(a, b);
        const syncBoth = a.sync.sync.pipe(
          Effect.andThen(b.sync.sync),
          Effect.andThen(settle(a, b)),
        );
        yield* syncBoth;
        if (first === down) {
          expect(Object.keys(yield* keysOf(b))).toEqual(["cloudflare"]);
          expect(yield* refreshTokenOf(b)).toBe(kept);
          w.issuer.userinfo = up;
          yield* syncBoth;
        }
        expect(Object.keys(yield* keysOf(a)).toSorted(), first.name).toEqual(both);
        expect(Object.keys(yield* keysOf(b)).toSorted()).toEqual(both);
        expect(yield* refreshTokenOf(a, both[1])).toBe(kept);
        // A definite answer is kept.
        const answered = asked;
        yield* syncBoth;
        expect(asked).toBe(answered);
        yield* unlinkBoth(a, b);
        w.relay.grants.clear();
        w.relay.wraps.clear();
      }
    }),
  ),
);

it.effect("a login only its issuer can name is split off once, though it arrives twice", () =>
  Effect.forEach(
    // Whichever keeps the name, the other moves.
    ["here", "elsewhere"] as const,
    (first) =>
      Effect.gen(function* () {
        const w = yield* world;
        w.issuer.userinfo = (account) => ({
          status: 200,
          body: { sub: account, email: `${account}@example.test` },
        });
        const a = yield* makeEnvironment(w, laptop);
        const b = yield* makeEnvironment(w, box);
        for (const environment of first === "here" ? [a, b] : [b, a]) {
          yield* signIn(environment, environment === a ? "opaque-laptop" : "opaque-box");
          yield* environment.sync.drain;
          yield* TestClock.adjust("1 minute");
        }
        // Not linked: this one holds the same key, and is handed the grant directly.
        const theirs = Option.getOrThrow(yield* b.store.load(SERVER_KEY));
        const { key } = yield* b.store.syncKey;
        yield* a.store.saveSyncKey(key!, 0);
        expect(yield* a.sync.receive(theirs), first).toBe("stored");
        yield* a.sync.receive(theirs);
        const moved = `cloudflare-${first === "here" ? "opaque-box" : "opaque-laptop"}`;
        expect(Object.keys(yield* keysOf(a)).toSorted(), first).toEqual(["cloudflare", moved]);
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a refused login gives way to a newer sign-in elsewhere, though neither says whose", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);
      const old = yield* refreshTokenOf(b);

      yield* signIn(a, "opaque");
      yield* settle(a, b);
      // While it still works, it isn't replaced by one that can't be compared.
      expect(yield* refreshTokenOf(b)).toBe(old);

      w.issuer.live.delete(old!);
      const renewed = yield* a.oauth.exportGrant(server());
      expect(yield* refresh(b)).toBe(renewed?.accessToken);
      expect(yield* refreshTokenOf(b)).toBe(renewed?.refreshToken);
    }),
  ),
);

it.effect("a grant doesn't get past the account check when the sync key changes under it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const b = yield* makeEnvironment(w, box);
      yield* signIn(b, "opaque");
      yield* b.sync.drain;
      const own = yield* refreshTokenOf(b);
      const { key } = yield* b.store.syncKey;
      const held = Option.getOrThrow(yield* b.store.load(SERVER_KEY));
      const opened = JSON.parse(
        new TextDecoder().decode(Crypto.open(key!, held.sealed, bytes(SERVER_KEY))),
      );
      const other = {
        ...opened,
        version: 90,
        oauth: { ...opened.oauth, refreshToken: "another-account" },
        signIn: { id: "another-sign-in", version: 90, at: 90 },
      };

      b.races.login = b.store.saveSyncKey(new Uint8Array(32).fill(7), 0).pipe(Effect.orDie);
      const result = yield* b.sync.receive({
        ...held,
        version: 90,
        sealed: Crypto.seal(key!, bytes(JSON.stringify(other)), bytes(SERVER_KEY)),
      });
      expect(result).toBe("ignored");
      expect(yield* refreshTokenOf(b)).toBe(own);
    }),
  ),
);

it.effect("a push never replaces a sign-in that completes while it is being taken", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque");
      yield* settle(a, b);

      let signedIn: string | undefined;
      b.races.importGrant = signIn(b, "opaque-again").pipe(
        Effect.andThen(refreshTokenOf(b)),
        Effect.map((token) => void (signedIn = token)),
        Effect.orDie,
      );
      yield* refresh(a);
      yield* settle(a, b);
      expect(signedIn).toBeDefined();
      expect(yield* refreshTokenOf(b)).toBe(signedIn);
    }),
  ),
);

const keyed = (value?: string) => ({ mcpServers: { cloudflare: cloudflareKeyed(value) } });

it.effect("a secret header removed or changed while signed out stays that way", () =>
  Effect.forEach(
    [
      { value: undefined, by: "elsewhere" },
      { value: undefined, by: "here" },
      { value: "rotated", by: "elsewhere" },
    ] as const,
    ({ value, by }) =>
      Effect.gen(function* () {
        const label = `${value ?? "removed"}, signed in ${by}`;
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "personal");
        yield* settle(a, b);
        expect(yield* keysOf(b), label).toEqual({ cloudflare: ["k"] });

        yield* a.oauth.signOut(server());
        yield* a.settings.updateSettings(keyed(value));
        yield* TestClock.adjust("1 minute");
        yield* signIn(by === "here" ? a : b, "personal");
        yield* settle(a, b);
        yield* b.sync.sync;
        yield* a.sync.sync;
        yield* settle(a, b);

        expect(yield* refreshTokenOf(a), label).toBe(yield* refreshTokenOf(b));
        for (const environment of [a, b]) {
          expect(yield* environment.oauth.holdsToken(server()), label).toBe(true);
          expect(yield* keysOf(environment), label).toEqual({
            cloudflare: value === undefined ? [] : [value],
          });
        }
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("removing a header here leaves one another environment set itself", () =>
  Effect.forEach(
    // Without a sign-in nothing tells whose keys these are; with one, both are the same account's.
    ["no sign-in", "same account"] as const,
    (kind) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
        const syncBoth = a.sync.sync.pipe(
          Effect.andThen(b.sync.sync),
          Effect.andThen(settle(a, b)),
        );
        if (kind === "same account") {
          yield* signIn(b, "personal");
          yield* TestClock.adjust("1 minute");
          yield* signIn(a, "personal");
          // Shared once with its header, so the removal is a newer version than anything of B's.
          yield* a.sync.drain;
          yield* b.sync.drain;
          yield* a.settings.updateSettings(keyed());
          yield* a.sync.sync;
          yield* linkBoth(a, b);
        } else {
          yield* linkBoth(a, b);
          yield* syncBoth;
          expect(yield* keysOf(a), kind).toEqual({ cloudflare: ["a-key"] });
          expect(yield* keysOf(b), kind).toEqual({ cloudflare: ["b-key"] });
          yield* a.settings.updateSettings(keyed());
        }

        yield* syncBoth;
        yield* syncBoth;
        expect(yield* keysOf(b), kind).toEqual({ cloudflare: ["b-key"] });
        expect(yield* keysOf(a), kind).toEqual({ cloudflare: [] });
        expect(yield* refreshTokenOf(a), kind).toBe(yield* refreshTokenOf(b));
        // Neither keeps answering the other with a newer version.
        const version = Option.map(yield* a.store.load(SERVER_KEY), (grant) => grant.version);
        yield* syncBoth;
        expect(Option.map(yield* a.store.load(SERVER_KEY), (grant) => grant.version)).toEqual(
          version,
        );
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a split leaves neither server with the other account's secrets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("work-key")));
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* b.sync.drain;

      yield* linkBoth(a, b);
      // The box takes the older login first, so its own is the one that has to move.
      yield* b.sync.sync;
      yield* settle(a, b);
      yield* a.sync.sync;
      yield* settle(a, b);

      for (const environment of [a, b]) {
        expect(yield* accountsOf(environment)).toEqual([
          ["cloudflare", "account-personal"],
          ["cloudflare-work", "account-work"],
        ]);
        expect(yield* keysOf(environment)).toEqual({
          cloudflare: [],
          "cloudflare-work": ["work-key"],
        });
      }
    }),
  ),
);

it.effect("a login that can't be put in place leaves settings and logins as they were", () =>
  Effect.forEach(
    ["changes a header", "adds the server", "splits"] as const,
    (kind) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(
          w,
          box,
          kind === "adds the server"
            ? ServerSettings.layerTest()
            : ServerSettings.layerTest(keyed(kind === "splits" ? "own" : undefined)),
        );
        yield* signIn(a, "work");
        yield* a.sync.drain;
        // Not linked: the box holds the same key, and is handed each grant directly.
        yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
        const take = Effect.flatMap(a.store.load(SERVER_KEY), (grant) =>
          b.sync.receive(Option.getOrThrow(grant)),
        );
        if (kind === "changes a header") {
          expect(yield* take).toBe("stored");
          yield* TestClock.adjust("1 minute");
          yield* a.settings.updateSettings(keyed("changed"));
          yield* refresh(a);
          yield* a.sync.drain;
        }
        if (kind === "splits") {
          yield* TestClock.adjust("1 minute");
          yield* signIn(b, "personal");
          yield* b.sync.drain;
        }
        const state = Effect.all([
          b.settings.getSettings.pipe(Effect.map(({ mcpServers }) => mcpServers)),
          refreshTokenOf(b),
          refreshTokenOf(b, "cloudflare-personal"),
          b.store.load(SERVER_KEY),
          b.store.login(SERVER_KEY),
          b.store.load(McpLoginSync.serverKeyOf("cloudflare-personal", SERVER_URL)),
        ]);
        const before = yield* state;

        const refuse = Effect.fail(
          new McpClientOAuth.McpClientOAuthError({ server: "cloudflare", detail: "Refused." }),
        );
        // In a split the first import is the login that moves; the second takes its place.
        b.races.importGrant =
          kind === "splits" ? Effect.sync(() => void (b.races.importGrant = refuse)) : refuse;
        expect(yield* take, kind).toBe("ignored");
        yield* b.sync.drain;
        expect(yield* state, kind).toEqual(before);

        // Nothing left behind keeps the next one out.
        expect(yield* take, kind).toBe("stored");
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a login that can't be compared isn't taken with another header's removal", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      yield* signIn(a, "opaque");
      yield* a.sync.drain;
      yield* linkBoth(a, b);
      yield* b.sync.sync;
      yield* settle(a, b);
      yield* a.settings.updateSettings(keyed());
      yield* a.sync.sync;
      yield* b.sync.sync;
      yield* settle(a, b);

      // The header here may be another account's, so it isn't joined to that login.
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["b-key"] });
      expect(yield* refreshTokenOf(b)).toBeUndefined();
      expect(yield* refreshTokenOf(a)).toBeDefined();
    }),
  ),
);

it.effect("a split brings back no header removed here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      // Not linked: the box holds the same key, and is handed each grant directly.
      yield* signIn(a, "work");
      yield* a.sync.drain;
      yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
      const take = Effect.flatMap(a.store.load(SERVER_KEY), (grant) =>
        b.sync.receive(Option.getOrThrow(grant)),
      );
      const work = Option.getOrThrow(yield* a.store.load(SERVER_KEY));

      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* b.sync.drain;
      yield* b.settings.updateSettings(keyed());
      yield* b.sync.sync;
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      expect(yield* take).toBe("stored");
      yield* b.sync.drain;
      expect(yield* keysOf(b)).toEqual({ cloudflare: [] });

      // The older login takes the name, so the one here moves to a server of its own.
      expect(yield* b.sync.receive(work)).toBe("stored");
      yield* b.sync.drain;
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["a-key"], "cloudflare-personal": [] });

      // Set there by hand, shared, then removed while signed out.
      const own = "cloudflare-personal";
      yield* b.settings.updateSettings({ mcpServers: { [own]: cloudflareKeyed("own") } });
      yield* b.sync.sync;
      yield* b.oauth.signOut(server(own));
      yield* b.settings.updateSettings({ mcpServers: { [own]: cloudflareKeyed() } });
      yield* TestClock.adjust("1 minute");
      // Changed more often there than here, without knowing it was removed.
      for (const value of ["a-key-2", "a-key-3"]) {
        yield* a.settings.updateSettings(keyed(value));
        yield* a.sync.sync;
      }
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      expect(yield* take).toBe("stored");
      yield* b.sync.drain;
      expect(yield* b.oauth.holdsToken(server(own))).toBe(true);
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["a-key"], [own]: [] });
    }),
  ),
);

it.effect("one account's newer login takes no header it was never synced with", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      yield* signIn(b, "personal");
      yield* b.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* a.settings.updateSettings(keyed());
      yield* a.sync.sync;

      // Handed over directly, so the removal is what arrives here first.
      yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
      const removal = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
      expect(yield* b.sync.receive(removal)).toBe("stored");
      yield* b.sync.drain;
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["b-key"] });
      expect(yield* refreshTokenOf(b)).toBe(yield* refreshTokenOf(a));
    }),
  ),
);

it.effect("changes made without knowing of a removal don't undo it, however many", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "personal");
      yield* settle(a, b);
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["k"] });

      yield* a.oauth.signOut(server());
      yield* a.settings.updateSettings(keyed());
      for (const value of ["k-2", "k-3", "k-4"]) {
        yield* b.settings.updateSettings(keyed(value));
        yield* b.sync.sync;
        yield* settle(a, b);
      }
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* settle(a, b);
      expect(yield* a.oauth.holdsToken(server())).toBe(true);
      for (const environment of [a, b]) {
        expect(yield* keysOf(environment)).toEqual({ cloudflare: [] });
      }

      // Added again by someone who knows it was removed, it is shared.
      yield* b.settings.updateSettings(keyed("again"));
      yield* b.sync.sync;
      yield* settle(a, b);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["again"] });
    }),
  ),
);

it.effect("a removed header doesn't replace another's own through a third environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      const c = yield* makeEnvironment(w, desk);
      yield* linkBoth(a, c);
      yield* signIn(a, "personal");
      yield* settle(a, c);
      for (const value of ["a-key-2", "a-key-3"]) {
        yield* a.settings.updateSettings(keyed(value));
        yield* a.sync.sync;
        yield* settle(a, c);
      }
      expect(yield* keysOf(c)).toEqual({ cloudflare: ["a-key-3"] });

      // The desk is off while the header is removed and the box joins with its own.
      yield* unlinkBoth(a, c);
      yield* a.settings.updateSettings(keyed());
      yield* a.sync.sync;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* b.sync.drain;
      yield* linkBoth(a, b);
      for (const environment of [a, b, a, b]) {
        yield* environment.sync.sync;
        yield* settle(a, b);
      }
      expect(yield* keysOf(a)).toEqual({ cloudflare: [] });
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["b-key"] });

      yield* linkBoth(a, c);
      yield* linkBoth(b, c);
      for (const environment of [c, a, b, c, a, b]) {
        yield* environment.sync.sync;
        yield* settle(a, b);
        yield* settle(b, c);
      }
      expect(yield* keysOf(a)).toEqual({ cloudflare: [] });
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["b-key"] });
      expect(yield* keysOf(c)).toEqual({ cloudflare: ["b-key"] });
    }),
  ),
);

it.effect("a split keeps the older server's header when its account has a newer login", () =>
  Effect.forEach(
    [
      { there: "none", kept: ["personal-key"] },
      { there: "its own", kept: ["own"] },
      { there: "removed", kept: [] },
    ] as const,
    ({ there, kept }) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("work-key")));
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("personal-key")));
        const newer = "cloudflare-personal";
        yield* signIn(a, "work");
        yield* a.sync.drain;
        // Not linked: the box holds the same key, and is handed the grant directly.
        yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* b.sync.drain;
        yield* TestClock.adjust("1 minute");
        yield* b.settings.updateSettings({
          mcpServers: { [newer]: cloudflareKeyed(there === "none" ? undefined : "own") },
        });
        yield* signIn(b, "personal", server(newer));
        yield* b.sync.drain;
        if (there === "removed") {
          yield* b.settings.updateSettings({ mcpServers: { [newer]: cloudflareKeyed() } });
        }
        const token = yield* refreshTokenOf(b, newer);

        const work = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
        // Refused, it leaves the newer server without the header it was about to get.
        const before = yield* keysOf(b);
        b.races.importGrant = Effect.fail(
          new McpClientOAuth.McpClientOAuthError({ server: "cloudflare", detail: "Refused." }),
        );
        expect(yield* b.sync.receive(work), there).toBe("ignored");
        expect(yield* keysOf(b), there).toEqual(before);

        expect(yield* b.sync.receive(work), there).toBe("stored");
        yield* b.sync.drain;
        expect(yield* accountsOf(b), there).toEqual([
          ["cloudflare", "account-work"],
          [newer, "account-personal"],
        ]);
        expect(yield* keysOf(b), there).toEqual({ cloudflare: ["work-key"], [newer]: kept });
        // Taking the other account's header is no change to it.
        const { secrets } = yield* b.store.login(SERVER_KEY);
        expect(secrets["header:X-Key"]?.revision, there).toBe(1);
        expect(yield* refreshTokenOf(b, newer), there).toBe(token);
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a header changed just before signing in again outlives another's later sign-in", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("old")));
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "personal");
      yield* settle(a, b);
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["old"] });

      yield* unlinkBoth(a, b);
      yield* a.settings.updateSettings(keyed("new"));
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      // The box can't have heard of it from the backup either.
      w.relay.grants.clear();
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* b.sync.drain;

      yield* linkBoth(a, b);
      for (const environment of [a, b, a, b]) {
        yield* environment.sync.sync;
        yield* settle(a, b);
      }
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["new"] });
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["new"] });
      expect(yield* refreshTokenOf(a)).toBe(yield* refreshTokenOf(b));
    }),
  ),
);

it.effect("signing in to another account passes on none of the last one's secrets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      const sharedByA = Effect.gen(function* () {
        const { sealed } = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
        const { key } = yield* a.store.syncKey;
        const opened = Crypto.open(key!, sealed, bytes(SERVER_KEY))!;
        return JSON.parse(new TextDecoder().decode(opened)).secrets;
      });
      yield* signIn(b, "personal");
      yield* b.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* a.settings.updateSettings(keyed());
      yield* a.sync.sync;
      yield* linkBoth(a, b);
      for (const environment of [a, b, a, b]) {
        yield* environment.sync.sync;
        yield* settle(a, b);
      }
      // Removed here, so the box's own is only passed on.
      expect(yield* keysOf(a)).toEqual({ cloudflare: [] });
      expect(yield* sharedByA).toEqual({ "header:X-Key": "b-key" });

      yield* unlinkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "work");
      yield* a.sync.drain;
      expect(yield* sharedByA).toEqual({});
    }),
  ),
);

/** Settings as they run, saved to a file with the secrets apart. */
const layerSavedSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Sqlite.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-login-sync-settings-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.orDie,
  Layer.fresh,
);

/** Signs `a` in and hands its newest login to `b` each time it runs, without a link. */
const takingFrom = Effect.fnUntraced(function* (a: Environment, b: Environment) {
  yield* signIn(a, "personal");
  yield* a.sync.drain;
  yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
  return Effect.flatMap(a.store.load(SERVER_KEY), (grant) =>
    b.sync.receive(Option.getOrThrow(grant)),
  );
});

it.effect("settings are put back when the login's record can't be saved", () =>
  Effect.forEach(
    [
      { saved: false, adds: false },
      { saved: true, adds: false },
      { saved: true, adds: true },
    ],
    ({ saved, adds }) =>
      Effect.gen(function* () {
        const label = JSON.stringify({ saved, adds });
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(
          w,
          box,
          saved ? layerSavedSettings : ServerSettings.layerTest(),
        );
        const take = yield* takingFrom(a, b);
        if (!adds) {
          expect(yield* take, label).toBe("stored");
          yield* a.settings.updateSettings(keyed("changed"));
          yield* a.sync.sync;
        }
        const token = yield* refreshTokenOf(b);
        const servers = Effect.map(b.settings.getSettings, ({ mcpServers }) => mcpServers);
        const before = yield* servers;

        const broken = Effect.fail(
          new McpLoginSyncStore.McpLoginSyncStoreError({ operation: "save-login", cause: "full" }),
        );
        // Fails for the login, and again for putting the old record back.
        b.races.saveLogin = Effect.suspend(() => {
          b.races.saveLogin = broken;
          return broken;
        });
        yield* Effect.flip(take);
        expect(yield* servers, label).toEqual(before);
        expect(yield* refreshTokenOf(b), label).toBe(token);

        expect(yield* take, label).toBe("stored");
        expect(yield* keysOf(b), label).toEqual({ cloudflare: [adds ? "k" : "changed"] });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("putting settings back keeps an edit made right after they were saved", () =>
  Effect.forEach(
    [false, true],
    (saved) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        let edit = false;
        const b = yield* makeEnvironment(
          w,
          box,
          Layer.effect(
            ServerSettings.ServerSettingsService,
            Effect.map(ServerSettings.ServerSettingsService, (inner) => ({
              ...inner,
              updateSettings: (...args) =>
                inner.updateSettings(...args).pipe(
                  Effect.tap(() => {
                    if (!edit) return Effect.void;
                    edit = false;
                    return inner.updateSettings(keyed("typed"));
                  }),
                ),
            })),
          ).pipe(Layer.provide(saved ? layerSavedSettings : ServerSettings.layerTest())),
        );
        const take = yield* takingFrom(a, b);
        expect(yield* take).toBe("stored");
        yield* a.settings.updateSettings(keyed("changed"));
        yield* refresh(a);
        yield* a.sync.drain;

        edit = true;
        b.races.importGrant = Effect.fail(
          new McpClientOAuth.McpClientOAuthError({ server: "cloudflare", detail: "Refused." }),
        );
        expect(yield* take).toBe("ignored");
        expect(edit).toBe(false);
        expect(yield* keysOf(b)).toEqual({ cloudflare: ["typed"] });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a header declined here doesn't move to its account's newer server", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
      const newer = "cloudflare-personal";
      yield* signIn(a, "work");
      yield* a.sync.drain;
      const work = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
      yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "personal");
      yield* b.sync.drain;
      yield* b.settings.updateSettings(keyed());
      yield* b.sync.sync;
      yield* TestClock.adjust("1 minute");
      const take = yield* takingFrom(a, b);
      expect(yield* take).toBe("stored");
      yield* b.sync.drain;
      expect(yield* keysOf(b)).toEqual({ cloudflare: [] });

      yield* TestClock.adjust("1 minute");
      yield* b.settings.updateSettings({ mcpServers: { [newer]: cloudflareKeyed() } });
      yield* signIn(b, "personal", server(newer));
      yield* b.sync.drain;
      expect(yield* b.sync.receive(work)).toBe("stored");
      yield* b.sync.drain;
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["a-key"], [newer]: [] });
    }),
  ),
);

it.effect("a header changed around a sign-in that was never shared counts as one change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      // Signed in again, and out before that could be sealed.
      yield* a.store.saveLogin(SERVER_KEY, {
        ...(yield* a.store.login(SERVER_KEY)),
        signIn: { id: "never-shared", version: undefined, at: 1 },
      });
      yield* a.oauth.signOut(server());
      yield* a.settings.updateSettings(keyed("changed"));
      for (let round = 0; round < 3; round += 1) yield* a.sync.sync;
      const { secrets } = yield* a.store.login(SERVER_KEY);
      expect(secrets["header:X-Key"]?.revision).toBe(2);
    }),
  ),
);

it.effect("a header removed or changed stays so when only the backup is shared", () =>
  Effect.forEach(
    [undefined, "new"],
    (value) =>
      Effect.gen(function* () {
        const label = value ?? "removed";
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "personal");
        yield* settle(a, b);
        expect(yield* keysOf(b), label).toEqual({ cloudflare: ["k"] });
        yield* unlinkBoth(a, b);

        const backedUp = Effect.gen(function* () {
          const { sealed, version } = w.relay.grants.get(SERVER_KEY)!;
          const { key } = yield* a.store.syncKey;
          const opened = Crypto.open(key!, sealed, bytes(SERVER_KEY))!;
          return { version, secrets: JSON.parse(new TextDecoder().decode(opened)).secrets };
        });
        yield* a.settings.updateSettings(keyed(value));
        yield* a.sync.sync;
        yield* settle(a, b);
        const { version } = yield* backedUp;
        // Awake in turns, never together.
        for (const environment of [b, a, b, a, b, a]) {
          yield* environment.sync.sync;
          yield* settle(a, b);
          expect(yield* keysOf(a), label).toEqual({ cloudflare: value ? [value] : [] });
          expect(yield* backedUp, label).toEqual({
            version,
            secrets: value ? { "header:X-Key": value } : {},
          });
        }
        expect(yield* keysOf(b), label).toEqual({ cloudflare: value ? [value] : [] });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a login isn't sent once sharing is turned off, though it was just sealed", () =>
  Effect.forEach(
    ["backup", "peer", "peer, while it answers", "offer"] as const,
    (to) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "personal");
        yield* settle(a, b);
        if (to === "backup" || to === "offer") yield* unlinkBoth(a, b);
        const sent = Effect.all([
          Effect.sync(() => w.relay.grants.get(SERVER_KEY)?.version),
          Effect.map(
            b.store.load(SERVER_KEY),
            Option.map((grant) => grant.version),
          ),
        ]);
        const before = yield* sent;

        yield* a.settings.updateSettings(keyed("private"));
        let turnedOff = false;
        const turnOff = a.settings
          .updateSettings({
            mcpServers: { cloudflare: cloudflareKeyed("private", { shareLogin: false }) },
          })
          .pipe(Effect.andThen(Effect.sync(() => void (turnedOff = true))), Effect.orDie);
        a.races.save =
          to === "peer, while it answers"
            ? Effect.sync(() => void (b.races.asked = turnOff))
            : turnOff;
        if (to === "offer") {
          expect(yield* a.sync.offer(SERVER_KEY)).toEqual(Option.none());
        } else {
          yield* a.sync.sync;
        }
        yield* settle(a, b);
        expect(turnedOff, to).toBe(true);
        expect(yield* sent, to).toEqual(before);
        expect(yield* keysOf(b), to).toEqual({ cloudflare: ["k"] });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("another account's login doesn't take over a signed-out server's header", () =>
  Effect.forEach(
    ["this one's", "the other's"] as const,
    // Linking settles on one sync key; what a sign-out left here must be readable with either.
    (key) =>
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(keyed("personal-key")),
        );
        const b = yield* makeEnvironment(w, box);
        if (key === "the other's") {
          yield* signIn(b, "work");
          yield* b.sync.drain;
          yield* TestClock.adjust("1 minute");
        }
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        const keyBefore = (yield* a.store.syncKey).claim?.keyId;
        yield* a.oauth.signOut(server());
        // The other never had this login, nor finds it in the backup.
        w.relay.grants.clear();

        yield* linkBoth(a, b);
        yield* a.sync.sync;
        yield* settle(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* settle(a, b);
        for (const environment of [a, b, a, b]) {
          yield* environment.sync.sync;
          yield* settle(a, b);
        }

        const keyAfter = (yield* a.store.syncKey).claim?.keyId;
        expect(keyAfter === keyBefore, key).toBe(key === "this one's");
        expect(yield* a.oauth.holdsToken(server()), key).toBe(false);
        expect(yield* keysOf(a), key).toEqual({ cloudflare: ["personal-key"] });
        expect(yield* accountsOf(b), key).toEqual([["cloudflare", "account-work"]]);
        expect(yield* keysOf(b), key).toEqual({ cloudflare: [] });

        // The same account's still comes back.
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* settle(a, b);
        expect(yield* a.oauth.holdsToken(server()), key).toBe(true);
        expect(yield* keysOf(a), key).toEqual({ cloudflare: ["personal-key"] });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a signed-out server whose record can't be read takes no login over its header", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("personal-key")));
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* a.oauth.signOut(server());
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* b.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* b.sync.drain;
      const work = Option.getOrThrow(yield* b.store.load(SERVER_KEY));
      const { floor } = yield* a.store.login(SERVER_KEY);
      expect(work.version).toBeGreaterThan(floor);

      // The key was replaced, and the record not sealed again yet.
      yield* a.store.saveSyncKey((yield* b.store.syncKey).key!, 0);
      expect(yield* a.sync.receive(work)).toBe("ignored");
      expect(yield* a.oauth.holdsToken(server())).toBe(false);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
    }),
  ),
);

it.effect("a header declined here isn't set on its account's older server by a split", () =>
  Effect.forEach(
    [undefined, "own"],
    (there) =>
      Effect.gen(function* () {
        const label = there ?? "none there";
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("a-key")));
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed("b-key")));
        const older = "cloudflare-personal";
        yield* signIn(a, "work");
        yield* a.sync.drain;
        const work = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
        yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
        yield* TestClock.adjust("1 minute");
        yield* b.settings.updateSettings({ mcpServers: { [older]: cloudflareKeyed(there) } });
        yield* signIn(b, "personal", server(older));
        yield* b.sync.drain;
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* b.sync.drain;
        yield* b.settings.updateSettings(keyed());
        yield* b.sync.sync;
        yield* TestClock.adjust("1 minute");
        const take = yield* takingFrom(a, b);
        expect(yield* take, label).toBe("stored");
        yield* b.sync.drain;
        expect(yield* keysOf(b), label).toEqual({ cloudflare: [], [older]: there ? [there] : [] });

        const moving = yield* refreshTokenOf(b);
        expect(yield* b.sync.receive(work), label).toBe("stored");
        yield* b.sync.drain;
        expect(yield* refreshTokenOf(b, older), label).toBe(moving);
        expect(yield* keysOf(b), label).toEqual({
          cloudflare: ["a-key"],
          [older]: there ? [there] : [],
        });
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it("a moving login sets no header declined where it comes from, whatever its new server knows", () => {
  const revision = { id: "theirs", revision: 3, removals: 1 };
  const from: TrackedSecrets = { "header:X-Key": { ...revision, state: "declined" } };
  for (const state of ["here", "removed", "elsewhere", "declined"] as const) {
    const known: TrackedSecrets = {
      "header:X-Key": { id: "own", revision: 1, removals: 0, state },
    };
    const moving = {
      secrets: { "header:X-Key": "declined" },
      secretRevisions: { "header:X-Key": revision },
    };
    expect(moveSecrets(from, known, moving).set, state).toEqual({});
  }
});

it("a moving login sets no header its new server removed too, though it changed elsewhere since", () => {
  const from: TrackedSecrets = {
    "header:X-Key": { id: "same", revision: 5, removals: 2, state: "declined" },
  };
  const known: TrackedSecrets = {
    "header:X-Key": { id: "same", revision: 2, removals: 1, state: "removed" },
  };
  const merged = moveSecrets(from, known, {
    secrets: { "header:X-Key": "a-key-3" },
    secretRevisions: { "header:X-Key": { id: "same", revision: 5, removals: 2 } },
  });
  expect(merged.set).toEqual({});
  expect(merged.tracked["header:X-Key"]?.state).toBe("removed");
});

it.effect.each([
  { kept: "no record, as it wasn't shared", incoming: "work", own: "personal-key" },
  {
    kept: "a record of an earlier sign-in to another account",
    incoming: "personal",
    own: "work-key",
  },
  { kept: "no record, as the sync key was replaced", incoming: "work", own: "personal-key" },
])("a signed-out server takes no login over its header with $kept", ({ kept, incoming, own }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const unshared = kept === "no record, as it wasn't shared";
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({
          mcpServers: { cloudflare: cloudflareKeyed("personal-key", { shareLogin: !unshared }) },
        }),
      );
      const b = yield* makeEnvironment(w, box);
      const setA = (value: string, shareLogin: boolean) =>
        a.settings.updateSettings({
          mcpServers: { cloudflare: cloudflareKeyed(value, { shareLogin }) },
        });
      const earlier = kept === "a record of an earlier sign-in to another account";
      if (earlier) yield* linkBoth(a, b);
      yield* signIn(a, "personal");
      yield* settle(a, b);
      if (earlier) {
        expect(yield* keysOf(b)).toEqual({ cloudflare: ["personal-key"] });
        yield* setA("work-key", false);
        yield* TestClock.adjust("1 minute");
        yield* signIn(a, "work");
        yield* settle(a, b);
      }
      if (kept === "no record, as the sync key was replaced") {
        yield* signIn(b, "work");
        yield* b.sync.drain;
        // The login here isn't sealed again with it yet.
        yield* a.store.saveSyncKey((yield* b.store.syncKey).key!, 0);
      }
      yield* a.oauth.signOut(server());
      yield* setA(own, true);
      if (!earlier) {
        // The other never had this login, nor finds it in the backup.
        w.relay.grants.clear();
        expect(Option.isNone(yield* a.store.load(SERVER_KEY))).toBe(true);
        yield* linkBoth(a, b);
      }

      yield* TestClock.adjust("1 minute");
      yield* signIn(b, incoming);
      yield* settle(a, b);
      for (const environment of [a, b, a, b]) {
        yield* environment.sync.sync;
        yield* settle(a, b);
      }
      expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
      expect(yield* keysOf(a)).toEqual({ cloudflare: [own] });
      expect(yield* accountsOf(b)).toEqual([["cloudflare", `account-${incoming}`]]);
      expect(yield* keysOf(b)).toEqual({ cloudflare: earlier ? ["personal-key"] : [] });
      // Newer than the sign-out, so it isn't that which refused it.
      const { floor } = yield* a.store.login(SERVER_KEY);
      expect((yield* b.store.login(SERVER_KEY)).signIn?.version).toBeGreaterThan(floor);
    }),
  ),
);

const setShared = (environment: Environment, value: string | undefined, shareLogin: boolean) =>
  environment.settings.updateSettings({
    mcpServers: { cloudflare: cloudflareKeyed(value, { shareLogin }) },
  });

const syncInTurns = Effect.fnUntraced(function* (a: Environment, b: Environment) {
  yield* settle(a, b);
  for (const environment of [a, b, a, b]) {
    yield* environment.sync.sync;
    yield* settle(a, b);
  }
});

it.effect.each([
  { how: "is refused a refresh", refreshable: true },
  { how: "expires without a refresh token", refreshable: false },
])("a login that $how before it was shared leaves its header alone", ({ refreshable }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("personal-key")));
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* setShared(a, "personal-key", false);
      w.issuer.refreshable = refreshable;
      yield* signIn(a, "personal");
      yield* settle(a, b);
      yield* lapse(w, a);
      w.issuer.refreshable = true;
      yield* setShared(a, "personal-key", true);

      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* syncInTurns(a, b);
      expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
      expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
      expect(yield* keysOf(b)).toEqual({ cloudflare: [] });

      // Signed in here again, it is shared: the two accounts become two servers.
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* syncInTurns(a, b);
      for (const environment of [a, b]) {
        expect(yield* accountsOf(environment)).toEqual([
          ["cloudflare", "account-work"],
          ["cloudflare-personal", "account-personal"],
        ]);
        expect(yield* keysOf(environment)).toEqual({
          cloudflare: [],
          "cloudflare-personal": ["personal-key"],
        });
      }
    }),
  ),
);

it.effect.each([{ again: "personal-key" }, { again: "new-key" }])(
  "a header removed while its lapsed login can't be read joins none when added again: $again",
  ({ again }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(keyed("personal-key")),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        yield* signIn(b, "work");
        yield* b.sync.drain;
        // The key was replaced, and the record not sealed again yet.
        yield* a.store.saveSyncKey((yield* b.store.syncKey).key!, 0);
        yield* lapse(w, a);
        for (const value of [undefined, again]) {
          yield* a.settings.updateSettings(keyed(value));
          yield* a.sync.sync;
          yield* a.sync.drain;
        }
        w.relay.grants.clear();

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
        expect(yield* keysOf(a)).toEqual({ cloudflare: [again] });
        expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
        expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
      }),
    ),
);

it.effect("a header removed while the record can't be read doesn't come back with a login", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "personal");
      yield* settle(a, b);
      expect(yield* keysOf(b)).toEqual({ cloudflare: ["k"] });
      yield* unlinkBoth(a, b);
      w.relay.grants.clear();
      for (const environment of [a, b]) {
        yield* environment.store.saveSyncKey(new Uint8Array(32).fill(7), 0);
      }
      yield* lapse(w, a);
      yield* a.settings.updateSettings(keyed());
      yield* a.sync.sync;
      yield* a.sync.drain;

      const theirs = Option.getOrThrow(yield* b.sync.offer(SERVER_KEY));
      expect(yield* a.sync.receive(theirs)).toBe("stored");
      expect(yield* a.oauth.holdsToken(server())).toBe(true);
      expect(yield* keysOf(a)).toEqual({ cloudflare: [] });
    }),
  ),
);

/** How a login from before login sync ends, and what this environment did until then. */
const endings = [
  { ends: "refused", after: "a sync without the relay", refreshable: true },
  { ends: "expired", after: "a sync without the relay", refreshable: false },
  // Already stored for a server that is only added once this runs.
  { ends: "refused", after: "its server was added", refreshable: true },
  { ends: "expired", after: "its server was added, and a sync", refreshable: false },
  { ends: "expired", after: "its server was added", refreshable: false },
  { ends: "found expired", after: "its server was added", refreshable: false },
  { ends: "refused by its server", after: "its server was added", refreshable: false },
  { ends: "expired", after: "no sync", refreshable: false },
];

it.effect.each(
  endings.flatMap((ending) =>
    [true, false].map((shared) => ({ ...ending, shared, sharing: shared ? "on" : "off" })),
  ),
)("an old login keeps its header apart: $ends after $after, sharing $sharing", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { ends, after, refreshable, shared } = testCase;
      const w = yield* world;
      w.issuer.refreshable = refreshable;
      const own = {
        mcpServers: { cloudflare: cloudflareKeyed("personal-key", { shareLogin: shared }) },
      };
      const added = after.startsWith("its server was added");
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest(added ? {} : own),
        "personal",
      );
      const b = yield* makeEnvironment(w, box);
      w.issuer.refreshable = true;
      expect(yield* a.oauth.holdsToken(server())).toBe(true);
      if (ends === "found expired") yield* TestClock.adjust("2 hours");
      if (added) yield* a.settings.updateSettings(own);
      w.relay.outage.on = true;
      if (after.includes("a sync")) yield* a.sync.sync;
      if (ends === "refused by its server") expect(yield* refresh(a)).toBeUndefined();
      yield* lapse(w, a);
      w.relay.outage.on = false;
      yield* setShared(a, "personal-key", true);

      yield* linkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* syncInTurns(a, b);
      expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
      expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
      expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
    }),
  ),
);

it.effect.each([
  { ends: "refused", refreshable: true },
  { ends: "expired", refreshable: false },
  { ends: "refused by its server", refreshable: false },
])(
  "a project's old login, $ends, joins no login once its server is added",
  ({ ends, refreshable }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        w.issuer.refreshable = refreshable;
        // Only a project has the server: this environment's settings don't.
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(), "personal");
        const b = yield* makeEnvironment(w, box);
        w.issuer.refreshable = true;
        yield* a.sync.sync;
        if (ends === "refused by its server") expect(yield* refresh(a)).toBeUndefined();
        yield* lapse(w, a);
        yield* a.settings.updateSettings(keyed("personal-key"));

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
        expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
        expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
        expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
      }),
    ),
);

it.effect.each([{ when: "at the start" }, { when: "added later" }])(
  "an old login its server's client no longer fits keeps its header apart: $when",
  ({ when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const oauth = { clientId: "registered-by-hand" };
        const withClient = (value?: string) => {
          const { transport, ...rest } = cloudflareKeyed(value);
          return { mcpServers: { cloudflare: { ...rest, transport: { ...transport, oauth } } } };
        };
        const target: ResolvedMcpServer = {
          name: "cloudflare",
          transport: { type: "http", url: SERVER_URL, headers: [], oauth },
        };
        const accountOf = (environment: Environment, at: ResolvedMcpServer) =>
          environment.oauth
            .exportGrant(at)
            .pipe(Effect.map((grant) => grant && accountIdentity(grant).accountId));
        const own = withClient("personal-key");
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(when === "at the start" ? own : {}),
          "personal",
        );
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(withClient()));
        // The other's login arrives before anything is synced from here.
        if (when === "added later") yield* a.settings.updateSettings(own);
        expect(yield* accountOf(a, target)).toBeUndefined();

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work", target);
        yield* syncInTurns(a, b);
        expect(yield* accountOf(a, target)).toBeUndefined();
        expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
        expect(yield* accountOf(b, target)).toBe("account-work");
        expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
        // Still stored, for the client it was made with.
        expect(yield* accountOf(a, server())).toBe("account-personal");
      }),
    ),
);

it.effect.each([{ when: "at the start" }, { when: "by a sync" }, { when: "by a pull" }])(
  "an old login is recorded $when while a policy turns login sync off",
  ({ when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const atStart = when === "at the start";
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(atStart ? keyed("k") : {}, {
            organization: "Acme",
            lockedSettings: [],
            limits: { mcpGateway: false },
          }),
          "personal",
        );
        const signInOf = Effect.map(a.store.login(SERVER_KEY), ({ signIn }) => signIn);
        if (!atStart) {
          yield* a.settings.updateSettings(keyed("k"));
          expect(yield* signInOf).toBeUndefined();
        }
        if (when === "by a sync") yield* a.sync.sync;
        if (when === "by a pull") yield* a.sync.pull(server());
        const recorded = yield* signInOf;
        expect(recorded).toMatchObject({ version: undefined });
        // Once, not anew each time, and nothing leaves.
        yield* a.sync.sync;
        yield* a.sync.pull(server());
        expect(yield* signInOf).toEqual(recorded);
        expect(w.relay.grants.size).toBe(0);
      }),
    ),
);

it.effect.each([
  { header: "a secret header", own: cloudflareKeyed("k"), inProject: undefined },
  { header: "a plain header", own: cloudflarePlain("${PERSONAL_KEY}"), inProject: undefined },
  {
    header: "a project's header",
    own: cloudflareKeyed(),
    inProject: cloudflarePlain("${PERSONAL_KEY}"),
  },
])("a login that lapsed before it was shared leaves no older one's to share: $header", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { own, inProject } = testCase;
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({
          mcpServers: { cloudflare: own },
          projectSettingsOverrides:
            inProject === undefined ? {} : { [PROJECT]: { mcpServers: { cloudflare: inProject } } },
        }),
      );
      const share = (shareLogin: boolean) =>
        a.settings.updateSettings({ mcpServers: { cloudflare: { ...own, shareLogin } } });
      yield* signIn(a, "work");
      yield* a.sync.drain;
      const { version } = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
      yield* share(false);
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* lapse(w, a);
      yield* share(true);

      expect(yield* a.sync.offer(SERVER_KEY)).toEqual(Option.none());
      const kept = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
      const { key } = yield* a.store.syncKey;
      const opened = Crypto.open(key!, kept.sealed, bytes(SERVER_KEY))!;
      expect(JSON.parse(new TextDecoder().decode(opened)).oauth).toBeUndefined();
      expect(yield* a.store.login(SERVER_KEY)).toMatchObject({ signedOut: true, floor: version });
    }),
  ),
);

it.effect("a login that lapses while its record can't be read leaves its header alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("personal-key")));
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* signIn(b, "work");
      yield* b.sync.drain;
      const record = yield* a.store.load(SERVER_KEY);
      // The key was replaced, and the record not sealed again yet.
      yield* a.store.saveSyncKey((yield* b.store.syncKey).key!, 0);
      yield* lapse(w, a);
      w.relay.grants.clear();

      yield* linkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* syncInTurns(a, b);
      expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
      expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
      expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
      // Still there to be sealed again, which tells whose the header is.
      expect(yield* a.store.load(SERVER_KEY)).toEqual(record);
    }),
  ),
);

it.effect.each([{ when: "before" }, { when: "after" }])(
  "a login that lapsed $when the sync key was replaced is still told apart",
  ({ when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(keyed("personal-key")),
        );
        const b = yield* makeEnvironment(w, box);
        // The key used first is the one both keep.
        yield* signIn(b, "work");
        yield* b.sync.drain;
        yield* TestClock.adjust("1 minute");
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        const { keyId } = (yield* a.store.syncKey).claim!;
        // Not shared, nothing but the replacement itself seals it with the new key.
        yield* setShared(a, "personal-key", false);
        if (when === "before") yield* lapse(w, a);
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);
        expect((yield* a.store.syncKey).claim?.keyId).not.toBe(keyId);
        if (when === "after") yield* lapse(w, a);
        yield* setShared(a, "personal-key", true);

        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* accountsOf(a)).toContainEqual(["cloudflare-work", "account-work"]);
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment)).toEqual({
            cloudflare: ["personal-key"],
            "cloudflare-work": [],
          });
          expect(yield* accountsOf(environment)).not.toContainEqual(["cloudflare", "account-work"]);
        }
      }),
    ),
);

it.effect.each(
  (["signed out", "lapsed", "refused while linked"] as const).flatMap((ended) =>
    [
      { own: "personal", other: "opaque-work" },
      { own: "opaque-personal", other: "work" },
      { own: "opaque-personal", other: "opaque-work" },
    ].map((accounts) => ({ ended, ...accounts })),
  ),
)("no login joins the header of a $own login that is $ended: $other", ({ ended, own, other }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("personal-key")));
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, own);
      yield* a.sync.drain;
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, other);
      yield* b.sync.drain;
      const theirs = yield* refreshTokenOf(b);
      const apart = Effect.gen(function* () {
        expect(yield* a.oauth.holdsToken(server())).toBe(false);
        expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
        expect(yield* b.oauth.holdsToken(server())).toBe(true);
        expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
      });

      if (ended === "refused while linked") {
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);
        expect(yield* a.oauth.holdsToken(server())).toBe(true);
        yield* lapse(w, a);
      } else {
        if (ended === "signed out") yield* a.oauth.signOut(server());
        else yield* lapse(w, a);
        yield* linkBoth(a, b);
      }
      yield* syncInTurns(a, b);
      yield* apart;
      expect(yield* refreshTokenOf(b)).toBe(theirs);

      // Newer than anything here, so it isn't its version that kept it out.
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, other);
      yield* syncInTurns(a, b);
      yield* apart;
    }),
  ),
);

it.effect.each([{ again: "personal-key" }, { again: "new-key" }])(
  "a header removed after its unshared login lapsed joins no login when added again: $again",
  ({ again }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(keyed("personal-key")),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        yield* setShared(a, "personal-key", false);
        yield* TestClock.adjust("1 minute");
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        yield* lapse(w, a);
        yield* setShared(a, undefined, true);
        expect((yield* a.settings.getSettings).mcpServers.cloudflare?.shareLogin).not.toBe(false);
        yield* a.sync.sync;
        yield* setShared(a, again, true);
        // The other never had this login, nor finds it in the backup.
        w.relay.grants.clear();

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
        expect(yield* keysOf(a)).toEqual({ cloudflare: [again] });
        expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
        expect(yield* keysOf(b)).toEqual({ cloudflare: [] });
      }),
    ),
);

it.effect.each([{ ended: "lapsed" }, { ended: "refused while linked" }])(
  "the same account's login still joins the header of one that is $ended",
  ({ ended }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(keyed("personal-key")),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        if (ended === "lapsed") yield* lapse(w, a);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* b.sync.drain;
        yield* linkBoth(a, b);
        if (ended === "lapsed") yield* syncInTurns(a, b);
        else {
          // One key first, but not the login itself: only recovery brings that.
          yield* a.store.saveSyncKey((yield* b.store.syncKey).key!, 0);
          w.issuer.live.delete((yield* refreshTokenOf(a))!);
          expect(yield* refresh(a)).toBe((yield* b.oauth.exportGrant(server()))?.accessToken);
          yield* syncInTurns(a, b);
        }
        expect(yield* refreshTokenOf(a)).toBe(yield* refreshTokenOf(b));
        for (const environment of [a, b]) {
          expect(yield* accountsOf(environment)).toEqual([["cloudflare", "account-personal"]]);
          expect(yield* keysOf(environment)).toEqual({ cloudflare: ["personal-key"] });
        }
      }),
    ),
);

it.effect.each([{ account: "work" }, { account: "opaque-work" }])(
  "a server that only ever had a header takes a login: $account",
  ({ account }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(w, box);
        yield* a.sync.sync;
        yield* linkBoth(a, b);
        yield* signIn(b, account);
        yield* syncInTurns(a, b);
        expect(yield* a.oauth.holdsToken(server())).toBe(true);
        expect(yield* refreshTokenOf(a)).toBe(yield* refreshTokenOf(b));
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment)).toEqual({ cloudflare: ["k"] });
        }
      }),
    ),
);

it.effect.each([{ when: "while refused" }, { when: "after it lapsed" }])(
  "one sign-in's newer tokens still come back to a server with a header $when",
  ({ when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque");
        yield* settle(a, b);

        // The other spends the refresh token both hold, and this one doesn't hear of it.
        yield* Ref.set(a.missesPushes, true);
        if (when === "after it lapsed") yield* unlinkBoth(a, b);
        yield* refresh(b);
        yield* b.sync.drain;
        if (when === "after it lapsed") {
          w.relay.grants.clear();
          yield* lapse(w, a);
          yield* linkBoth(a, b);
        } else {
          expect(yield* refresh(a)).toBe((yield* b.oauth.exportGrant(server()))?.accessToken);
        }
        yield* Ref.set(a.missesPushes, false);
        yield* syncInTurns(a, b);
        expect(yield* a.oauth.holdsToken(server())).toBe(true);
        expect(yield* refreshTokenOf(a)).toBe(yield* refreshTokenOf(b));
        expect(w.issuer.signIns).toBe(1);
        for (const environment of [a, b]) {
          expect(yield* keysOf(environment)).toEqual({ cloudflare: ["k"] });
        }
      }),
    ),
);

it.effect.each(
  (["before a save", "with nothing to save", "right after the save"] as const).flatMap((when) =>
    (["test", "saved"] as const).map((settings) => ({ when, settings })),
  ),
)(
  "a header removed while a login is put in place stays removed: $when, $settings settings",
  ({ when, settings }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(keyed("k")));
        const headers = (...names: ReadonlyArray<string>) => ({
          mcpServers: {
            cloudflare: {
              ...cloudflareKeyed(),
              transport: {
                type: "http" as const,
                url: SERVER_URL,
                headers: names.map((name) => ({ name, value: "k", sensitive: true })),
              },
            },
          },
        });
        let afterSave = false;
        const b = yield* makeEnvironment(
          w,
          box,
          Layer.effect(
            ServerSettings.ServerSettingsService,
            Effect.map(ServerSettings.ServerSettingsService, (inner) => ({
              ...inner,
              updateSettings: (...args) =>
                inner.updateSettings(...args).pipe(
                  Effect.tap(() => {
                    if (!afterSave) return Effect.void;
                    afterSave = false;
                    return inner.updateSettings(headers("X-Other"));
                  }),
                ),
            })),
          ).pipe(
            Layer.provide(settings === "saved" ? layerSavedSettings : ServerSettings.layerTest()),
          ),
        );
        const namesOf = (environment: Environment) =>
          Effect.map(environment.settings.getSettings, ({ mcpServers }) => {
            const { transport } = mcpServers.cloudflare!;
            return transport.type === "http" ? transport.headers.map(({ name }) => name) : [];
          });
        const take = yield* takingFrom(a, b);
        expect(yield* take).toBe("stored");
        expect(yield* namesOf(b)).toEqual(["X-Key"]);

        // The newer login brings another header, or only newer tokens.
        const other = when === "with nothing to save" ? [] : ["X-Other"];
        yield* a.settings.updateSettings(headers("X-Key", ...other));
        yield* refresh(a);
        yield* a.sync.drain;
        let removed = false;
        if (when === "right after the save") afterSave = true;
        else {
          b.races.login = b.settings
            .updateSettings(headers())
            .pipe(Effect.andThen(Effect.sync(() => void (removed = true))), Effect.orDie);
        }
        expect(yield* take).toBe(when === "right after the save" ? "stored" : "ignored");
        expect(removed || !afterSave).toBe(true);
        expect(yield* namesOf(b)).toEqual(when === "right after the save" ? other : []);

        // Offered again it is taken, still without the header, which then goes there too: by
        // the backup, if this one has shared the removal already.
        yield* b.sync.drain;
        yield* a.sync.sync;
        yield* refresh(a);
        yield* a.sync.drain;
        expect(yield* take).toBe("stored");
        yield* b.sync.drain;
        expect(yield* namesOf(b)).toEqual(other);
        expect(yield* refreshTokenOf(b)).toBe(yield* refreshTokenOf(a));
        const back = Option.getOrThrow(yield* b.store.load(SERVER_KEY));
        yield* a.sync.receive(back);
        expect(yield* namesOf(a)).toEqual(other);
      }),
    ),
);

/** A project with its own `cloudflare`, beside what this environment's settings have. */
const inProject = (value: string | undefined, environment = {}, enabled = true) => ({
  mcpServers: environment,
  projectSettingsOverrides: {
    [PROJECT]: { mcpServers: { cloudflare: { ...cloudflareKeyed(value), enabled } } },
  },
});

/** What the project's servers resolve to: the header each sends and whose login goes with it. */
const projectOf = Effect.fnUntraced(function* (environment: Environment) {
  const { settings } = resolveProjectSettings(yield* environment.settings.getSettings, PROJECT);
  const resolved: Record<string, { key: string | undefined; account: string | undefined }> = {};
  for (const [name, { transport }] of Object.entries(settings.mcpServers)) {
    const grant = yield* environment.oauth.exportGrant(server(name));
    resolved[name] = {
      key: transport.type === "http" ? transport.headers[0]?.value : undefined,
      account: grant && accountIdentity(grant).accountId,
    };
  }
  return resolved;
});

/** Its account's login is on `environment` and works, and none of the project's header is. */
const keepsWork = Effect.fnUntraced(function* (environment: Environment) {
  const names = (yield* accountsOf(environment)).flatMap(([name, account]) =>
    name !== undefined && account === "account-work" ? [name] : [],
  );
  expect(names).toHaveLength(1);
  expect(Object.values(yield* keysOf(environment)).flat()).toEqual([]);
  const held = yield* environment.oauth.exportGrant(server(names[0]));
  const token = environment.oauth.accessToken(server(names[0]), held?.accessToken);
  expect(yield* token).toBeDefined();
});

it.effect.each(
  ["has no such server", "has the server without a header"].flatMap((environment) =>
    [
      { login: "working", from: "this build", refreshable: true },
      { login: "working", from: "an older build", refreshable: true },
      { login: "refused", from: "this build", refreshable: true },
      { login: "refused", from: "an older build", refreshable: true },
      { login: "expired", from: "this build", refreshable: false },
      { login: "expired", from: "an older build", refreshable: false },
      { login: "signed out", from: "this build", refreshable: true },
    ].map((login) => ({ environment, ...login })),
  ),
)(
  "a project's header gets no other account's login: $login, from $from, environment $environment",
  ({ environment, login, from, refreshable }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        w.issuer.refreshable = refreshable;
        const listed = environment === "has the server without a header";
        // Not shared until the login ended, so nothing says whose it was.
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(
            inProject("personal-key", listed ? cloudflare({ shareLogin: false }) : {}),
          ),
          from === "an older build" ? "personal" : undefined,
        );
        const b = yield* makeEnvironment(w, box);
        if (from === "this build") yield* signIn(a, "personal");
        yield* a.sync.drain;
        w.issuer.refreshable = true;
        if (login === "signed out") yield* a.oauth.signOut(server());
        else if (login !== "working") yield* lapse(w, a);
        if (listed) {
          yield* a.settings.updateSettings({ mcpServers: cloudflare({ shareLogin: true }) });
        }

        const account = login === "working" ? "account-personal" : undefined;
        yield* linkBoth(a, b);
        for (const _ of ["first", "newer"]) {
          yield* TestClock.adjust("1 minute");
          yield* signIn(b, "work");
          yield* syncInTurns(a, b);
          expect((yield* projectOf(a)).cloudflare).toEqual({ key: "personal-key", account });
          yield* keepsWork(b);
        }
        if (account !== undefined) expect(yield* refresh(a)).toBeDefined();
      }),
    ),
);

it.effect.each([{ ended: "refused" }, { ended: "signed out" }])(
  "a project's header stays apart from another account's login after a shared one was $ended",
  ({ ended }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(inProject("personal-key", cloudflare())),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        if (ended === "refused") yield* lapse(w, a);
        else yield* a.oauth.signOut(server());
        w.relay.grants.clear();

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: "personal-key", account: undefined },
        });
        yield* keepsWork(b);

        // Its own account's still joins it.
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: "personal-key", account: "account-personal" },
        });
      }),
    ),
);

it.effect("a project's header keeps out a login that may be another account's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest(inProject("personal-key", cloudflare())),
      );
      const b = yield* makeEnvironment(w, box);
      yield* linkBoth(a, b);
      yield* signIn(a, "opaque-personal");
      yield* settle(a, b);
      yield* unlinkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "opaque-work");
      yield* b.sync.drain;
      yield* linkBoth(a, b);
      // Refused, it asks for a newer one, and nothing says whose that is.
      yield* lapse(w, a);
      yield* syncInTurns(a, b);
      expect(yield* a.oauth.holdsToken(server())).toBe(false);
      expect((yield* projectOf(a)).cloudflare?.key).toBe("personal-key");
      expect(yield* b.oauth.holdsToken(server())).toBe(true);
    }),
  ),
);

it.effect.each(
  ["laptop", "box"].flatMap((first) =>
    [false, true].map((saved) => ({ first, saved, settings: saved ? "saved" : "test" })),
  ),
)(
  "a split keeps a project's header with its login: $first signed in first, $settings settings",
  ({ first, saved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const own = inProject("personal-key", cloudflare());
        const a = yield* makeEnvironment(
          w,
          laptop,
          saved ? layerSavedSettings : ServerSettings.layerTest(own),
        );
        if (saved) yield* a.settings.updateSettings(own);
        const b = yield* makeEnvironment(w, box);
        if (first === "laptop") yield* signIn(a, "personal");
        else yield* signIn(b, "work");
        yield* settle(a, b);
        yield* TestClock.adjust("1 minute");
        if (first === "laptop") yield* signIn(b, "work");
        else yield* signIn(a, "personal");
        yield* settle(a, b);
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);

        const [personal, work] =
          first === "laptop"
            ? ["cloudflare", "cloudflare-work"]
            : ["cloudflare-personal", "cloudflare"];
        expect(yield* projectOf(a)).toEqual({
          [personal!]: { key: "personal-key", account: "account-personal" },
          [work!]: { key: undefined, account: "account-work" },
        });
        for (const environment of [a, b]) {
          expect(yield* accountsOf(environment)).toEqual(
            [
              [personal, "account-personal"],
              [work, "account-work"],
            ].toSorted(),
          );
          // The header stays the project's.
          expect(Object.values(yield* keysOf(environment)).flat()).toEqual([]);
        }
        // One login each, the same on both, or they would spend each other's refresh tokens.
        for (const name of [personal, work]) {
          expect(yield* refreshTokenOf(a, name)).toBe(yield* refreshTokenOf(b, name));
        }
        expect(yield* refreshTokenOf(a, personal)).not.toBe(yield* refreshTokenOf(a, work));
      }),
    ),
);

it.effect(
  "a split doesn't switch the other account's server on for a project that had it off",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(inProject("personal-key", cloudflare(), false)),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(b, "work");
        yield* settle(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(a, "personal");
        yield* settle(a, b);
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: undefined, account: "account-work" },
          "cloudflare-personal": { key: "personal-key", account: "account-personal" },
        });
        const { settings } = resolveProjectSettings(yield* a.settings.getSettings, PROJECT);
        expect(Object.values(settings.mcpServers).map(({ enabled }) => enabled)).toEqual([
          false,
          false,
        ]);
      }),
    ),
);

it.effect("a project's server moved by a split replaces none the project has by that name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const own = inProject("personal-key", {
        ...cloudflare(),
        "cloudflare-personal": cloudflareKeyed(),
      });
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({
          ...own,
          projectSettingsOverrides: {
            [PROJECT]: {
              mcpServers: {
                cloudflare: cloudflareKeyed("personal-key"),
                "cloudflare-personal": cloudflareKeyed("second-key"),
              },
            },
          },
        }),
      );
      const b = yield* makeEnvironment(w, box);
      // The account already has its server, so the split moves its other login there.
      yield* signIn(a, "personal", server("cloudflare-personal"));
      // Left from a server that is gone: the header must not join it either.
      yield* signIn(a, "work", server("cloudflare-personal-2"));
      yield* signIn(b, "work");
      yield* settle(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* settle(a, b);
      yield* linkBoth(a, b);
      yield* syncInTurns(a, b);
      expect(yield* projectOf(a)).toEqual({
        cloudflare: { key: undefined, account: "account-work" },
        "cloudflare-personal": { key: "second-key", account: "account-personal" },
        "cloudflare-personal-3": { key: "personal-key", account: undefined },
      });
    }),
  ),
);

it.effect("a split adds no server by a name that is a project's own", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(w, laptop);
      const own = {
        cloudflare: cloudflareKeyed("work-key"),
        "cloudflare-work": cloudflareKeyed("second-key"),
      };
      const b = yield* makeEnvironment(
        w,
        box,
        ServerSettings.layerTest({
          mcpServers: cloudflare(),
          projectSettingsOverrides: { [PROJECT]: { mcpServers: own } },
        }),
      );
      const take = yield* takingFrom(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "other", server("cloudflare-work"));
      yield* signIn(b, "work");
      yield* b.sync.drain;
      expect(yield* take).toBe("stored");
      expect(yield* projectOf(b)).toEqual({
        cloudflare: { key: undefined, account: "account-personal" },
        "cloudflare-work": { key: "second-key", account: "account-other" },
        "cloudflare-work-2": { key: "work-key", account: "account-work" },
      });
    }),
  ),
);

it.effect.each([{ fails: "moving the project's server" }, { fails: "the other account's login" }])(
  "a split that fails at $fails leaves the project's server as it was",
  ({ fails }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest({ mcpServers: cloudflare() }),
        );
        const b = yield* makeEnvironment(
          w,
          box,
          ServerSettings.layerTest(inProject("personal-key", cloudflare())),
        );
        const take = yield* takingFrom(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* b.sync.drain;
        const state = Effect.all([
          Effect.map(b.settings.getSettings, ({ mcpServers, projectSettingsOverrides }) => ({
            mcpServers,
            projectSettingsOverrides,
          })),
          projectOf(b),
          refreshTokenOf(b),
        ]);
        const before = yield* state;
        const edited = inProject("edited-key").projectSettingsOverrides;
        const refuse = Effect.fail(
          new McpClientOAuth.McpClientOAuthError({ server: "cloudflare", detail: "Refused." }),
        );
        // The first import is the login that moves; the second takes its place.
        b.races.importGrant =
          fails === "the other account's login"
            ? Effect.sync(() => void (b.races.importGrant = refuse))
            : b.settings
                .updateSettings({ projectSettingsOverrides: edited })
                .pipe(Effect.orDie, Effect.asVoid);
        expect(yield* take).toBe("ignored");
        yield* b.sync.drain;
        const [after, project, token] = yield* state;
        expect(token).toBe(before[2]);
        if (fails === "the other account's login") {
          expect([after, project]).toEqual([before[0], before[1]]);
        } else {
          // The edit made meanwhile stays, with the login it had.
          expect(after).toEqual({ ...before[0], projectSettingsOverrides: edited });
          expect(project).toEqual({ cloudflare: { key: "edited-key", account: "account-work" } });
        }

        expect(yield* take).toBe("stored");
        const key = fails === "the other account's login" ? "personal-key" : "edited-key";
        expect(yield* projectOf(b)).toEqual({
          cloudflare: { key: undefined, account: "account-personal" },
          "cloudflare-work": { key, account: "account-work" },
        });
      }),
    ),
);

it.effect.each(
  ["has no such server", "has the server without a header"].flatMap((environment) =>
    [undefined, "personal-key", "work-key"].map((sent) => ({
      environment,
      sent,
      sends: sent ?? "no header",
    })),
  ),
)(
  "a project's header that never had a login takes one that fits: $sends, environment $environment",
  ({ environment, sent }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const listed = environment === "has the server without a header";
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(inProject("personal-key", listed ? cloudflare() : {})),
        );
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed(sent)));
        yield* a.sync.sync;
        yield* linkBoth(a, b);
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        // Another value for the same header is another account's.
        const account = sent === "work-key" ? undefined : "account-work";
        expect((yield* projectOf(a)).cloudflare).toEqual({ key: "personal-key", account });
        expect(yield* accountsOf(b)).toEqual([["cloudflare", "account-work"]]);
      }),
    ),
);

it.effect.each([
  { environment: "has no such server" },
  { environment: "has the server without a header" },
])(
  "a project's old login isn't replaced by one for another OAuth client: environment $environment",
  ({ environment }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const oauth = { clientId: "registered-by-hand" };
        const { transport, ...rest } = cloudflareKeyed();
        const own = { cloudflare: { ...rest, transport: { ...transport, oauth } } };
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest({ mcpServers: own }));
        const b = yield* makeEnvironment(
          w,
          box,
          ServerSettings.layerTest(inProject("personal-key")),
          "personal",
        );
        // Added while it runs, so nothing here has recorded the login yet.
        if (environment === "has the server without a header") {
          yield* b.settings.updateSettings({ mcpServers: own });
        }
        yield* signIn(a, "work", {
          name: "cloudflare",
          transport: { type: "http", url: SERVER_URL, headers: [], oauth },
        });
        yield* a.sync.drain;
        yield* b.store.saveSyncKey((yield* a.store.syncKey).key!, 0);
        const grant = Option.getOrThrow(yield* a.store.load(SERVER_KEY));
        expect(yield* b.sync.receive(grant)).toBe("ignored");
        // For the project's client, which is the one it was made with.
        expect(yield* projectOf(b)).toEqual({
          cloudflare: { key: "personal-key", account: "account-personal" },
        });
      }),
    ),
);

it.effect("a project's sign-in that completes while a login arrives isn't replaced", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({ mcpServers: cloudflare() }),
      );
      const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(inProject("personal-key")));
      const take = yield* takingFrom(a, b);
      b.races.importGrant = Effect.orDie(signIn(b, "work"));
      expect(yield* take).toBe("ignored");
      yield* b.sync.drain;
      expect(yield* projectOf(b)).toEqual({
        cloudflare: { key: "personal-key", account: "account-work" },
      });
      expect((yield* b.settings.getSettings).mcpServers).toEqual({});
    }),
  ),
);

it.effect.each([{ uses: "no project" }, { uses: "a project" }])(
  "a server signed out of and removed comes back with a newer sign-in unless $uses uses it",
  ({ uses }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const used = uses === "a project";
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(
            used ? inProject("personal-key", cloudflare()) : { mcpServers: cloudflare() },
          ),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        yield* a.oauth.signOut(server());
        yield* a.settings.updateSettings({ mcpServers: { cloudflare: null } });
        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: used
            ? { key: "personal-key", account: undefined }
            : { key: undefined, account: "account-work" },
        });
      }),
    ),
);

it.effect.each([
  { ends: "expires", refreshable: false },
  { ends: "is refused a refresh", refreshable: true },
])("an old login that $ends is kept until it can be recorded", ({ refreshable }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      w.issuer.refreshable = refreshable;
      const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(), "personal");
      const b = yield* makeEnvironment(w, box);
      w.issuer.refreshable = true;
      // Only now, so nothing but its end records it.
      yield* a.settings.updateSettings(keyed("personal-key"));
      const broken: Effect.Effect<void, McpLoginSyncStore.McpLoginSyncStoreError> = Effect.suspend(
        () => {
          a.races.saveLogin = broken;
          return Effect.fail(
            new McpLoginSyncStore.McpLoginSyncStoreError({
              operation: "save-login",
              cause: "full",
            }),
          );
        },
      );
      a.races.saveLogin = broken;
      if (refreshable) w.issuer.live.delete((yield* refreshTokenOf(a))!);
      else yield* TestClock.adjust("2 hours");
      expect(yield* refresh(a)).toBeUndefined();
      expect(yield* a.oauth.storesGrant(server())).toBe(true);

      a.races.saveLogin = Effect.void;
      yield* lapse(w, a);
      expect(yield* a.oauth.storesGrant(server())).toBe(false);
      yield* linkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* syncInTurns(a, b);
      expect(yield* accountsOf(a)).toEqual([["cloudflare", undefined]]);
      expect(yield* keysOf(a)).toEqual({ cloudflare: ["personal-key"] });
      yield* keepsWork(b);
    }),
  ),
);

const REFERENCE = "${PERSONAL_KEY}";
/** Neither is marked secret. */
const plainHeaders = [
  { header: "a reference", value: REFERENCE },
  { header: "a fixed value", value: "personal-key" },
];

/** A plain header on the environment's `cloudflare`, or on a project's own beside it. */
const plainOn = (on: string, value: string, extra: { readonly shareLogin?: boolean } = {}) =>
  on === "a project's server"
    ? {
        mcpServers: cloudflare(extra),
        projectSettingsOverrides: {
          [PROJECT]: { mcpServers: { cloudflare: cloudflarePlain(value) } },
        },
      }
    : { mcpServers: { cloudflare: cloudflarePlain(value, extra) } };
const places = ["a project's server", "the environment's server"];

it.effect.each(
  places.flatMap((on) =>
    plainHeaders.flatMap((header) =>
      ["refused", "expired", "signed out"].map((ended) => ({ on, ...header, ended })),
    ),
  ),
)(
  "a header not marked secret gets no other account's login: $header on $on, login $ended",
  ({ on, value, ended }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        w.issuer.refreshable = ended !== "expired";
        // Not shared until the login ended, so nothing says whose it was.
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(plainOn(on, value, { shareLogin: false })),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        w.issuer.refreshable = true;
        if (ended === "signed out") yield* a.oauth.signOut(server());
        else yield* lapse(w, a);
        const { mcpServers } = plainOn(on, value, { shareLogin: true });
        yield* a.settings.updateSettings({ mcpServers });

        yield* linkBoth(a, b);
        for (const _ of ["first", "newer"]) {
          yield* TestClock.adjust("1 minute");
          yield* signIn(b, "work");
          yield* syncInTurns(a, b);
          expect(yield* projectOf(a)).toEqual({ cloudflare: { key: value, account: undefined } });
          yield* keepsWork(b);
        }
      }),
    ),
);

it.effect.each(
  places.flatMap((on) => ["refused", "expired", "signed out"].map((ended) => ({ on, ended }))),
)(
  "a header not marked secret waits for its own account once a shared login ended: $on, $ended",
  ({ on, ended }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        w.issuer.refreshable = ended !== "expired";
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(plainOn(on, REFERENCE)),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(a, "personal");
        yield* a.sync.drain;
        w.issuer.refreshable = true;
        if (ended === "signed out") yield* a.oauth.signOut(server());
        else yield* lapse(w, a);
        w.relay.grants.clear();

        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: REFERENCE, account: undefined },
        });
        yield* keepsWork(b);

        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "personal");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: REFERENCE, account: "account-personal" },
        });
      }),
    ),
);

it.effect.each(places.map((on) => ({ on })))(
  "a header not marked secret keeps out a login that may be another account's: $on",
  ({ on }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(plainOn(on, REFERENCE)),
        );
        const b = yield* makeEnvironment(w, box);
        yield* linkBoth(a, b);
        yield* signIn(a, "opaque-personal");
        yield* settle(a, b);
        yield* unlinkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "opaque-work");
        yield* b.sync.drain;
        yield* linkBoth(a, b);
        // Refused, it asks for a newer one, and nothing says whose that is.
        yield* lapse(w, a);
        yield* syncInTurns(a, b);
        expect(yield* a.oauth.holdsToken(server())).toBe(false);
        expect((yield* projectOf(a)).cloudflare?.key).toBe(REFERENCE);
        expect(yield* b.oauth.holdsToken(server())).toBe(true);
      }),
    ),
);

it.effect.each(
  places.flatMap((on) =>
    ["laptop", "box"].flatMap((first) => [
      { on, first, header: "a reference", value: REFERENCE, settings: "saved" },
      { on, first, header: "a fixed value", value: "personal-key", settings: "test" },
    ]),
  ),
)(
  "a split keeps $header not marked secret with its login: $on, $first signed in first, $settings settings",
  ({ on, first, value, settings }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const own = plainOn(on, value);
        const saved = settings === "saved";
        const a = yield* makeEnvironment(
          w,
          laptop,
          saved ? layerSavedSettings : ServerSettings.layerTest(own),
        );
        if (saved) yield* a.settings.updateSettings(own);
        const b = yield* makeEnvironment(w, box);
        if (first === "laptop") yield* signIn(a, "personal");
        else yield* signIn(b, "work");
        yield* settle(a, b);
        yield* TestClock.adjust("1 minute");
        if (first === "laptop") yield* signIn(b, "work");
        else yield* signIn(a, "personal");
        yield* settle(a, b);
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);

        const [personal, work] =
          first === "laptop"
            ? ["cloudflare", "cloudflare-work"]
            : ["cloudflare-personal", "cloudflare"];
        expect(yield* projectOf(a)).toEqual({
          [personal!]: { key: value, account: "account-personal" },
          [work!]: { key: undefined, account: "account-work" },
        });
        // It never leaves, and each login is there once.
        expect(yield* projectOf(b)).toEqual({
          [personal!]: { key: undefined, account: "account-personal" },
          [work!]: { key: undefined, account: "account-work" },
        });
        for (const name of [personal, work]) {
          expect(yield* refreshTokenOf(a, name)).toBe(yield* refreshTokenOf(b, name));
        }
      }),
    ),
);

it.effect.each([
  { newer: "the login that moves", has: "no such header", kept: REFERENCE },
  { newer: "the login already there", has: "no such header", kept: REFERENCE },
  { newer: "the login that moves", has: "its own", kept: "own-key" },
  { newer: "the login already there", has: "its own", kept: "own-key" },
])(
  "a split moves a header not marked secret to its account's server: newer is $newer, which has $has",
  ({ newer, has, kept }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest({
            mcpServers: {
              cloudflare: cloudflarePlain(REFERENCE),
              "cloudflare-personal": has === "its own" ? cloudflarePlain(kept) : cloudflareKeyed(),
            },
          }),
        );
        const b = yield* makeEnvironment(w, box);
        yield* signIn(b, "work");
        yield* settle(a, b);
        const names = ["cloudflare-personal", "cloudflare"];
        for (const name of newer === "the login that moves" ? names : names.toReversed()) {
          yield* TestClock.adjust("1 minute");
          yield* signIn(a, "personal", server(name));
          yield* settle(a, b);
        }
        yield* linkBoth(a, b);
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: undefined, account: "account-work" },
          "cloudflare-personal": { key: kept, account: "account-personal" },
        });
      }),
    ),
);

it.effect("a split doesn't bring back a header removed on its account's server", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({
          mcpServers: {
            cloudflare: cloudflarePlain(REFERENCE),
            "cloudflare-personal": cloudflareKeyed("old-key"),
          },
        }),
      );
      const b = yield* makeEnvironment(w, box);
      yield* signIn(b, "work");
      yield* settle(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal", server("cloudflare-personal"));
      yield* settle(a, b);
      yield* a.settings.updateSettings({
        mcpServers: { "cloudflare-personal": cloudflareKeyed() },
      });
      yield* TestClock.adjust("1 minute");
      yield* signIn(a, "personal");
      yield* settle(a, b);
      yield* linkBoth(a, b);
      yield* syncInTurns(a, b);
      expect(yield* projectOf(a)).toEqual({
        cloudflare: { key: undefined, account: "account-work" },
        "cloudflare-personal": { key: undefined, account: "account-personal" },
      });
    }),
  ),
);

it.effect("a split gives a header not marked secret to no server of the other account", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({
          mcpServers: {
            cloudflare: cloudflarePlain(REFERENCE),
            "cloudflare-work": cloudflareKeyed(),
          },
        }),
      );
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, "work", server("cloudflare-work"));
      yield* signIn(a, "personal");
      yield* settle(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* settle(a, b);
      yield* linkBoth(a, b);
      yield* syncInTurns(a, b);
      expect(yield* projectOf(a)).toEqual({
        cloudflare: { key: REFERENCE, account: "account-personal" },
        "cloudflare-work": { key: undefined, account: "account-work" },
      });
    }),
  ),
);

it.effect("a header not marked secret stays apart once the secret one beside it is removed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world;
      const plain = cloudflarePlain(REFERENCE);
      const secret = { name: "X-Secret", value: "personal-secret", sensitive: true };
      const headers = [...plain.transport.headers, secret];
      const both = { ...plain, transport: { ...plain.transport, headers } };
      const a = yield* makeEnvironment(
        w,
        laptop,
        ServerSettings.layerTest({ mcpServers: { cloudflare: both } }),
      );
      const b = yield* makeEnvironment(w, box);
      yield* signIn(a, "personal");
      yield* a.sync.drain;
      yield* lapse(w, a);
      yield* a.settings.updateSettings({ mcpServers: { cloudflare: plain } });
      yield* linkBoth(a, b);
      yield* TestClock.adjust("1 minute");
      yield* signIn(b, "work");
      yield* syncInTurns(a, b);
      const { cloudflare: own, ...others } = yield* projectOf(a);
      expect(own?.key).toBe(REFERENCE);
      expect(own?.account).not.toBe("account-work");
      expect(Object.values(others).map(({ key }) => key)).toEqual(
        Object.values(others).map(() => undefined),
      );
    }),
  ),
);

it.effect.each(
  places.flatMap((on) => [
    { on, header: "a reference", value: REFERENCE, sent: undefined, sends: "no header" },
    { on, header: "a fixed value", value: "personal-key", sent: undefined, sends: "no header" },
    // Only secrets are compared.
    { on, header: "a reference", value: REFERENCE, sent: "work-key", sends: "work-key" },
  ]),
)(
  "$header not marked secret on $on that never had a login takes one, sent with $sends",
  ({ on, value, sent }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const a = yield* makeEnvironment(w, laptop, ServerSettings.layerTest(plainOn(on, value)));
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest(keyed(sent)));
        yield* a.sync.sync;
        yield* linkBoth(a, b);
        yield* signIn(b, "work");
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: value, account: "account-work" },
        });
        expect(yield* projectOf(b)).toEqual({ cloudflare: { key: sent, account: "account-work" } });
      }),
    ),
);

it.effect.each([{ from: "this build" }, { from: "an older build" }])(
  "a project's working login isn't replaced by one for the environment's OAuth client: from $from",
  ({ from }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world;
        const oauth = { clientId: "registered-by-hand" };
        const { transport, ...rest } = cloudflareKeyed();
        const listed = { cloudflare: { ...rest, transport: { ...transport, oauth } } };
        const target: ResolvedMcpServer = {
          name: "cloudflare",
          transport: { type: "http", url: SERVER_URL, headers: [], oauth },
        };
        const a = yield* makeEnvironment(
          w,
          laptop,
          ServerSettings.layerTest(inProject(undefined, listed)),
          from === "an older build" ? "personal" : undefined,
        );
        const b = yield* makeEnvironment(w, box, ServerSettings.layerTest({ mcpServers: listed }));
        if (from === "this build") yield* signIn(a, "personal");
        yield* a.sync.drain;
        yield* linkBoth(a, b);
        yield* TestClock.adjust("1 minute");
        yield* signIn(b, "work", target);
        yield* syncInTurns(a, b);
        expect(yield* projectOf(a)).toEqual({
          cloudflare: { key: undefined, account: "account-personal" },
        });
        expect(yield* refresh(a)).toBeDefined();

        // Once it ends there is nothing left to keep.
        yield* lapse(w, a);
        yield* syncInTurns(a, b);
        const held = yield* a.oauth.exportGrant(target);
        expect(held && accountIdentity(held).accountId).toBe("account-work");
      }),
    ),
);
