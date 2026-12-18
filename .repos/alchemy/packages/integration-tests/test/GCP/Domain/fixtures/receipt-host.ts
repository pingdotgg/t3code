import * as Domain from "@alchemy.run/domain";
import * as DomainGCP from "@alchemy.run/domain/GCP";
import * as GCP from "@alchemy.run/gcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import { runReceiptCases } from "../../../Domain/receipts/cases.ts";
import { serveProbes } from "../../bindingHost.ts";
import { KEY_RING_ID, kmsTestId } from "../../KMS/common.ts";

const ring = GCP.KMS.KeyRing("Keys", { keyRingId: KEY_RING_ID, location: "us-central1" });

/** The Cloud KMS key `KmsReceiptKey` wraps signing keys under. */
export const ReceiptRootKey = Effect.gen(function* () {
  const keyRing = yield* ring;
  return yield* GCP.KMS.CryptoKey("ReceiptRootKey", {
    keyRing: keyRing.name,
    cryptoKeyId: kmsTestId("receipt-root"),
  });
});

/** The MAC key version `KmsMacReceiptKey` signs receipts inside. */
export const ReceiptMacVersion = Effect.gen(function* () {
  const keyRing = yield* ring;
  const key = yield* GCP.KMS.CryptoKey("ReceiptMacKey", {
    keyRing: keyRing.name,
    cryptoKeyId: kmsTestId("receipt-mac"),
    purpose: "MAC",
    versionTemplate: { algorithm: "HMAC_SHA256" },
    skipInitialVersionCreation: true,
  });
  return yield* GCP.KMS.CryptoKeyVersion("ReceiptMacVersion", { cryptoKey: key.name });
});

/** Each probe runs the receipt cases against one ReceiptKey and answers with what each found. */
export default class DomainReceiptHost extends GCP.Function<DomainReceiptHost>()(
  "DomainReceiptHost",
  { main: import.meta.url, invokerIamDisabled: true },
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    // Each build is a process of its own: nothing it keeps in memory is shared.
    const keyOf = <R>(layer: Layer.Layer<Domain.ReceiptKey, never, R>) =>
      Layer.buildWithScope(layer, scope).pipe(
        Effect.map((context) => Context.get(context, Domain.ReceiptKey)),
      );
    const foreign = yield* keyOf(Domain.SecretReceiptKey(Redacted.make("receipt-host-secret")));
    const mac = DomainGCP.KmsMacReceiptKey(ReceiptMacVersion);
    const kept = DomainGCP.KmsReceiptKey(ReceiptRootKey);
    const macKeys = { one: yield* keyOf(mac), two: yield* keyOf(mac), foreign };
    const keptKeys = { one: yield* keyOf(kept), two: yield* keyOf(kept), foreign };
    return {
      fetch: serveProbes({
        mac: runReceiptCases(macKeys),
        kept: runReceiptCases(keptKeys),
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        GCP.KMS.EncryptHttp,
        GCP.KMS.DecryptHttp,
        GCP.KMS.MacSignHttp,
        GCP.KMS.MacVerifyHttp,
      ),
    ),
  ),
) {}
