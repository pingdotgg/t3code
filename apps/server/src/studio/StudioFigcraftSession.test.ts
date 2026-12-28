import { assert, it } from "@effect/vitest";
import { SignedHttpError } from "@t3tools/extension-api";
import type { SignedHttpRequest } from "@t3tools/extension-api/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as StudioFigcraftSession from "./StudioFigcraftSession.ts";

const SERVER = "wss://figcraft-stage.trulyfreehome.com/";
const grant = (token: string, expiresIn = 3600) => ({
  success: true,
  data: { token, expiresIn, server: SERVER, webUrl: "https://figcraft-stage.trulyfreehome.com/" },
});

interface Sent {
  readonly request: SignedHttpRequest;
  readonly account: string | undefined;
}

/** TruSphere's side, faked at the signed client: `reply` answers each mint in turn. */
const setup = Effect.fn(function* (
  reply: (call: number) => Effect.Effect<unknown, SignedHttpError>,
  options: { readonly enabled?: boolean } = {},
) {
  const sent: Sent[] = [];
  const account = yield* Ref.make(Option.some("account-a"));
  const client = SignedHttpClient.SignedHttpClient.of({
    baseUrl: Effect.succeedSome("https://trusphere.example.test"),
    execute: () => Effect.die("unused"),
    json: (request, schema) =>
      Effect.gen(function* () {
        sent.push({ request, account: yield* SignedHttpClient.SigningAccount });
        const body = yield* reply(sent.length);
        return yield* Schema.decodeUnknownEffect(schema)(body).pipe(Effect.orDie);
      }),
  });
  const service = yield* StudioFigcraftSession.makeWith({
    client,
    account: Ref.get(account),
    enabled: Effect.succeed(options.enabled ?? true),
  });
  return { service, sent, account };
});

it.effect("mints a token signed as the bound account and reuses it until near expiry", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup((call) => Effect.succeed(grant(`token-${call}`)));

    const first = yield* service.session;
    assert.deepStrictEqual(first, {
      status: "ready",
      server: SERVER,
      token: "token-1",
      expiresIn: 3600,
    });
    assert.deepStrictEqual(sent, [
      {
        request: {
          method: "POST",
          path: "/api/v1/trucode/figcraft-token",
          json: {},
          label: "studio-figcraft",
        },
        account: "account-a",
      },
    ]);

    yield* TestClock.adjust("54 minutes");
    const cached = yield* service.session;
    assert.deepStrictEqual(cached, {
      status: "ready",
      server: SERVER,
      token: "token-1",
      expiresIn: 360,
    });
    assert.strictEqual(sent.length, 1);

    // Within five minutes of expiry, a new token is minted.
    yield* TestClock.adjust("2 minutes");
    const renewed = yield* service.session;
    assert.deepStrictEqual(renewed, {
      status: "ready",
      server: SERVER,
      token: "token-2",
      expiresIn: 3600,
    });
    assert.strictEqual(sent.length, 2);
  }),
);

it.effect("drops the token when the binding moves to another account or goes away", () =>
  Effect.gen(function* () {
    const { service, sent, account } = yield* setup((call) =>
      Effect.succeed(grant(`token-${call}`)),
    );
    yield* service.session;

    yield* Ref.set(account, Option.some("account-b"));
    const other = yield* service.session;
    assert.strictEqual(other.status === "ready" && other.token, "token-2");
    assert.strictEqual(sent[1]?.account, "account-b");

    yield* Ref.set(account, Option.none());
    assert.deepStrictEqual(yield* service.session, {
      status: "unbound",
      message: "The Hub isn't connected to TruSphere. Connect it in Settings → Messaging.",
    });

    // Bound again as the first account: its old token was dropped too.
    yield* Ref.set(account, Option.some("account-a"));
    const again = yield* service.session;
    assert.strictEqual(again.status === "ready" && again.token, "token-3");
  }),
);

it.effect("mints once for concurrent callers", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { service, sent } = yield* setup((call) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(grant(`token-${call}`)),
      ),
    );

    const fibers = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(service.session));
    yield* Deferred.await(started);
    yield* Deferred.succeed(release, undefined);
    const results = yield* Fiber.joinAll(fibers);

    assert.strictEqual(sent.length, 1);
    for (const result of results)
      assert.strictEqual(result.status === "ready" && result.token, "token-1");
  }),
);

it.effect("maps TruSphere's answers", () =>
  Effect.gen(function* () {
    const answer = (error: SignedHttpError) =>
      setup(() => Effect.fail(error)).pipe(
        Effect.flatMap(({ service }) => service.session),
        Effect.result,
      );

    const disabled = yield* answer(
      new SignedHttpError({
        reason: "refused",
        message: "503",
        status: 503,
        code: "FIGCRAFT_DISABLED",
      }),
    );
    assert.deepStrictEqual(disabled._tag === "Success" && disabled.success, {
      status: "disabled",
    });

    const notConfigured = yield* answer(
      new SignedHttpError({
        reason: "refused",
        message: "503",
        status: 503,
        code: "FIGCRAFT_NOT_CONFIGURED",
      }),
    );
    assert.deepStrictEqual(notConfigured._tag === "Success" && notConfigured.success, {
      status: "disabled",
    });

    const limited = yield* answer(
      new SignedHttpError({ reason: "refused", message: "429", status: 429, code: "RATE_LIMITED" }),
    );
    assert.strictEqual(limited._tag, "Failure");

    const unbound = yield* answer(new SignedHttpError({ reason: "not-configured", message: "no" }));
    assert.deepStrictEqual(unbound._tag === "Success" && unbound.success, {
      status: "unbound",
      message: "The Hub isn't connected to TruSphere. Connect it in Settings → Messaging.",
    });

    const signIn = yield* answer(
      new SignedHttpError({ reason: "sign-in-required", message: "401", status: 401 }),
    );
    assert.strictEqual(signIn._tag === "Success" && signIn.success.status, "unbound");

    const forbidden = yield* answer(
      new SignedHttpError({ reason: "refused", message: "403", status: 403 }),
    );
    assert.strictEqual(
      forbidden._tag === "Failure" && forbidden.failure.message,
      "TruSphere doesn't allow FigCraft for this account.",
    );

    // A 503 without FigCraft's code is an outage, not the feature being off.
    const outage = yield* answer(
      new SignedHttpError({ reason: "refused", message: "503", status: 503 }),
    );
    assert.strictEqual(
      outage._tag === "Failure" && outage.failure.message,
      "TruSphere couldn't sign in to FigCraft (HTTP 503).",
    );

    const unreachable = yield* answer(
      new SignedHttpError({ reason: "unreachable", message: "down" }),
    );
    assert.strictEqual(unreachable._tag === "Failure" && unreachable.failure._tag, "StudioError");
  }),
);

it.effect("refuses while Studio is off, without asking TruSphere", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup(() => Effect.succeed(grant("t")), { enabled: false });
    const result = yield* Effect.result(service.session);
    assert.strictEqual(result._tag === "Failure" && result.failure._tag, "StudioError");
    assert.strictEqual(sent.length, 0);
  }),
);
