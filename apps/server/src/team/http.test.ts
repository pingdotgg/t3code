import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, AuthStandardClientScopes, EnvironmentHttpApi } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamHttp from "./http.ts";

class TeamTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.team) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

const makeTeamHttpFixture = () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-http-test-" }).pipe(
    Layer.provideMerge(platform),
  );
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  const secretStore = ServerSecretStore.layer.pipe(Layer.provide(base));
  const authDeps = Layer.mergeAll(
    persistence,
    secretStore,
    AuthSessions.layer.pipe(Layer.provide(persistence)),
    ServerEnvironment.layer.pipe(Layer.provide(secretStore), Layer.provide(base)),
  );
  const sessions = SessionStore.layer.pipe(Layer.provideMerge(authDeps), Layer.provide(base));
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const teamService = TeamService.layer.pipe(
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(sessions),
    Layer.provide(base),
  );
  return Layer.mergeAll(teamService, secretStore, platform);
};

describe("TeamHttp", () => {
  it.live("previews invites, enforces DPoP replay protection, and maps error statuses", () =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const teamService = yield* TeamService.TeamService;
      const sessions = yield* SessionStore.SessionStore;
      const ownerSessionId = AuthSessionId.make("owner-http-session-1");

      yield* teamService.initializeTeam({
        sessionId: ownerSessionId,
        payload: {
          name: "HTTP Team",
          ownerPseudo: "alice",
        },
      });
      const multiUseInvite = yield* teamService.createInvite({
        sessionId: ownerSessionId,
        payload: {
          role: "regular",
          maxUses: 3,
        },
      });
      const revokedInvite = yield* teamService.createInvite({
        sessionId: ownerSessionId,
        payload: {
          role: "regular",
          maxUses: 1,
        },
      });
      yield* teamService.revokeInvite({
        sessionId: ownerSessionId,
        payload: { inviteId: revokedInvite.invite.id },
      });

      const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
        Context.add(ServerSecretStore.ServerSecretStore, secretStore),
      );
      const httpLayer = HttpApiBuilder.layer(TeamTestApi).pipe(
        Layer.provide(TeamHttp.layer),
        Layer.provide(Layer.succeed(TeamService.TeamService, teamService)),
        Layer.provide(Layer.succeed(SessionStore.SessionStore, sessions)),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      const redeemUrl = "http://127.0.0.1/api/team/invites/redeem";
      const dpopKey = makeDpopKey();

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
        (web) =>
          Effect.gen(function* () {
            const handle = (...args: Parameters<typeof web.handler>) =>
              Effect.promise(() => web.handler(...args));
            const unknownPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: "t3team_unknown" }),
              requestContext,
            );
            expect(unknownPreview.status).toBe(400);
            expect(yield* Effect.promise(() => unknownPreview.json())).toMatchObject({
              code: "invite_invalid",
            });

            const validPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: multiUseInvite.token }),
              requestContext,
            );
            expect(validPreview.status).toBe(200);
            expect(yield* Effect.promise(() => validPreview.json())).toMatchObject({
              teamName: "HTTP Team",
              role: "regular",
            });

            const revokedPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: revokedInvite.token }),
              requestContext,
            );
            expect(revokedPreview.status).toBe(409);
            expect(yield* Effect.promise(() => revokedPreview.json())).toMatchObject({
              code: "invite_revoked",
            });

            const browserInvite = yield* Effect.suspend(() =>
              teamService.createInvite({
                sessionId: ownerSessionId,
                payload: { role: "regular", maxUses: 1 },
              }),
            );
            const browserRedeem = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: browserInvite.token,
                pseudo: "web-member",
                establishBrowserSession: true,
              }),
              requestContext,
            );
            expect(browserRedeem.status).toBe(200);
            const cookie = browserRedeem.headers.get("set-cookie")!;
            expect(cookie).toContain("HttpOnly");
            expect(cookie).toContain("SameSite=Lax");
            expect(cookie).toContain("Path=/");
            expect(cookie).not.toContain("Secure");
            const browserResult = (yield* Effect.promise(() => browserRedeem.json())) as {
              accessToken: string;
              member: { id: import("@t3tools/contracts").TeamMemberId };
            };
            const browserSession = yield* Effect.suspend(() =>
              sessions.verify(browserResult.accessToken),
            );
            expect(browserSession.method).toBe("browser-session-cookie");
            const reconnect = yield* Effect.suspend(() =>
              teamService.createMemberReconnectLink({
                callerScopes: AuthStandardClientScopes,
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id },
              }),
            );
            const preview = yield* handle(
              postJson("/api/team/reconnect/preview", { token: reconnect.token }),
              requestContext,
            );
            expect(preview.headers.get("cache-control")).toBe("no-store");
            expect(yield* Effect.promise(() => preview.json())).toMatchObject({
              memberPseudo: "web-member",
              role: "regular",
            });
            const resumed = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: reconnect.token, establishBrowserSession: true },
                { "x-forwarded-proto": "https" },
              ),
              requestContext,
            );
            expect(resumed.status).toBe(200);
            expect(resumed.headers.get("set-cookie")).toContain("Secure");
            expect(yield* Effect.promise(() => resumed.json())).toMatchObject({
              member: { id: browserResult.member.id },
            });
            const reused = yield* handle(
              postJson("/api/team/reconnect/redeem", { token: reconnect.token }),
              requestContext,
            );
            expect(reused.status).toBe(400);
            const forbidden = yield* Effect.suspend(() =>
              teamService
                .createMemberReconnectLink({
                  callerScopes: AuthStandardClientScopes,
                  sessionId: browserSession.sessionId,
                  payload: { memberId: browserResult.member.id },
                })
                .pipe(Effect.flip),
            );
            expect(forbidden.code).toBe("forbidden");
            const remoteReconnect = yield* teamService.createMemberReconnectLink({
              callerScopes: AuthStandardClientScopes,
              sessionId: ownerSessionId,
              payload: { memberId: browserResult.member.id },
            });
            const wrongPath = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: remoteReconnect.token },
                { dpop: dpopKey.sign({ method: "POST", url: redeemUrl, token: "", iat }) },
              ),
              requestContext,
            );
            expect(wrongPath.status).toBe(400);
            const remoteResume = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: remoteReconnect.token },
                {
                  dpop: dpopKey.sign({
                    method: "POST",
                    url: "http://127.0.0.1/api/team/reconnect/redeem",
                    token: "",
                    iat,
                  }),
                },
              ),
              requestContext,
            );
            expect(remoteResume.status).toBe(200);
            expect(yield* Effect.promise(() => remoteResume.json())).toMatchObject({
              tokenType: "DPoP",
              member: { id: browserResult.member.id },
            });
            const revokedReconnect = yield* Effect.suspend(() =>
              teamService.createMemberReconnectLink({
                callerScopes: AuthStandardClientScopes,
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id },
              }),
            );
            yield* Effect.suspend(() =>
              teamService.updateMemberStatus({
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id, status: "removed" },
              }),
            );
            const removedPreview = yield* handle(
              postJson("/api/team/reconnect/preview", { token: revokedReconnect.token }),
              requestContext,
            );
            expect(removedPreview.status).toBe(400);

            const bearerRedeem = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: multiUseInvite.token,
                pseudo: "bob",
              }),
              requestContext,
            );
            expect(bearerRedeem.status).toBe(200);
            expect(bearerRedeem.headers.get("cache-control")).toBe("no-store");
            expect(bearerRedeem.headers.get("pragma")).toBe("no-cache");
            expect(yield* Effect.promise(() => bearerRedeem.json())).toMatchObject({
              tokenType: "Bearer",
              member: { pseudo: "bob", role: "regular" },
            });

            const duplicatePseudo = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: multiUseInvite.token,
                pseudo: "bob",
              }),
              requestContext,
            );
            expect(duplicatePseudo.status).toBe(409);
            expect(yield* Effect.promise(() => duplicatePseudo.json())).toMatchObject({
              code: "pseudo_taken",
            });

            const badDpop = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "carol" },
                { dpop: "not-a-dpop-proof" },
              ),
              requestContext,
            );
            expect(badDpop.status).toBe(400);
            expect(yield* Effect.promise(() => badDpop.json())).toMatchObject({
              code: "invite_invalid",
            });

            const dpopProof = dpopKey.sign({ method: "POST", url: redeemUrl, token: "", iat });
            const dpopRedeem = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "carol" },
                { dpop: dpopProof },
              ),
              requestContext,
            );
            expect(dpopRedeem.status).toBe(200);
            expect(yield* Effect.promise(() => dpopRedeem.json())).toMatchObject({
              tokenType: "DPoP",
              member: { pseudo: "carol", role: "regular" },
            });

            const replayedDpop = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "dave" },
                { dpop: dpopProof },
              ),
              requestContext,
            );
            expect(replayedDpop.status).toBe(400);
            expect(yield* Effect.promise(() => replayedDpop.json())).toMatchObject({
              code: "invite_invalid",
              message: "DPoP proof has already been used.",
            });
          }),
        (web) => Effect.promise(() => web.dispose()),
      );
    }).pipe(Effect.provide(makeTeamHttpFixture())),
  );
});

it.effect(
  "reconnect links enforce role ceilings, expiry, suspension and single-use concurrency",
  () =>
    Effect.gen(function* () {
      const service = yield* TeamService.TeamService;
      const sessions = yield* SessionStore.SessionStore;
      const ownerSessionId = AuthSessionId.make("reconnect-owner");
      const { owner } = yield* service.initializeTeam({
        sessionId: ownerSessionId,
        payload: { name: "Reconnect Team", ownerPseudo: "owner" },
      });
      const adminInvite = yield* service.createInvite({
        sessionId: ownerSessionId,
        payload: { role: "admin", maxUses: 1 },
      });
      const admin = yield* service.redeemInvite({
        token: adminInvite.token,
        pseudo: "admin",
        client: { deviceType: "desktop" },
      });
      const adminSession = yield* sessions.verify(admin.accessToken);
      expect(
        (yield* service
          .createMemberReconnectLink({
            callerScopes: AuthStandardClientScopes,
            sessionId: adminSession.sessionId,
            payload: { memberId: owner.id },
          })
          .pipe(Effect.flip)).code,
      ).toBe("forbidden");
      expect(
        (yield* service
          .createMemberReconnectLink({
            sessionId: ownerSessionId,
            callerScopes: [],
            payload: { memberId: admin.member.id },
          })
          .pipe(Effect.flip)).code,
      ).toBe("forbidden");
      const expired = yield* service.createMemberReconnectLink({
        callerScopes: AuthStandardClientScopes,
        sessionId: ownerSessionId,
        payload: { memberId: admin.member.id },
      });
      yield* TestClock.adjust(Duration.hours(25));
      expect((yield* service.previewReconnect(expired.token).pipe(Effect.flip)).code).toBe(
        "invalid_input",
      );
      const suspended = yield* service.createMemberReconnectLink({
        callerScopes: AuthStandardClientScopes,
        sessionId: ownerSessionId,
        payload: { memberId: admin.member.id },
      });
      yield* service.updateMemberStatus({
        sessionId: ownerSessionId,
        payload: { memberId: admin.member.id, status: "suspended" },
      });
      yield* service.updateMemberStatus({
        sessionId: ownerSessionId,
        payload: { memberId: admin.member.id, status: "active" },
      });
      expect((yield* service.previewReconnect(suspended.token).pipe(Effect.flip)).code).toBe(
        "invalid_input",
      );
      const concurrent = yield* service.createMemberReconnectLink({
        callerScopes: AuthStandardClientScopes,
        sessionId: ownerSessionId,
        payload: { memberId: admin.member.id },
      });
      const results = yield* Effect.forEach(
        [0, 1],
        () =>
          service
            .redeemReconnect({ token: concurrent.token, client: { deviceType: "desktop" } })
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1);
    }).pipe(Effect.provide(makeTeamHttpFixture())),
);
