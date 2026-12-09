import { it, assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PolicyCrypto from "./crypto.ts";

it.effect("computes deterministic policy ETags and compares tokens in constant time", () =>
  Effect.gen(function* () {
    const crypto = yield* PolicyCrypto.PolicyCrypto;

    const docA = { schemaVersion: 1 as const, organization: "Acme" };
    const docB = { schemaVersion: 1 as const, organization: "Beta" };

    const etagA1 = yield* crypto.policyEtag(docA);
    const etagA2 = yield* crypto.policyEtag(docA);
    const etagB = yield* crypto.policyEtag(docB);

    assert.equal(etagA1, etagA2);
    assert.match(etagA1, /^"[0-9a-f]{24}"$/);
    assert.notEqual(etagA1, etagB);

    assert.isTrue(yield* crypto.tokensEqual("secret-token", "secret-token"));
    assert.isFalse(yield* crypto.tokensEqual("secret-token", "secret-tokeN"));
    assert.isFalse(yield* crypto.tokensEqual("secret-token", "short"));
  }).pipe(Effect.provide(PolicyCrypto.layer())),
);
