import * as GCP from "@alchemy.run/gcp";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as kms from "@distilled.cloud/gcp/cloudkms_v1";
import * as Effect from "effect/Effect";
import { expectProbe } from "../bindingHost.ts";
import KmsBindingsHost, { Cipher, MacKey } from "./fixtures/bindings-host.ts";

const testOptions = { providers: GCP.providers() };
const { test, beforeAll, afterAll } = Test.make(testOptions);
const sharedStack = Core.scratchStack(testOptions, "KmsBindings");

let baseUrl: string;
let keyName: string;
let hostAccount: string;
let macKeyName: string;

/** The roles the host's service account holds on a key. */
const hostRoles = (resource: string) =>
  kms.getIamPolicyProjectsLocationsKeyRingsCryptoKeys({ resource }).pipe(
    Effect.map((policy) =>
      (policy.bindings ?? [])
        .filter((binding) => (binding.members ?? []).includes(`serviceAccount:${hostAccount}`))
        .map((binding) => binding.role)
        .sort(),
    ),
  );

describe(
  "KMS Bindings",
  { tags: ["provider:gcp", "provider:gcp:kms", "provider:gcp:run", "live"] },
  () => {
    beforeAll(
      Effect.gen(function* () {
        yield* sharedStack.destroy();
        const out = yield* sharedStack.deploy(
          Effect.gen(function* () {
            const host = yield* KmsBindingsHost;
            const key = yield* Cipher;
            const macKey = yield* MacKey;
            return {
              uri: host.uri,
              serviceAccount: host.serviceAccount,
              key: key.name,
              macKey: macKey.name,
            };
          }),
        );
        baseUrl = out.uri!;
        keyName = out.key;
        hostAccount = out.serviceAccount!;
        macKeyName = out.macKey;
      }),
      { timeout: 900_000 },
    );

    afterAll(sharedStack.destroy(), { timeout: 600_000 });

    describe("Encrypt / Decrypt", () => {
      test.provider(
        "round-trip as the host's service account, granted on the key only",
        (_stack) =>
          Effect.gen(function* () {
            const out = yield* expectProbe<{
              plaintext: string;
              ciphertext: string;
              decrypted: string;
            }>(baseUrl, "roundTrip");
            expect(out.ciphertext).not.toEqual(out.plaintext);
            expect(out.decrypted).toEqual(out.plaintext);

            expect(yield* hostRoles(keyName)).toEqual([
              "roles/cloudkms.cryptoKeyDecrypter",
              "roles/cloudkms.cryptoKeyEncrypter",
            ]);
          }),
        {
          tags: ["provider:gcp", "provider:gcp:kms", "live"],
          timeout: 600_000,
        },
      );
    });

    describe("MacSign / MacVerify", () => {
      test.provider(
        "a version's MAC checks for its message only, granted on the key only",
        (_stack) =>
          Effect.gen(function* () {
            const out = yield* expectProbe<{ signed: boolean; same: boolean; other: boolean }>(
              baseUrl,
              "mac",
            );
            expect(out).toEqual({ signed: true, same: true, other: false });
            expect(yield* hostRoles(macKeyName)).toEqual([
              "roles/cloudkms.signer",
              "roles/cloudkms.verifier",
            ]);
          }),
        {
          tags: ["provider:gcp", "provider:gcp:kms", "live"],
          timeout: 600_000,
        },
      );
    });
  },
);
