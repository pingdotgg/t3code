import * as GCP from "@alchemy.run/gcp";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { type CaseResults, caseNames } from "../../Domain/receipts/cases.ts";
import { expectProbe } from "../bindingHost.ts";
import DomainReceiptHost from "./fixtures/receipt-host.ts";

const testOptions = { providers: GCP.providers() };
const { test, beforeAll, afterAll } = Test.make(testOptions);
const sharedStack = Core.scratchStack(testOptions, "DomainReceipts");

let baseUrl: string;

const passed = Object.fromEntries(caseNames.map((name) => [name, true]));

/**
 * Run a key's cases. The host's grants on a fresh key take a while to
 * apply, and until then a case reports the refusal: run again while any
 * case was refused.
 */
const cases = (probe: string) =>
  Effect.suspend(() => expectProbe<CaseResults>(baseUrl, probe)).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("10 seconds"),
      until: (results) =>
        !Object.values(results).some(
          (result) => typeof result === "string" && /forbidden|permission/i.test(result),
        ),
      times: 18,
    }),
  );

// Receipts signed with Cloud KMS: inside Cloud KMS, or with signing keys Cloud KMS wraps.
describe(
  "Domain receipts signed with Cloud KMS",
  { tags: ["provider:gcp", "provider:gcp:kms", "provider:gcp:run", "live"] },
  () => {
    beforeAll(
      Effect.gen(function* () {
        yield* sharedStack.destroy();
        const out = yield* sharedStack.deploy(
          Effect.gen(function* () {
            const host = yield* DomainReceiptHost;
            return { uri: host.uri };
          }),
        );
        baseUrl = out.uri!;
      }),
      { timeout: 900_000 },
    );

    afterAll.skipIf(!!process.env.NO_DESTROY)(sharedStack.destroy(), { timeout: 600_000 });

    test(
      "a MAC key version inside Cloud KMS passes every receipt case",
      Effect.gen(function* () {
        expect(yield* cases("mac")).toEqual(passed);
      }),
      { timeout: 300_000 },
    );

    test(
      "signing keys Cloud KMS wraps pass every receipt case",
      Effect.gen(function* () {
        expect(yield* cases("kept")).toEqual(passed);
      }),
      { timeout: 300_000 },
    );
  },
);
