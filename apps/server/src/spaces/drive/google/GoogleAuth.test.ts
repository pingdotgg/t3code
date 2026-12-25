import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as FakeGoogle from "./FakeGoogle.testkit.ts";
import * as GoogleAuth from "./GoogleAuth.ts";
import * as GoogleClient from "./GoogleClient.ts";

const layerFor = (fake: FakeGoogle.FakeGoogle) =>
  GoogleAuth.layer.pipe(
    Layer.provide(GoogleClient.layer),
    Layer.provide(fake.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t2-drive-auth-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const configure = (auth: GoogleAuth.GoogleAuth["Service"], fake: FakeGoogle.FakeGoogle) =>
  auth.configureApp({
    clientId: fake.app.clientId,
    clientSecret: Redacted.make(fake.app.clientSecret),
  });

const signIn = (auth: GoogleAuth.GoogleAuth["Service"], fake: FakeGoogle.FakeGoogle) =>
  Effect.gen(function* () {
    const attempt = yield* auth.begin({ caller: "session-a" });
    const callbackUrl = fake.authorize(attempt.authorizationUrl, { pickedFileIds: ["doc-1"] });
    yield* auth.submitCallback({
      caller: "session-a",
      attemptId: attempt.attemptId,
      callbackUrl,
    });
    return yield* attempt.result;
  }).pipe(Effect.scoped);

/** A real request to the loopback listener, as the browser makes it. */
const browse = (url: string) => HttpClient.get(url).pipe(Effect.provide(FetchHttpClient.layer));

it.effect("asks for drive.file with PKCE and takes the redirect on its loopback listener", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return Effect.gen(function* () {
    const auth = yield* GoogleAuth.GoogleAuth;
    yield* configure(auth, fake);
    let redirectUri = "";
    const signedIn = yield* Effect.gen(function* () {
      const attempt = yield* auth.begin({ caller: "session-a" });
      const asked = new URL(attempt.authorizationUrl).searchParams;
      assert.deepStrictEqual(
        ["scope", "access_type", "prompt", "trigger_onepick", "code_challenge_method"].map((name) =>
          asked.get(name),
        ),
        ["https://www.googleapis.com/auth/drive.file", "offline", "consent", "true", "S256"],
      );
      redirectUri = asked.get("redirect_uri")!;
      assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const callback = fake.authorize(attempt.authorizationUrl, {
        pickedFileIds: ["doc-1", "doc-1", "../x", "pdf-2"],
      });
      const forged = new URL(callback);
      forged.searchParams.set("state", "other");
      const statuses = [(yield* browse(forged.href)).status, (yield* browse(callback)).status];
      assert.deepStrictEqual(statuses, [400, 200]);
      return yield* attempt.result;
    }).pipe(Effect.scoped);
    assert.deepStrictEqual(signedIn.fileIds as ReadonlyArray<string>, ["doc-1", "pdf-2"]);
    // The listener closed with the attempt's scope.
    assert.strictEqual((yield* Effect.flip(browse(redirectUri)))._tag, "HttpClientError");
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("binds an attempt to its caller, its state and ten minutes", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return Effect.gen(function* () {
    const auth = yield* GoogleAuth.GoogleAuth;
    yield* configure(auth, fake);
    const attempt = yield* auth.begin({ caller: "session-a" });
    const callbackUrl = fake.authorize(attempt.authorizationUrl);
    const submit = (caller: string, value: string) =>
      auth.submitCallback({ caller, attemptId: attempt.attemptId, callbackUrl: value }).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      );
    assert.strictEqual(yield* submit("session-b", callbackUrl), "attempt_not_found");
    const forged = new URL(callbackUrl);
    forged.searchParams.set("state", "other");
    assert.strictEqual(yield* submit("session-a", forged.href), "invalid_callback");

    const waiting = yield* attempt.result.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual((yield* Fiber.join(waiting)).reason, "attempt_expired");
    assert.strictEqual(yield* submit("session-a", callbackUrl), "attempt_expired");
    assert.isFalse(fake.requests.some((request) => request.url.includes("/token")));
  }).pipe(Effect.scoped, Effect.provide(layerFor(fake)));
});

it.effect("refreshes once for concurrent callers and reports a rejected grant", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  const refreshes = () => fake.requests.filter((request) => request.url.endsWith("/token")).length;
  return Effect.gen(function* () {
    const auth = yield* GoogleAuth.GoogleAuth;
    yield* configure(auth, fake);
    const { accountId } = yield* signIn(auth, fake);
    const exchanged = refreshes();
    yield* TestClock.adjust("1 hour");
    const [first, second] = yield* Effect.all(
      [auth.accessToken(accountId), auth.accessToken(accountId)],
      { concurrency: "unbounded" },
    );
    assert.strictEqual(Redacted.value(first), Redacted.value(second));
    assert.strictEqual(refreshes(), exchanged + 1);

    fake.revokeGrants();
    const rejected = yield* Effect.flip(auth.accessToken(accountId, first));
    assert.strictEqual(rejected.reason, "reconnect_required");
    // The dead grant is gone: Google is not asked again.
    yield* Effect.flip(auth.accessToken(accountId));
    assert.strictEqual(refreshes(), exchanged + 2);
  }).pipe(Effect.provide(layerFor(fake)));
});

it.effect("revokes the grant and forgets it on disconnect", () => {
  const fake = FakeGoogle.makeFakeGoogle();
  return Effect.gen(function* () {
    const auth = yield* GoogleAuth.GoogleAuth;
    yield* configure(auth, fake);
    const { accountId } = yield* signIn(auth, fake);
    yield* auth.disconnect(accountId);
    assert.isTrue(fake.requests.some((request) => request.url.endsWith("/revoke")));
    assert.strictEqual(
      (yield* Effect.flip(auth.accessToken(accountId))).reason,
      "reconnect_required",
    );
  }).pipe(Effect.provide(layerFor(fake)));
});
