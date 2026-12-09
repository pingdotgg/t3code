import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProxyIdentity from "./ProxyIdentity.ts";
import { type Gateway, makeGateway, proxySignInPolicy } from "./proxyIdentity.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerProxyIdentity = (gateway: Gateway) =>
  ProxyIdentity.layer.pipe(
    Layer.provide(gateway.layerHttp),
    Layer.provide(ManagedPolicy.layerTest(proxySignInPolicy(gateway))),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-proxy-identity-test-" })),
  );

const identify = Effect.fn("identify")(function* (
  gateway: Gateway,
  input: Omit<Parameters<Gateway["sign"]>[0], "now">,
) {
  const proxyIdentity = yield* ProxyIdentity.ProxyIdentity;
  return yield* proxyIdentity.identify({
    headers: { [gateway.header]: gateway.sign({ ...input, now: yield* Clock.currentTimeMillis }) },
  } as never);
});

const refusal = (gateway: Gateway, input: Omit<Parameters<Gateway["sign"]>[0], "now">) =>
  identify(gateway, input).pipe(
    Effect.flip,
    Effect.map((error) => `${error._tag}:${"reason" in error ? error.reason : ""}`),
  );

const mapsAssignedPerson = (kind: Gateway["provider"]["kind"]) => {
  const gateway = makeGateway(kind);
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const alice = yield* identify(gateway, { sub: "alice", expiresInSeconds: 120 });
    assert.deepStrictEqual(alice.scopes, [...AuthStandardClientScopes]);
    assert.strictEqual(alice.label, "alice@example.com");
    assert.strictEqual(
      alice.expiresAt.epochMilliseconds,
      Math.floor(now / 1_000) * 1_000 + 120_000,
    );

    const bob = yield* identify(gateway, { sub: "bob" });
    assert.deepStrictEqual(bob.scopes, ["orchestration:read"]);
    assert.notStrictEqual(bob.principalId, alice.principalId);
    // The same person is the same principal on every request, and the key is fetched once.
    assert.strictEqual((yield* identify(gateway, { sub: "alice" })).principalId, alice.principalId);
    assert.lengthOf(gateway.fetches, 1);
    // Neither the subject nor the email is the principal.
    assert.notInclude(alice.principalId, "alice");
  }).pipe(Effect.provide(layerProxyIdentity(gateway)));
};

const followsKeyRotation = (kind: Gateway["provider"]["kind"]) => {
  const gateway = makeGateway(kind);
  return Effect.gen(function* () {
    yield* identify(gateway, { sub: "alice" });
    assert.lengthOf(gateway.fetches, 1);

    // A key the provider rotates in is fetched at once.
    gateway.rotate();
    yield* identify(gateway, { sub: "alice" });
    assert.lengthOf(gateway.fetches, 2);

    // One forged id is asked about. For a minute after that answer, others are refused from
    // memory, and so would a real key that rotated in during it.
    const forged = "ProxyIdentityDeniedError:unknown_key";
    assert.strictEqual(yield* refusal(gateway, { sub: "alice", forgedKid: "forged-1" }), forged);
    assert.lengthOf(gateway.fetches, 3);
    assert.strictEqual(yield* refusal(gateway, { sub: "alice", forgedKid: "forged-2" }), forged);
    assert.strictEqual(yield* refusal(gateway, { sub: "alice", forgedKid: "forged-1" }), forged);
    assert.lengthOf(gateway.fetches, 3);

    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* refusal(gateway, { sub: "alice", forgedKid: "forged-3" }), forged);
    assert.lengthOf(gateway.fetches, 4);
  }).pipe(Effect.provide(layerProxyIdentity(gateway)));
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ProxyIdentity", (it) => {
  it.effect("maps the person a load balancer signed in to their assignment", () =>
    mapsAssignedPerson("aws-alb"),
  );
  it.effect("maps the person Cloudflare Access signed in to their assignment", () =>
    mapsAssignedPerson("cloudflare-access"),
  );
  it.effect("maps the person Google IAP signed in to their assignment", () =>
    mapsAssignedPerson("google-iap"),
  );

  it.effect("refuses an assertion that is not this deployment's, or names nobody assigned", () => {
    const alb = makeGateway("aws-alb");
    const cloudflare = makeGateway("cloudflare-access");
    const iap = makeGateway("google-iap");
    const denied = (reason: string) => `ProxyIdentityDeniedError:${reason}`;
    return Effect.gen(function* () {
      const albCases = [
        [{ sub: "mallory" }, denied("unassigned")],
        // Subjects are exact: another case is another person.
        [{ sub: "Alice" }, denied("unassigned")],
        [
          {
            sub: "alice",
            header: {
              signer:
                "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/other/ffffffffffffffff",
            },
          },
          denied("header"),
        ],
        [{ sub: "alice", header: { client: "anotherclient" } }, denied("header")],
        [
          {
            sub: "alice",
            header: { iss: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Other" },
          },
          denied("header"),
        ],
        [
          {
            sub: "alice",
            claims: { iss: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Other" },
          },
          denied("claims"),
        ],
        [{ sub: "alice", header: { alg: "HS256" } }, denied("algorithm")],
        // A key id is a path segment of the key URL; one that is not a plain id never parses.
        [{ sub: "alice", header: { kid: "../../other-host" } }, denied("malformed")],
        [{ sub: "alice", expiresInSeconds: -1 }, "ProxyAssertionRequiredError:expired"],
      ] as const;
      for (const [input, expected] of albCases) {
        assert.strictEqual(yield* refusal(alb, input), expected, JSON.stringify(input));
      }
      const proxyIdentity = yield* ProxyIdentity.ProxyIdentity;
      const withHeader = (value: string | undefined) =>
        proxyIdentity
          .identify({ headers: value === undefined ? {} : { [alb.header]: value } } as never)
          .pipe(
            Effect.flip,
            Effect.map((error) => `${error._tag}:${"reason" in error ? error.reason : ""}`),
          );
      const valid = alb.sign({ sub: "alice", now: yield* Clock.currentTimeMillis });
      assert.strictEqual(yield* withHeader(undefined), "ProxyAssertionRequiredError:missing");
      // A repeated header reaches the server joined with a comma.
      assert.strictEqual(yield* withHeader(`${valid}, ${valid}`), denied("duplicate"));
      assert.strictEqual(yield* withHeader("not-a-jwt"), denied("malformed"));
      assert.strictEqual(yield* withHeader(`${valid.slice(0, -6)}AAAAA=`), denied("signature"));
    }).pipe(
      Effect.provide(layerProxyIdentity(alb)),
      Effect.andThen(
        Effect.gen(function* () {
          assert.strictEqual(
            yield* refusal(cloudflare, { sub: "alice", claims: { aud: ["another-application"] } }),
            denied("claims"),
          );
          // A service token carries no user.
          assert.strictEqual(yield* refusal(cloudflare, { sub: "" }), denied("unassigned"));
        }).pipe(Effect.provide(layerProxyIdentity(cloudflare))),
      ),
      Effect.andThen(
        refusal(iap, {
          sub: "alice",
          claims: { aud: "/projects/1/global/backendServices/2" },
        }).pipe(
          Effect.map((result) => assert.strictEqual(result, denied("claims"))),
          Effect.provide(layerProxyIdentity(iap)),
        ),
      ),
    );
  });

  // One key per id for a load balancer, a whole key set for the others.
  it.effect("follows a load balancer's key rotation without fetching for forged key ids", () =>
    followsKeyRotation("aws-alb"),
  );
  it.effect("follows a key set's rotation without fetching for forged key ids", () =>
    followsKeyRotation("google-iap"),
  );

  it.effect("reads a load balancer's issuer and expiry from its signed header", () => {
    // GovCloud publishes keys in a bucket, not on the regional key host.
    const gateway = makeGateway("aws-alb", { govCloud: true });
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const alice = yield* identify(gateway, {
        sub: "alice",
        userInfoOnly: true,
        expiresInSeconds: 90,
      });
      assert.strictEqual(
        alice.expiresAt.epochMilliseconds,
        Math.floor(now / 1_000) * 1_000 + 90_000,
      );
      assert.match(gateway.fetches[0] ?? "", /^https:\/\/s3-us-gov-west-1\.amazonaws\.com\//);

      const expired = "ProxyAssertionRequiredError:expired";
      const denied = "ProxyIdentityDeniedError:claims";
      const seconds = Math.floor(now / 1_000);
      assert.strictEqual(
        yield* refusal(gateway, { sub: "alice", userInfoOnly: true, expiresInSeconds: -1 }),
        expired,
      );
      // Where both state an expiry the earlier one holds, whichever part carries it.
      assert.strictEqual(
        yield* refusal(gateway, { sub: "alice", header: { exp: seconds - 1 } }),
        expired,
      );
      assert.strictEqual(
        yield* refusal(gateway, { sub: "alice", claims: { exp: seconds - 1 } }),
        expired,
      );
      // AWS documents the header expiry in quotes; digits in a string are read as seconds.
      const quoted = yield* identify(gateway, {
        sub: "alice",
        userInfoOnly: true,
        header: { exp: String(seconds + 45) },
      });
      assert.strictEqual(quoted.expiresAt.epochMilliseconds, (seconds + 45) * 1_000);
      // An expiry that is not a time does not parse, and none anywhere leaves nothing to
      // lease against.
      assert.strictEqual(
        yield* refusal(gateway, { sub: "alice", userInfoOnly: true, header: { exp: "soon" } }),
        "ProxyIdentityDeniedError:malformed",
      );
      assert.strictEqual(
        yield* refusal(gateway, { sub: "alice", userInfoOnly: true, header: { exp: undefined } }),
        denied,
      );
    }).pipe(Effect.provide(layerProxyIdentity(gateway)));
  });

  it.effect(
    "asks again for a key its endpoint says not to cache, and stops for one it withdrew",
    () => {
      const gateway = makeGateway("aws-alb");
      return Effect.gen(function* () {
        // Good for the request that fetched it, and fetched again for the next.
        for (const cacheControl of ["max-age=0", "no-cache", "no-store, max-age=600"]) {
          gateway.setCacheControl(cacheControl);
          const before = gateway.fetches.length;
          yield* identify(gateway, { sub: "alice" });
          yield* identify(gateway, { sub: "alice" });
          assert.strictEqual(gateway.fetches.length - before, 2, cacheControl);
        }

        // A cached key outlives its hour and the provider has retired it: one question, then
        // nothing more for that id until the interval is over.
        gateway.setCacheControl("max-age=86400");
        yield* identify(gateway, { sub: "alice" });
        yield* TestClock.adjust("61 minutes");
        gateway.withdraw();
        const asked = gateway.fetches.length;
        const unknown = "ProxyIdentityDeniedError:unknown_key";
        assert.strictEqual(yield* refusal(gateway, { sub: "alice" }), unknown);
        assert.strictEqual(yield* refusal(gateway, { sub: "alice" }), unknown);
        assert.strictEqual(gateway.fetches.length - asked, 1);
      }).pipe(Effect.provide(layerProxyIdentity(gateway)));
    },
  );

  it.effect("grants nothing while the signing keys are unavailable", () => {
    const gateway = makeGateway("aws-alb");
    const unavailable = "ProxyVerifierUnavailableError:";
    return Effect.gen(function* () {
      gateway.setAvailable(false);
      assert.strictEqual(yield* refusal(gateway, { sub: "alice" }), unavailable);

      gateway.setAvailable(true);
      yield* TestClock.adjust("10 seconds");
      yield* identify(gateway, { sub: "alice" });

      // A cached key is trusted for an hour at most, whatever lifetime its endpoint names.
      gateway.setAvailable(false);
      yield* TestClock.adjust("59 minutes");
      yield* identify(gateway, { sub: "alice" });
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(yield* refusal(gateway, { sub: "alice" }), unavailable);
    }).pipe(Effect.provide(layerProxyIdentity(gateway)));
  });
});
