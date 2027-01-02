import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeClientScopes,
  type AuthClientMetadata,
  connectDeviceVerificationCode,
} from "@t3tools/contracts/auth";
import { connectApprovalCode, connectApprovalCommitment } from "@t3tools/shared/e2eeTunnel";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as TlsIdentity from "../e2ee/TlsIdentity.ts";
import { markTunnelConnection } from "../e2ee/tunnelConnections.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const TEST_SERVER_PORT = 13_773;
const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
        port: TEST_SERVER_PORT,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const layerEnvironmentAuth = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

const makeCookieRequest = (
  cookieName: string,
  sessionToken: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: {},
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const makeBearerRequest = (
  token: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {},
    headers: {
      authorization: `Bearer ${token}`,
    },
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

/** A request with a fresh DPoP proof, inside a tunnel opened with `tunnelKey` if given. */
const makeTunnelRequest = Effect.fnUntraced(function* (
  key: ReturnType<typeof makeDpopKey>,
  token: string,
  tunnelKey?: string,
) {
  const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
  const socket = {};
  markTunnelConnection(socket, {
    clientIpAddress: undefined,
    localPort: TEST_SERVER_PORT,
    direct: false,
    tailscalePeer: false,
    ...(tunnelKey ? { tunnelKey } : {}),
  });
  const host = `127.0.0.1:${TEST_SERVER_PORT}`;
  return {
    cookies: {},
    method: "GET",
    url: "/api/auth/session",
    source: { socket },
    headers: {
      host,
      authorization: `DPoP ${token}`,
      dpop: key.sign({ method: "GET", url: `http://${host}/api/auth/session`, token, iat }),
    },
  } as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];
});

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth.layer",
  (it) => {
    it.effect("exchanges the reusable dev token for a local scoped OAuth session", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );

        expect(exchanged.access_token).not.toBe(token);
        expect(exchanged.scope).toBe("orchestration:read");
        const dpop = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: "test-proof-key" },
        );
        expect(dpop.access_token).not.toBe(token);
        expect(dpop.access_token).not.toBe(exchanged.access_token);
        expect(dpop.token_type).toBe("DPoP");
        expect(dpop.scope).toBe("orchestration:read");

        const secondBearer = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(exchanged.access_token),
        );
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(secondBearer.access_token),
        );
        expect(firstSession.subject).toBe("reusable-dev-token-child");
        expect(secondSession.subject).toBe("reusable-dev-token-child");
        expect((yield* sessions.verify(token)).subject).toBe("reusable-dev-token");
        const before = yield* serverAuth.listClientSessions(firstSession.sessionId);
        const denied = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, ["review:write"], requestMetadata)
          .pipe(Effect.flip);
        expect(denied._tag).toBe("ServerAuthScopeNotGrantedError");
        const empty = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, [], requestMetadata)
          .pipe(Effect.flip);
        expect(empty._tag).toBe("ServerAuthScopeNotGrantedError");
        expect(yield* serverAuth.listClientSessions(firstSession.sessionId)).toEqual(before);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("prefers a bearer token over a stale legacy cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const bearer = yield* serverAuth.issueSession();
        const verified = yield* serverAuth.authenticateHttpRequest({
          cookies: { [sessions.legacyCookieName ?? "t3_session"]: "stale" },
          headers: { authorization: `Bearer ${bearer.token}` },
        } as never);

        expect(verified.sessionId).toBe(bearer.sessionId);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect(
      "holds an untrusted T3 Connect device until it is approved, and revocation cuts it off",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const deviceKey = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
          const admin = yield* serverAuth.issueSession({ label: "Owner" });
          const exchange = (credential: string) =>
            serverAuth.exchangeBootstrapCredentialForAccessToken(
              credential,
              undefined,
              requestMetadata,
              { proofKeyThumbprint: deviceKey },
            );

          // Relay mints can arrive together; they must share one request and one code.
          const mint = serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          const [requested, concurrent] = yield* Effect.all([mint, mint], {
            concurrency: "unbounded",
          });
          expect(concurrent.credential).toBe(requested.credential);
          expect((yield* exchange(requested.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthConnectApprovalPendingError",
          );
          const [request] = (yield* serverAuth.listPairingLinks()).filter(
            (link) => link.connectDeviceRequest !== undefined,
          );
          expect(request?.connectDeviceRequest).toEqual({
            verificationCode: connectDeviceVerificationCode(deviceKey),
            hostKeyUnverified: true,
            client: requestMetadata,
          });
          // A retry through the relay keeps the one request the approver is looking at.
          const retried = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect(retried.credential).toBe(requested.credential);

          expect(yield* serverAuth.approveConnectDevice(request!.id)).toBe(true);
          // A stale prompt on another client must not report denying an approved device.
          expect(yield* serverAuth.revokePairingLink(request!.id)).toBe(false);
          expect(
            (yield* serverAuth.listPairingLinks()).some((link) => link.connectDeviceRequest),
          ).toBe(false);
          yield* exchange(requested.credential);
          expect(
            (yield* serverAuth.listConnectDevices()).map((device) => device.proofKeyThumbprint),
          ).toEqual([deviceKey]);

          const refreshed = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          yield* exchange(refreshed.credential);

          const deviceSessions = () =>
            serverAuth
              .listClientSessions(admin.sessionId)
              .pipe(
                Effect.map((sessions) =>
                  sessions.filter(
                    (session) => session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
                  ),
                ),
              );
          // A credential minted before revocation must not let the device back in afterwards.
          const unspent = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          const [oldestDeviceSession, newestDeviceSession] = yield* deviceSessions();
          expect(newestDeviceSession).toBeDefined();
          // Authorized clients lists T3 Connect sessions under this name.
          expect(newestDeviceSession?.client.label).toBe("T3 Connect");
          // Revoking any one of the device's sessions ends all of them and its trust.
          expect(
            yield* serverAuth.revokeClientSession(admin.sessionId, oldestDeviceSession!.sessionId),
          ).toBe(true);
          expect(yield* deviceSessions()).toEqual([]);
          expect(yield* serverAuth.listConnectDevices()).toEqual([]);
          expect((yield* exchange(unspent.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
          expect(yield* serverAuth.listConnectDevices()).toEqual([]);
          const afterRevoke = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect((yield* exchange(afterRevoke.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthConnectApprovalPendingError",
          );
          // Deny sticks: retries get the dead request back instead of a fresh prompt.
          const [denied] = (yield* serverAuth.listPairingLinks()).filter(
            (link) => link.connectDeviceRequest !== undefined,
          );
          expect(yield* serverAuth.revokePairingLink(denied!.id)).toBe(true);
          const afterDeny = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect(afterDeny.credential).toBe(afterRevoke.credential);
          expect((yield* exchange(afterDeny.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
          expect(
            (yield* serverAuth.listPairingLinks()).some((link) => link.connectDeviceRequest),
          ).toBe(false);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("lists each T3 Connect client under the name it sent", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const names = ["T3 Code Desktop", "T3 Code Web"];
        for (const label of names) {
          const { thumbprint: proofKeyThumbprint } = makeDpopKey();
          const { credential } = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint,
            requireApproval: false,
          });
          yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            { ...requestMetadata, label },
            { proofKeyThumbprint },
          );
        }

        const listed = (yield* serverAuth.listClientSessions(admin.sessionId))
          .filter((session) => session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT)
          .map((session) => session.client.label);
        expect(listed.toSorted()).toEqual(names);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "spreads T3 Connect lifetimes over devices, and keeps a device's newest login last",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const lifetime = ({ thumbprint: proofKeyThumbprint }: ReturnType<typeof makeDpopKey>) =>
            serverAuth.issueConnectCredential({ proofKeyThumbprint, requireApproval: false }).pipe(
              Effect.flatMap(({ credential }) =>
                serverAuth.exchangeBootstrapCredentialForAccessToken(
                  credential,
                  undefined,
                  requestMetadata,
                  { proofKeyThumbprint },
                ),
              ),
              Effect.map((login) => login.expires_in),
            );
          const devices = Array.from({ length: 20 }, makeDpopKey);
          const first = yield* Effect.forEach(devices, lifetime);
          expect(Math.min(...first)).toBeGreaterThanOrEqual(50 * 60);
          expect(Math.max(...first)).toBeLessThanOrEqual(60 * 60);
          expect(new Set(first).size).toBeGreaterThan(10);
          // A shorter second login would close the device's socket while its app counts on the first.
          expect(yield* Effect.forEach(devices, lifetime)).toEqual(first);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("renews a pairing-link DPoP session in place while its device keeps using it", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const key = makeDpopKey();
        const other = makeDpopKey();
        const pair = (proofKeyThumbprint?: string) =>
          serverAuth
            .issuePairingCredential({ scopes: ["orchestration:read"] })
            .pipe(
              Effect.flatMap((pairing) =>
                serverAuth.exchangeBootstrapCredentialForAccessToken(
                  pairing.credential,
                  undefined,
                  requestMetadata,
                  proofKeyThumbprint ? { proofKeyThumbprint } : undefined,
                ),
              ),
            );
        const sessionExpiry = (sessionId: string) =>
          serverAuth
            .listClientSessions(admin.sessionId)
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((session) => session.sessionId === sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );

        const paired = yield* pair(key.thumbprint);
        expect(paired.expires_in).toBe(60 * 60);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        const pairedAt = (yield* DateTime.now).epochMilliseconds;
        // Listed for the whole renewal window, so an idle device can still be revoked.
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 30 * 24 * 60 * 60 * 1000);

        yield* TestClock.adjust("20 days");
        const replay = new EnvironmentAuth.ServerAuthInvalidCredentialError({
          dpopFailureReason: "replay",
        });
        const rejected = yield* serverAuth
          .renewAccessToken(paired.access_token, key.thumbprint, Effect.fail(replay))
          .pipe(Effect.flip);
        expect(rejected).toBe(replay);
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 30 * 24 * 60 * 60 * 1000);

        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect(renewed.scope).toBe("orchestration:read");
        const verified = yield* sessions.verify(renewed.access_token);
        expect(verified.sessionId).toBe(sessionId);
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 50 * 24 * 60 * 60 * 1000);

        const refused = (token: string, thumbprint: string) =>
          serverAuth
            .renewAccessToken(
              token,
              thumbprint,
              Effect.die("Invalid credentials cannot consume a proof."),
            )
            .pipe(Effect.flip);
        const wrongKey = yield* refused(renewed.access_token, other.thumbprint);
        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
        expect(wrongKey).not.toHaveProperty("credentialFailureReason");
        // Bearer and T3 Connect sessions keep their fixed lifetimes, so unlinking still cuts off.
        const bearer = yield* pair();
        const nonRenewableBearer = yield* refused(bearer.access_token, key.thumbprint);
        expect(nonRenewableBearer._tag).toBe("ServerAuthInvalidCredentialError");
        expect(nonRenewableBearer).not.toHaveProperty("credentialFailureReason");
        const connect = yield* serverAuth.issueConnectCredential({
          proofKeyThumbprint: key.thumbprint,
          requireApproval: false,
        });
        const connected = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          connect.credential,
          undefined,
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const nonRenewableConnect = yield* refused(connected.access_token, key.thumbprint);
        expect(nonRenewableConnect._tag).toBe("ServerAuthInvalidCredentialError");
        expect(nonRenewableConnect).not.toHaveProperty("credentialFailureReason");

        // Inside the renewed window, so only the revocation can refuse it.
        expect(yield* serverAuth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        expect(yield* refused(renewed.access_token, key.thumbprint)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_revoked",
        });

        // Idle past the window, the device pairs again.
        const idle = yield* pair(key.thumbprint);
        yield* TestClock.adjust("31 days");
        expect(yield* refused(idle.access_token, key.thumbprint)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_expired",
        });
        expect(
          yield* serverAuth
            .authenticateHttpRequest(makeBearerRequest(bearer.access_token))
            .pipe(Effect.flip),
        ).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_expired",
        });
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect(
      "a session made in a device's tunnel works only there, and an older one joins it",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const key = makeDpopKey();
          const through = (token: string, tunnelKey?: string) =>
            makeTunnelRequest(key, token, tunnelKey).pipe(
              Effect.flatMap(serverAuth.authenticateHttpRequest),
              Effect.map((session) => session.sessionId),
            );
          const pair = Effect.fnUntraced(function* (tunnelKey?: string) {
            const pairing = yield* serverAuth.issuePairingCredential({
              scopes: ["orchestration:read"],
            });
            const paired = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
              pairing.credential,
              undefined,
              requestMetadata,
              { proofKeyThumbprint: key.thumbprint, ...(tunnelKey ? { tunnelKey } : {}) },
            );
            return paired.access_token;
          });
          const renew = (token: string, tunnelKey?: string) =>
            serverAuth.renewAccessToken(token, key.thumbprint, Effect.void, tunnelKey);

          const bound = yield* pair("device");
          const sessionId = yield* through(bound, "device");
          yield* through(bound, "other").pipe(Effect.flip);
          yield* through(bound).pipe(Effect.flip);
          yield* renew(bound, "other").pipe(Effect.flip);
          yield* renew(bound).pipe(Effect.flip);
          expect(yield* through((yield* renew(bound, "device")).access_token, "device")).toBe(
            sessionId,
          );

          // Paired before the app had a tunnel key: renewing with one binds every token it has.
          const older = yield* pair();
          const olderSession = yield* through(older);
          yield* renew(older, "device");
          expect(yield* through(older, "device")).toBe(olderSession);
          yield* through(older).pipe(Effect.flip);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("asks again about an approved T3 Connect device whose tunnel key changed", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const mint = (requireApproval = true) =>
          serverAuth.issueConnectCredential({
            proofKeyThumbprint: key.thumbprint,
            requireApproval,
          });
        const exchange = (credential: string, tunnelKey: string | undefined) =>
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint, ...(tunnelKey ? { tunnelKey } : {}) },
          );
        const signIn = (tunnelKey: string | undefined, ask = true) =>
          Effect.flatMap(mint(ask), ({ credential }) => exchange(credential, tunnelKey));
        const waits = (tunnelKey: string | undefined) =>
          signIn(tunnelKey).pipe(
            Effect.flip,
            Effect.map((error) => expect(error._tag).toBe("ServerAuthConnectApprovalPendingError")),
          );
        const approve = Effect.gen(function* () {
          const [request] = (yield* serverAuth.listPairingLinks()).filter(
            (link) => link.connectDeviceRequest !== undefined,
          );
          expect(yield* serverAuth.approveConnectDevice(request!.id)).toBe(true);
        });

        // Trusted before it had a tunnel key, so the first one it proves is linked to it.
        yield* signIn(undefined, false);
        yield* signIn("device");
        yield* signIn("device");

        const unspent = yield* mint();
        yield* waits("other");
        expect(yield* serverAuth.listConnectDevices()).toEqual([]);
        // Or spending it would trust the DPoP key again, and let "other" in without approval.
        yield* exchange(unspent.credential, "device").pipe(Effect.flip);
        yield* waits("other");
        // The request is for "other": the key it replaced can't be let in by approving it.
        const swapped = yield* signIn("device").pipe(Effect.flip);
        expect(swapped._tag).toBe("ServerAuthInvalidCredentialError");
        yield* approve;
        const { access_token } = yield* signIn("other");

        // Revoking the device by its DPoP key reaches the sessions its tunnel key protects.
        const use = makeTunnelRequest(key, access_token, "other").pipe(
          Effect.flatMap(serverAuth.authenticateHttpRequest),
        );
        yield* use;
        yield* serverAuth.revokeConnectDevice(key.thumbprint);
        expect(yield* Effect.flip(use)).toMatchObject({
          credentialFailureReason: "session_revoked",
        });

        // Without approval a changed key proves nothing, so an app that lost its key still gets in.
        yield* signIn("device", false);
        yield* signIn("other", false);
        yield* signIn(undefined, false);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("a pairing code bound to a device key pairs only that device, renewably", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const key = makeDpopKey();
        const other = makeDpopKey();
        const pairing = yield* serverAuth.issuePairingCredential({}, key.thumbprint);
        const redeem = (thumbprint?: string) =>
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            pairing.credential,
            undefined,
            requestMetadata,
            thumbprint ? { proofKeyThumbprint: thumbprint } : undefined,
          );

        // A code read off the network is useless without the device's key.
        expect((yield* Effect.flip(redeem(other.thumbprint)))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        expect((yield* Effect.flip(redeem()))._tag).toBe("ServerAuthInvalidCredentialError");
        const paired = yield* redeem(key.thumbprint);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        expect(
          (yield* serverAuth.listClientSessions(admin.sessionId)).some(
            (session) => session.sessionId === sessionId,
          ),
        ).toBe(true);
        yield* TestClock.adjust("2 hours");
        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect((yield* sessions.verify(renewed.access_token)).sessionId).toBe(sessionId);

        expect(yield* serverAuth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        const refused = yield* serverAuth
          .renewAccessToken(renewed.access_token, key.thumbprint, Effect.void)
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("renews a peer link's session while it is used, and no other MCP client's", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const day = 24 * 60 * 60 * 1000;
        const issue = (peerLink: boolean) =>
          serverAuth.issueMcpClientSession({
            label: peerLink ? "T3 Code · A" : "ChatGPT",
            access: "auto",
            peerLink,
            client: requestMetadata,
          });
        const use = (session: { readonly token: string }) =>
          serverAuth.authenticateMcpClient(makeBearerRequest(session.token)).pipe(
            Effect.map((client) => client.linkExpiresAt?.epochMilliseconds ?? null),
            Effect.catchTags({
              ServerAuthInvalidCredentialError: () => Effect.succeed("refused" as const),
            }),
          );
        const listedExpiry = (session: { readonly sessionId: string }) =>
          serverAuth
            .listSessions()
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((listed) => listed.sessionId === session.sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );
        const issuedAt = (yield* DateTime.now).epochMilliseconds;
        const used = yield* issue(true);
        const idle = yield* issue(true);
        const revoked = yield* issue(true);
        const outside = yield* issue(false);

        // Within a day of its full lifetime, a call leaves the session row alone.
        yield* TestClock.adjust("12 hours");
        expect(yield* use(used)).toBe(issuedAt + 30 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 30 * day);

        yield* TestClock.adjust("468 hours");
        expect(yield* use(used)).toBe(issuedAt + 50 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 50 * day);
        expect(yield* use(outside)).toBeNull();
        expect(yield* listedExpiry(outside)).toBe(issuedAt + 30 * day);
        expect(yield* serverAuth.revokeSession(revoked.sessionId)).toBe(true);
        expect(yield* use(revoked)).toBe("refused");

        // Day 40: past the token's own 30 days, so only the renewal keeps the used link.
        yield* TestClock.adjust("20 days");
        expect(yield* use(used)).toBe(issuedAt + 70 * day);
        expect(yield* use(idle)).toBe("refused");
        expect(yield* use(outside)).toBe("refused");
        expect(yield* use(revoked)).toBe("refused");
        expect(yield* listedExpiry(idle)).toBeUndefined();
        expect(yield* listedExpiry(revoked)).toBeUndefined();

        // Renewed links still end 30 days after their last use.
        yield* TestClock.adjust("30 days");
        expect(yield* use(used)).toBe("refused");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("preserves pairing grants after rejecting scopes they do not grant", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });

        const error = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["access:write"],
            requestMetadata,
          )
          .pipe(Effect.flip);

        expect(error._tag).toBe("ServerAuthScopeNotGrantedError");
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).toContain(
          pairingCredential.id,
        );
        expect(yield* serverAuth.listSessions()).toEqual([]);

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).not.toContain(
          pairingCredential.id,
        );
        const reused = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["orchestration:read"],
            requestMetadata,
          )
          .pipe(Effect.flip);
        expect(reused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect.each([
      { label: "omits scope", requestedScopes: undefined },
      {
        label: "requests unsupported permissions alongside a granted one",
        requestedScopes: ["orchestration:read", "access:write"] as const,
      },
    ])("inherits a constrained pairing grant when token exchange $label", ({ requestedScopes }) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          requestedScopes,
          requestMetadata,
        );

        expect(token.scope).toBe("orchestration:read");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "preserves a rejected MCP pairing code for exactly one concurrent lower-access retry",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const pairing = yield* serverAuth.issuePairingCredential({
            scopes: ["orchestration:read"],
          });

          const rejected = yield* Effect.flip(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "full-access"),
          );
          expect(rejected).toMatchObject({
            _tag: "ServerAuthMcpApprovalCodeError",
            reason: "insufficient_scope",
          });

          const retry = Effect.result(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "read-only"),
          );
          const results = yield* Effect.all([retry, retry], { concurrency: "unbounded" });

          expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
          expect(results.filter((result) => result._tag === "Failure")).toMatchObject([
            { failure: { _tag: "ServerAuthMcpApprovalCodeError", reason: "unknown_or_used" } },
          ]);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("spends peer-link pairing codes only for the chosen link access", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairing = yield* serverAuth.issuePairingCredential({
          access: "approval-required",
          purpose: "peer-link",
        });
        expect(pairing.purpose).toBe("peer-link");

        const ordinarySession = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(pairing.credential, undefined, requestMetadata)
          .pipe(Effect.flip);
        expect(ordinarySession._tag).toBe("ServerAuthInvalidCredentialError");

        for (const input of [
          { access: "approval-required", peerLink: false },
          { access: "auto", peerLink: true },
        ] as const) {
          const rejected = yield* serverAuth
            .consumeMcpApprovalCode(pairing.credential, input.access, input.peerLink)
            .pipe(Effect.flip);
          expect(rejected._tag).toBe("ServerAuthMcpApprovalCodeError");
        }

        expect(
          yield* serverAuth.consumeMcpApprovalCode(pairing.credential, "approval-required", true),
        ).toBe("approval-required");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("narrows seeded desktop grants to the requested scopes", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("rotates desktop bearer sessions without accumulating authorized clients", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const browser = yield* serverAuth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const browserSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, browser.sessionToken),
        );
        const staleSessions = yield* Effect.forEach([1, 2, 3], () =>
          sessions.issue({ subject: "desktop-bootstrap", method: "bearer-access-token" }),
        );
        const pairing = yield* serverAuth.issuePairingCredential();
        const paired = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairing.credential,
          undefined,
          { ...requestMetadata, label: "T3 Code Desktop" },
        );
        const first = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(first.access_token),
        );
        const second = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );

        const active = yield* serverAuth.listSessions();
        const firstError = yield* serverAuth
          .authenticateHttpRequest(makeBearerRequest(first.access_token))
          .pipe(Effect.flip);
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(second.access_token),
        );

        expect(active).toHaveLength(3);
        expect(active.map((entry) => entry.sessionId)).toContain(browserSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).toContain(secondSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).not.toContain(firstSession.sessionId);
        expect(firstError._tag).toBe("ServerAuthInvalidCredentialError");
        for (const stale of staleSessions) {
          const error = yield* sessions.verify(stale.token).pipe(Effect.flip);
          expect(error._tag).toBe("SessionTokenRevokedError");
        }
        const pairedSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(paired.access_token),
        );
        expect(pairedSession.subject).toBe("one-time-token");
        expect(active.map((entry) => entry.sessionId)).toContain(pairedSession.sessionId);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
        ),
      ),
    );

    it.effect("issues startup pairing URLs that bootstrap administrative sessions", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
        const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
        const listedPairingLinks = yield* serverAuth.listPairingLinks();
        expect(token).toBeTruthy();
        expect(
          listedPairingLinks.some(
            (pairingLink) => pairingLink.subject === "administrative-bootstrap",
          ),
        ).toBe(false);

        const exchanged = yield* serverAuth.createBrowserSession(token ?? "", requestMetadata);
        const verified = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
        );

        expect(verified.scopes).toEqual(AuthAdministrativeClientScopes);
        expect(verified.subject).toBe("administrative-bootstrap");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "lists pairing links and revokes other sessions while keeping the administrative session",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;

          const administrativeExchange = yield* serverAuth.createBrowserSession(
            "desktop-bootstrap-token",
            requestMetadata,
          );
          const administrativeSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, administrativeExchange.sessionToken),
          );
          const pairingCredential = yield* serverAuth.issuePairingCredential({
            label: "Julius iPhone",
          });
          const listedPairingLinks = yield* serverAuth.listPairingLinks();
          const clientExchange = yield* serverAuth.createBrowserSession(
            pairingCredential.credential,
            {
              ...requestMetadata,
              deviceType: "mobile",
              os: "iOS",
              browser: "Safari",
              ipAddress: "192.168.1.88",
            },
          );
          const clientSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, clientExchange.sessionToken),
          );
          const clientsBeforeRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          const unspentCode = yield* serverAuth.issuePairingCredential({ label: "unspent" });
          const unspentApproval = yield* serverAuth.issuePairingCredential({
            access: "read-only",
          });
          const revokedCount = yield* serverAuth.revokeOtherClientSessions(
            administrativeSession.sessionId,
          );
          const clientsAfterRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          expect(
            (yield* serverAuth
              .createBrowserSession(unspentCode.credential, requestMetadata)
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");
          expect(
            (yield* serverAuth
              .consumeMcpApprovalCode(unspentApproval.credential, "read-only")
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");

          expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
          expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
            "Julius iPhone",
          );
          expect(clientsBeforeRevoke).toHaveLength(2);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === administrativeSession.sessionId)
              ?.current,
          ).toBe(true);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)
              ?.current,
          ).toBe(false);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .label,
          ).toBe("Julius iPhone");
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .deviceType,
          ).toBe("mobile");
          expect(revokedCount).toBe(1);
          expect(clientsAfterRevoke).toHaveLength(1);
          expect(clientsAfterRevoke[0]?.sessionId).toBe(administrativeSession.sessionId);
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth({
              desktopBootstrapToken: "desktop-bootstrap-token",
            }),
          ),
        ),
    );

    it.effect("issues no session to an exchange that revoking all others overtook", () =>
      Effect.gen(function* () {
        const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
        let afterSpend: Effect.Effect<void> = Effect.void;
        const serverAuth = yield* EnvironmentAuth.make.pipe(
          Effect.provideService(PairingGrantStore.PairingGrantStore, {
            ...pairingLinks,
            consume: (credential, input) =>
              pairingLinks.consume(credential, input).pipe(Effect.tap(() => afterSpend)),
          }),
          Effect.provide(
            Layer.merge(
              ManagedPolicy.layerTest(),
              ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig())),
            ),
          ),
        );
        const owner = yield* serverAuth.issueSession();
        const succeeded = { onFailure: () => false, onSuccess: () => true };
        const exchanges = [
          (credential: string) =>
            serverAuth
              .createBrowserSession(credential, requestMetadata)
              .pipe(Effect.match(succeeded)),
          (credential: string) =>
            serverAuth
              .exchangeBootstrapCredentialForAccessToken(credential, undefined, requestMetadata)
              .pipe(Effect.match(succeeded)),
        ];
        for (const exchange of exchanges) {
          const pairing = yield* serverAuth.issuePairingCredential();
          afterSpend = serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.orDie);
          const exchanged = yield* exchange(pairing.credential);
          afterSpend = Effect.void;

          expect(exchanged).toBe(false);
          expect((yield* serverAuth.listSessions()).map((session) => session.sessionId)).toEqual([
            owner.sessionId,
          ]);
        }
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("accepts cookie sessions on socket upgrades only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const upgrade = (headers: Record<string, string>) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              url: "/ws",
              cookies: { [sessions.cookieName]: exchanged.sessionToken },
              headers: { host: "192.168.1.50:3773", ...headers },
            } as never,
            "rpc",
          );

        yield* upgrade({ origin: "http://192.168.1.50:3773" });
        yield* upgrade({
          origin: "https://box.tail1234.ts.net",
          "x-forwarded-host": "box.tail1234.ts.net",
        });
        yield* upgrade({ origin: "t3code://app" });
        yield* upgrade({ origin: "http://localhost:5733" });
        yield* upgrade({});

        const otherPort = yield* Effect.flip(upgrade({ origin: "http://192.168.1.50:8080" }));
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const opaque = yield* Effect.flip(upgrade({ origin: "null" }));
        expect(opaque._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            host: "192.168.1.50",
            devUrl: new URL("http://localhost:5733"),
          }),
        ),
      ),
    );

    it.effect("accepts cookie sessions on HTTP requests only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const post = (headers: Record<string, string>) =>
          serverAuth.authenticateHttpRequest({
            cookies: { [sessions.cookieName]: exchanged.sessionToken },
            headers: { host: "localhost:13773", ...headers },
          } as never);

        yield* post({ origin: "http://192.168.1.50:5733", "sec-fetch-site": "same-origin" });
        const session = yield* post({ origin: "http://localhost:13773" });
        // A client learns which session is its own, to tell its answers from another client's.
        const own = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:13773" },
        } as never);
        expect(own.sessionId).toBe(session.sessionId);

        const otherPort = yield* Effect.flip(
          post({ origin: "http://localhost:3000", "sec-fetch-site": "same-site" }),
        );
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const state = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:3000" },
        } as never);
        expect(state.authenticated).toBe(false);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect.each(["Bearer"])(
      "accepts %s for HTTP and socket upgrades regardless of page origin",
      (scheme) =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const bearer = yield* serverAuth.issueSession();
          const request = {
            url: "/ws",
            cookies: {},
            headers: {
              host: "192.168.1.50:3773",
              origin: "http://192.168.1.50:8080",
              authorization: `${scheme} ${bearer.token}`,
            },
          } as never;
          const verified = yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
          expect(verified.sessionId).toBe(bearer.sessionId);
          expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBe(
            bearer.sessionId,
          );
        }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("binds a DPoP session's RPC socket ticket to its proof key", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const other = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const host = "192.168.1.50:3773";
        const socketUrl = `http://${host}/ws`;
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const upgrade = (ticket: string, use: "rpc" | "media", proof?: string) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              url: `/ws?orchestrationProtocol=2&wsTicket=${ticket}${proof ? `&dpop=${proof}` : ""}`,
              cookies: {},
              headers: { host },
            } as never,
            use,
          );

        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const bare = yield* Effect.flip(upgrade(Redacted.value(rpc.ticket), "rpc"));
        expect(bare._tag).toBe("ServerAuthInvalidCredentialError");
        const signed = yield* upgrade(
          Redacted.value(rpc.ticket),
          "rpc",
          key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
        );
        expect(signed.sessionId).toBe(session.sessionId);

        const wrongKey = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "rpc",
            other.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
        const onMedia = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "media",
            key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(onMedia._tag).toBe("ServerAuthInvalidCredentialError");

        const media = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
        expect((yield* upgrade(Redacted.value(media.ticket), "media")).sessionId).toBe(
          session.sessionId,
        );
        const mediaOnRpc = yield* Effect.flip(upgrade(Redacted.value(media.ticket), "rpc"));
        expect(mediaOnRpc._tag).toBe("ServerAuthInvalidCredentialError");

        // Clients that predate ticket binding still connect with the unbound ticket they mint.
        const legacy = yield* serverAuth.issueWebSocketTicket(session);
        expect((yield* upgrade(Redacted.value(legacy.ticket), "rpc")).sessionId).toBe(
          session.sessionId,
        );
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect.each(["DPoP"])("accepts %s for a proof-bound HTTP request", (scheme) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const { access_token: token } = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const request = {
          method: "GET",
          url: "/api/auth/session",
          cookies: {},
          headers: {
            host: "192.168.1.50:3773",
            authorization: `${scheme} ${token}`,
            dpop: key.sign({
              method: "GET",
              url: "http://192.168.1.50:3773/api/auth/session",
              token,
              iat,
            }),
          },
        } as never;
        expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBeTypeOf("string");
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("authenticates an RPC upgrade by its DPoP headers, bound to the key", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const other = makeDpopKey();
        const { access_token: token } = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const proof = { method: "GET", url: "http://192.168.1.50:3773/ws", token, iat };
        const upgrade = (headers: Record<string, string>) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              url: "/ws?orchestrationProtocol=2",
              cookies: {},
              headers: { host: "192.168.1.50:3773", ...headers },
            } as never,
            "rpc",
          );

        const accepted = yield* upgrade({ authorization: `DPoP ${token}`, dpop: key.sign(proof) });
        expect(accepted.proofKeyThumbprint).toBe(key.thumbprint);

        const wrongKey = yield* Effect.flip(
          upgrade({ authorization: `DPoP ${token}`, dpop: other.sign(proof) }),
        );
        expect(
          wrongKey._tag === "ServerAuthInvalidCredentialError" && wrongKey.dpopFailureReason,
        ).toBe("key_mismatch");
        const noProof = yield* Effect.flip(upgrade({ authorization: `Bearer ${token}` }));
        expect(
          noProof._tag === "ServerAuthInvalidCredentialError" && noProof.dpopFailureReason,
        ).toBe("invalid_proof");
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("shows a committed device's approval code only once it reveals its nonce", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const hostKeyPin = yield* TlsIdentity.loadPin(yield* ServerSecretStore.ServerSecretStore);
        const ask = (
          deviceKey: string,
          client: AuthClientMetadata,
          approval?: { readonly approvalCommit?: string; readonly approvalReveal?: string },
        ) =>
          Effect.gen(function* () {
            const { credential } = yield* serverAuth.issueConnectCredential({
              proofKeyThumbprint: deviceKey,
              requireApproval: true,
            });
            const error = yield* serverAuth
              .exchangeBootstrapCredentialForAccessToken(credential, undefined, client, {
                proofKeyThumbprint: deviceKey,
                ...approval,
              })
              .pipe(Effect.flip);
            return {
              _tag: error._tag,
              hostNonce:
                error._tag === "ServerAuthConnectApprovalPendingError"
                  ? error.hostNonce
                  : undefined,
            };
          });
        const shownTo = (os: string) =>
          serverAuth
            .listPairingLinks()
            .pipe(
              Effect.map(
                (links) =>
                  links.find((link) => link.connectDeviceRequest?.client?.os === os)
                    ?.connectDeviceRequest?.verificationCode,
              ),
            );
        const current = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
        const client = { ...requestMetadata, os: "iOS" };
        const nonce = (byte: number) => Base64Url.encode(new Uint8Array(32).fill(byte));
        const [firstNonce, deviceNonce, otherNonce] = [nonce(1), nonce(2), nonce(3)];
        const first = yield* ask(current, client, {
          approvalCommit: connectApprovalCommitment(firstNonce)!,
        });
        expect(first._tag).toBe("ServerAuthConnectApprovalPendingError");
        expect(first.hostNonce).toBeDefined();
        expect(yield* shownTo("iOS")).toBeUndefined();
        // A device that restarted before revealing commits again and gets a fresh host nonce.
        const approvalCommit = connectApprovalCommitment(deviceNonce)!;
        const committed = yield* ask(current, client, { approvalCommit });
        expect(committed.hostNonce).toBeDefined();
        expect(committed.hostNonce).not.toBe(first.hostNonce);
        // Only the nonce behind the current commitment unlocks the code.
        expect(
          (yield* ask(current, client, { approvalCommit, approvalReveal: firstNonce }))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
        expect(yield* shownTo("iOS")).toBeUndefined();

        const revealed = yield* ask(current, client, {
          approvalCommit,
          approvalReveal: deviceNonce,
        });
        expect(revealed.hostNonce).toBe(committed.hostNonce);
        expect(yield* shownTo("iOS")).toBe(
          connectApprovalCode(current, hostKeyPin, deviceNonce, committed.hostNonce!),
        );
        // Once revealed, the nonces are final.
        const otherCommit = connectApprovalCommitment(otherNonce)!;
        expect((yield* ask(current, client, { approvalCommit: otherCommit }))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );

        // An older app commits to nothing and computes the device-only code.
        const older = "Zp1aQ2wS3eD4rF5tG6yH7uJ8iK9oL0pZxCvBnMqWeRt";
        yield* ask(older, { ...requestMetadata, os: "Linux" });
        expect(yield* shownTo("Linux")).toBe(connectDeviceVerificationCode(older));
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("rejects a replayed proof on a bound RPC socket ticket", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const request = {
          method: "GET",
          url: `/ws?wsTicket=${Redacted.value(rpc.ticket)}&dpop=${key.sign({
            method: "GET",
            url: "http://192.168.1.50:3773/ws",
            token: Redacted.value(rpc.ticket),
            iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
          })}`,
          cookies: {},
          headers: { host: "192.168.1.50:3773" },
        } as never;

        yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
        const replayed = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(request, "rpc"),
        );
        expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");
        if (replayed._tag === "ServerAuthInvalidCredentialError") {
          expect(replayed.dpopFailureReason).toBe("replay");
        }
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );
  },
);
