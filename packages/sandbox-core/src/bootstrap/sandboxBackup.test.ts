import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { signSandboxBackupToken, verifySandboxBackupToken } from "./sandboxBackup.ts";

describe("sandbox backup token", () => {
  const key = Redacted.make("backup-key");
  const environmentId = EnvironmentId.make("env-0123456789abcdef01234567");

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
});
