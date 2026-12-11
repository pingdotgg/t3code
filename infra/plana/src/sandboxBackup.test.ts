import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { signSandboxBackupToken, verifySandboxBackupToken } from "./sandboxBackup.ts";

describe("sandbox backup token", () => {
  const key = Redacted.make("backup-key");
  const environmentId = EnvironmentId.make("env-0123456789abcdef01234567");
  const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

  it.effect("names the account it was signed for", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, environmentId);
      expect(yield* verifySandboxBackupToken(key, token)).toBe(environmentId);
      expect(yield* signSandboxBackupToken(key, environmentId)).toBe(token);
    }),
  );

  it.effect("rejects another account's id, another key, and malformed tokens", () =>
    Effect.gen(function* () {
      const token = yield* signSandboxBackupToken(key, environmentId);
      const mac = token.slice(token.lastIndexOf("."));
      expect(yield* verifySandboxBackupToken(key, `env-ffffffffffffffffffffffff${mac}`)).toBe(
        undefined,
      );
      expect(yield* verifySandboxBackupToken(Redacted.make("other-key"), token)).toBe(undefined);
      for (const malformed of ["", environmentId, `${environmentId}.zz`, mac]) {
        expect(yield* verifySandboxBackupToken(key, malformed)).toBe(undefined);
      }
    }),
  );

  it.effect("signs with domain prefix and accepts legacy bare-id tokens", () =>
    Effect.gen(function* () {
      const mac = yield* Mac.Mac;
      const encoder = new TextEncoder();
      const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));

      const signed = yield* signSandboxBackupToken(key, environmentId);
      const prefixed = yield* mac.sign(
        macKey,
        encoder.encode(`sandbox-backup-v1:${environmentId}`),
      );
      expect(signed).toBe(`${environmentId}.${Hex.encode(prefixed)}`);

      // Legacy tokens persisted on sandboxes provisioned before domain separation must still verify.
      const legacySig = yield* mac.sign(macKey, encoder.encode(environmentId));
      const legacyToken = `${environmentId}.${Hex.encode(legacySig)}`;
      expect(legacyToken).not.toBe(signed);
      expect(yield* verifySandboxBackupToken(key, legacyToken)).toBe(environmentId);

      // Forged, wrong-key, wrong-domain, and malformed legacy tokens must still fail.
      expect(yield* verifySandboxBackupToken(Redacted.make("other-key"), legacyToken)).toBe(
        undefined,
      );
      expect(
        yield* verifySandboxBackupToken(
          key,
          `env-ffffffffffffffffffffffff.${Hex.encode(legacySig)}`,
        ),
      ).toBe(undefined);
      const otherDomainSig = yield* mac.sign(macKey, encoder.encode(`other-v1:${environmentId}`));
      expect(
        yield* verifySandboxBackupToken(key, `${environmentId}.${Hex.encode(otherDomainSig)}`),
      ).toBe(undefined);

      // Even a validly signed payload that fails EnvironmentId decoding is rejected.
      const badId = "   ";
      const badIdSig = yield* mac.sign(macKey, encoder.encode(`sandbox-backup-v1:${badId}`));
      expect(yield* verifySandboxBackupToken(key, `${badId}.${Hex.encode(badIdSig)}`)).toBe(
        undefined,
      );
      const badIdLegacySig = yield* mac.sign(macKey, encoder.encode(badId));
      expect(yield* verifySandboxBackupToken(key, `${badId}.${Hex.encode(badIdLegacySig)}`)).toBe(
        undefined,
      );
    }).pipe(Effect.provide(layerMac)),
  );
});
