import * as AWS from "@alchemy.run/aws";
import * as Domain from "@alchemy.run/domain";
import * as DomainAWS from "@alchemy.run/domain/AWS";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import { runReceiptCases } from "../../../Domain/receipts/cases.ts";

/** The KMS HMAC key `KmsMacReceiptKey` signs receipts inside. */
export const ReceiptMacKey = AWS.KMS.Key("ReceiptMacKey", {
  description: "alchemy Domain receipt MAC key test",
  keySpec: "HMAC_256",
  keyUsage: "GENERATE_VERIFY_MAC",
  deletionWindow: "7 days",
});

/** The KMS key `KmsReceiptKey` wraps signing keys under. */
export const ReceiptRootKey = AWS.KMS.Key("ReceiptRootKey", {
  description: "alchemy Domain receipt root key test",
  deletionWindow: "7 days",
});

export class DomainReceiptFunction extends AWS.Lambda.Function<AWS.Lambda.Function>()(
  "DomainReceiptFunction",
) {}

/** `GET /cases/<key>` runs the receipt cases against that ReceiptKey and answers with what each found. */
export default DomainReceiptFunction.make(
  {
    main: import.meta.url,
    functionUrl: true,
    timeout: Duration.seconds(30),
  },
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    // Each build is a process of its own: nothing it keeps in memory is shared.
    const keyOf = <R>(layer: Layer.Layer<Domain.ReceiptKey, never, R>) =>
      Layer.buildWithScope(layer, scope).pipe(
        Effect.map((context) => Context.get(context, Domain.ReceiptKey)),
      );
    const foreign = yield* keyOf(Domain.SecretReceiptKey(Redacted.make("receipt-handler-secret")));
    const mac = DomainAWS.KmsMacReceiptKey(ReceiptMacKey);
    const kept = DomainAWS.KmsReceiptKey(ReceiptRootKey);
    const keys = {
      mac: { one: yield* keyOf(mac), two: yield* keyOf(mac), foreign },
      kept: { one: yield* keyOf(kept), two: yield* keyOf(kept), foreign },
    };
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const [, route, name] = new URL(request.originalUrl).pathname.split("/");
        const pair = name === "mac" ? keys.mac : name === "kept" ? keys.kept : undefined;
        if (route !== "cases" || pair === undefined) {
          return HttpServerResponse.text("Not Found", { status: 404 });
        }
        return yield* HttpServerResponse.json(yield* runReceiptCases(pair));
      }).pipe(Effect.orDie),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        AWS.KMS.GenerateMacHttp,
        AWS.KMS.VerifyMacHttp,
        AWS.KMS.GenerateDataKeyHttp,
        AWS.KMS.DecryptHttp,
      ),
    ),
  ),
);
