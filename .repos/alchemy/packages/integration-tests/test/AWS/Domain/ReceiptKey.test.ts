import * as AWS from "@alchemy.run/aws";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Alchemy from "alchemy";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Schedule from "effect/Schedule";
import { caseNames } from "../../Domain/receipts/cases.ts";
import DomainReceiptFunctionLive, { DomainReceiptFunction } from "./fixtures/receipt-handler.ts";

/** A cases route answered with something other than 200. */
class CasesRequestFailed extends Data.TaggedError("CasesRequestFailed")<{
  readonly status: number;
  readonly body: string;
}> {
  override get message() {
    return `HTTP ${this.status}: ${this.body.slice(0, 2000)}`;
  }
}

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: AWS.providers(),
});

const Stack = Alchemy.Stack(
  "DomainReceiptStack",
  { providers: AWS.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const fn = yield* DomainReceiptFunction;
    return { url: fn.functionUrl.as<string>() };
  }).pipe(Effect.provide(DomainReceiptFunctionLive)),
);

const passed = Object.fromEntries(caseNames.map((name) => [name, true]));

// Receipts signed with KMS: inside KMS, or with signing keys KMS wraps.
describe(
  "Domain receipts signed with KMS",
  { tags: ["provider:aws", "provider:aws:kms", "provider:aws:lambda", "live"] },
  () => {
    const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
    afterAll.skipIf(!!process.env.NO_DESTROY)(destroy(Stack), { timeout: 300_000 });

    const cases = (key: string) =>
      Effect.gen(function* () {
        const { url } = yield* stack;
        return yield* HttpClient.get(`${url.replace(/\/+$/, "")}/cases/${key}`).pipe(
          Effect.flatMap((res) =>
            res.status === 200
              ? res.json
              : Effect.flatMap(res.text, (body) =>
                  Effect.fail(new CasesRequestFailed({ status: res.status, body })),
                ),
          ),
          // A fresh function URL and its role's policy take a while to serve.
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 20 }),
        );
      });

    test(
      "an HMAC key inside KMS passes every receipt case",
      Effect.gen(function* () {
        expect(yield* cases("mac")).toEqual(passed);
      }),
      { timeout: 180_000 },
    );

    test(
      "signing keys KMS wraps pass every receipt case",
      Effect.gen(function* () {
        expect(yield* cases("kept")).toEqual(passed);
      }),
      { timeout: 180_000 },
    );
  },
);
