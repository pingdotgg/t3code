import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { signPolicyReadToken, verifyPolicyReadToken } from "./planaPolicyToken.ts";

describe("planaPolicyToken", () => {
  const keyA = Redacted.make("signing-secret-a");
  const keyB = Redacted.make("signing-secret-b");

  it.effect("signs and verifies an org- and user-scoped policy read token", () =>
    Effect.gen(function* () {
      const token = yield* signPolicyReadToken(keyA, { orgId: "org_acme", userId: "user_123" });
      const verified = yield* verifyPolicyReadToken(keyA, token);
      expect(verified).toEqual({ orgId: "org_acme", userId: "user_123" });
    }),
  );

  it.effect("rejects wrong keys, tampered payloads, and malformed tokens", () =>
    Effect.gen(function* () {
      const token = yield* signPolicyReadToken(keyA, { orgId: "org_acme", userId: "user_123" });
      expect(yield* verifyPolicyReadToken(keyB, token)).toBeUndefined();

      const [, sig] = token.split(".");
      const tampered = `${Buffer.from(JSON.stringify({ orgId: "org_other", userId: "user_123" })).toString("base64url")}.${sig}`;
      expect(yield* verifyPolicyReadToken(keyA, tampered)).toBeUndefined();
      expect(yield* verifyPolicyReadToken(keyA, "not-a-token")).toBeUndefined();
      expect(yield* verifyPolicyReadToken(keyA, ".deadbeef")).toBeUndefined();
    }),
  );
});
