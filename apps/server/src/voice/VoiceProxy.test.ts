// @effect-diagnostics nodeBuiltinImport:off - signs the expected payload independently of the proxy
import * as NodeCrypto from "node:crypto";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, VOICE_ROUTE_PREFIX } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as VoiceAttestations from "./VoiceAttestations.ts";
import * as VoiceProxy from "./VoiceProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const LINK = { url: "http://127.0.0.1:4791", token: "link-token", environmentId: "env-pc" };
const SECRET = new Uint8Array(32).fill(7);

const PHONE_SESSION = AuthSessionId.make("session-phone");
const activeSessions = new Set<string>([PHONE_SESSION]);
afterEach(() => {
  activeSessions.clear();
  activeSessions.add(PHONE_SESSION);
});

const services = (
  link: VoiceProxy.VoiceLinkFile | null = LINK,
  attestations?: VoiceAttestations.VoiceAttestations["Service"],
) =>
  Layer.mergeAll(
    PlatformNodeCrypto.layer,
    Layer.succeed(VoiceProxy.VoiceAccessSessions, {
      isActive: (sessionId) => Effect.sync(() => activeSessions.has(sessionId)),
    }),
    attestations === undefined
      ? Layer.empty
      : Layer.succeed(VoiceAttestations.VoiceAttestations, attestations),
    Layer.succeed(VoiceProxy.VoiceLink, { read: Effect.succeed(link) }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-pc")),
    } as ServerEnvironment.ServerEnvironment["Service"]),
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      getOrCreateRandom: () => Effect.succeed(SECRET),
    } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
  );

// HMAC-SHA256 over the payload, as unpadded base64url (PayloadSigner).
const signedUrlFor = (claims: Record<string, unknown>) => {
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signature = NodeCrypto.createHmac("sha256", SECRET).update(payload).digest("base64url");
  return `http://t3.test${VOICE_ROUTE_PREFIX}/${payload}.${signature}`;
};
// The route runs on the wall clock, so its token never expires instead of following TestClock.
const signedUrl = signedUrlFor({
  version: 2,
  kind: "voice",
  expiresAt: Number.MAX_SAFE_INTEGER,
  sessionId: PHONE_SESSION,
});

const proxy = (attestations?: VoiceAttestations.VoiceAttestations["Service"]) => {
  const forwarded: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const body =
        request.body._tag === "Stream"
          ? yield* Stream.mkString(Stream.decodeText(Stream.orDie(request.body.stream)))
          : request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : "";
      forwarded.push({ url: request.url, headers: { ...request.headers }, body });
      return HttpClientResponse.fromWeb(
        request,
        new Response('{"id":"voice-1"}', {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    VoiceProxy.layerRoute.pipe(
      Layer.provideMerge(
        Layer.merge(services(LINK, attestations), Layer.succeed(HttpClient.HttpClient, client)),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, forwarded };
};

describe("voice proxy", () => {
  it("forwards a signed request to the voice service with the link token", async () => {
    const { handler, forwarded } = proxy();
    const response = await handler(
      new Request(`${signedUrl}/v1/jobs/voice-1`, {
        method: "PUT",
        headers: { authorization: "Bearer phone", "content-type": "application/octet-stream" },
        body: '{"mode":"draft"}\naudio',
      }),
    );
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('{"id":"voice-1"}');
    expect(forwarded).toEqual([
      {
        url: "http://127.0.0.1:4791/v1/jobs/voice-1",
        headers: expect.objectContaining({ authorization: "Bearer link-token" }),
        body: '{"mode":"draft"}\naudio',
      },
    ]);
  });

  it("lets a signed-in phone ask the voice service for its cloud token", async () => {
    const { handler, forwarded } = proxy();
    await handler(
      new Request(`${signedUrl}/v1/cloud`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"label":"Nils"}',
      }),
    );
    expect(forwarded).toEqual([
      expect.objectContaining({
        url: "http://127.0.0.1:4791/v1/cloud",
        body: '{"label":"Nils"}',
      }),
    ]);
  });

  it("refuses tampered, expired, old and signed-out tokens and paths outside the voice API", async () => {
    const { handler, forwarded } = proxy();
    // 401, not 404: the phone retries and renews its URL instead of dropping the job.
    expect((await handler(new Request(`${signedUrl.slice(0, -2)}xx/v1/info`))).status).toBe(401);
    expect((await handler(new Request(`${signedUrl}/admin`))).status).toBe(404);
    const expired = signedUrlFor({
      version: 2,
      kind: "voice",
      expiresAt: 1,
      sessionId: PHONE_SESSION,
    });
    expect((await handler(new Request(`${expired}/v1/info`))).status).toBe(401);
    const unbound = signedUrlFor({ version: 1, kind: "voice", expiresAt: Number.MAX_SAFE_INTEGER });
    expect((await handler(new Request(`${unbound}/v1/info`))).status).toBe(401);
    activeSessions.clear();
    expect((await handler(new Request(`${signedUrl}/v1/info`))).status).toBe(401);
    expect(forwarded).toEqual([]);
  });

  it.effect("notes the dictation a signed-in phone uploads, for the thread it names", () =>
    Effect.gen(function* () {
      const attestations = yield* VoiceAttestations.make;
      const { handler, forwarded } = proxy(attestations);
      const send = (path: string, init: RequestInit) =>
        Effect.promise(() => handler(new Request(`${signedUrl}${path}`, init)));
      const upload = (id: string, meta: Record<string, unknown>) =>
        send(`/v1/jobs/${id}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: `${JSON.stringify(meta)}\naudio`,
        });
      yield* upload("voice-1", { mode: "send", threadId: "thread-a", speaker: "Nils" });
      expect(yield* attestations.peek("thread-a")).toEqual(Option.some({ speaker: "Nils" }));
      yield* upload("voice-2", { mode: "draft", threadId: "", speaker: "Gerrit" });
      expect(yield* attestations.peek("thread-b")).toEqual(Option.none());
      yield* send("/v1/jobs/voice-2/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: "thread-b", prefixText: "", steer: false }),
      });
      expect(yield* attestations.peek("thread-b")).toEqual(Option.some({ speaker: "Gerrit" }));
      yield* attestations.consume("thread-b");
      expect(yield* attestations.peek("thread-b")).toEqual(Option.none());
      // The proxy passes both bodies on unchanged.
      expect(forwarded.map((request) => request.body)).toEqual([
        '{"mode":"send","threadId":"thread-a","speaker":"Nils"}\naudio',
        '{"mode":"draft","threadId":"","speaker":"Gerrit"}\naudio',
        '{"threadId":"thread-b","prefixText":"","steer":false}',
      ]);
    }),
  );

  it.effect("issues a URL only for a voice service sending into this environment", () =>
    Effect.gen(function* () {
      const issued = yield* VoiceProxy.issueVoiceAccessUrl(PHONE_SESSION).pipe(
        Effect.provide(services()),
      );
      const token = issued.relativeUrl?.slice(`${VOICE_ROUTE_PREFIX}/`.length) ?? "";
      expect(yield* VoiceProxy.isValidToken(token).pipe(Effect.provide(services()))).toBe(true);
      expect(
        yield* VoiceProxy.issueVoiceAccessUrl(PHONE_SESSION).pipe(Effect.provide(services(null))),
      ).toEqual({
        relativeUrl: null,
      });
      const elsewhere = services({ ...LINK, environmentId: "env-other" });
      expect(
        yield* VoiceProxy.issueVoiceAccessUrl(PHONE_SESSION).pipe(Effect.provide(elsewhere)),
      ).toEqual({
        relativeUrl: null,
      });
    }),
  );

  it.effect("keeps a URL working after its hour-long session expires, until it is revoked", () =>
    Effect.gen(function* () {
      const past = DateTime.makeUnsafe(0);
      const rows = new Map<string, AuthSessions.AuthSessionRecord>();
      const row = (revokedAt: DateTime.Utc | null): AuthSessions.AuthSessionRecord => ({
        sessionId: PHONE_SESSION,
        subject: "cloud-connect",
        scopes: [],
        method: "dpop-access-token",
        client: {
          label: null,
          ipAddress: null,
          userAgent: null,
          deviceType: "mobile",
          os: null,
          browser: null,
        },
        issuedAt: past,
        expiresAt: DateTime.add(past, { hours: 1 }),
        lastConnectedAt: null,
        revokedAt,
      });
      const sessions = yield* VoiceProxy.makeVoiceAccessSessions.pipe(
        Effect.provideService(AuthSessions.AuthSessionRepository, {
          getById: ({ sessionId }: AuthSessions.GetAuthSessionByIdInput) =>
            Effect.succeed(Option.fromNullishOr(rows.get(sessionId))),
        } as unknown as AuthSessions.AuthSessionRepository["Service"]),
      );
      rows.set(PHONE_SESSION, row(null));
      yield* TestClock.adjust("2 hours");
      expect(yield* sessions.isActive(PHONE_SESSION)).toBe(true);
      rows.set(PHONE_SESSION, row(DateTime.add(past, { minutes: 5 })));
      expect(yield* sessions.isActive(PHONE_SESSION)).toBe(false);
      rows.clear();
      expect(yield* sessions.isActive(PHONE_SESSION)).toBe(false);
    }),
  );
});
