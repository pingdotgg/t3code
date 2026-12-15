/**
 * Receipt keys: what each signature checks for, and how often a kept-key
 * signer calls its key service. The key service here counts its calls,
 * standing in for KMS; `test/AWS/Domain` and `test/GCP/Domain` run the same
 * cases against the real ones.
 */
import * as Domain from "@alchemy.run/domain";
import { keptReceiptKey, ReceiptKeyError } from "@alchemy.run/domain/ReceiptKey";
import { describe, expect, it } from "@alchemy.run/test";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { type CaseResults, caseNames, runReceiptCases } from "./receipts/cases.ts";

/** Every case's results, from keys that read no runtime. */
const casesOf = (keys: Parameters<typeof runReceiptCases>[0]) =>
  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- these keys read no runtime
  runReceiptCases(keys) as Effect.Effect<CaseResults>;

const passed = Object.fromEntries(caseNames.map((name) => [name, true]));

/** A ReceiptKey as a freshly built Layer has it: one process's memory. */
const build = (layer: Layer.Layer<Domain.ReceiptKey>) =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* Domain.ReceiptKey;
    }),
    layer,
  );

const secret = (text: string) => build(Domain.SecretReceiptKey(Redacted.make(text)));

/** A key service that counts what it is asked. It wraps a key as an id only it can resolve. */
const keyService = () => {
  const wrapped = new Map<string, Uint8Array<ArrayBuffer>>();
  const calls = { make: 0, unwrap: 0 };
  const idOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16)).join("");
  return {
    calls,
    /** One process's signer over the service: its memory is its own. */
    process: (keep?: Duration.Input) =>
      keptReceiptKey({
        keep,
        make: Effect.sync(() => {
          calls.make++;
          const key = crypto.getRandomValues(new Uint8Array(32));
          const id = crypto.getRandomValues(new Uint8Array(16));
          wrapped.set(idOf(id), key);
          return { key, wrapped: id };
        }),
        unwrap: (id) =>
          Effect.suspend(() => {
            calls.unwrap++;
            const key = wrapped.get(idOf(id));
            return key === undefined
              ? Effect.fail(ReceiptKeyError.make({ reason: "not a key this service wrapped" }))
              : Effect.succeed(key);
          }),
      }),
  };
};

const write = (version: number) => ({ stream: "Account/a-1", version });

/** Whether a key accepts a signature, an error counting as no. */
const accepts = (
  key: Domain.ReceiptKey["Service"],
  to: { stream: string; version: number },
  sig: string,
) =>
  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- these keys read no runtime
  key.verify(to, sig).pipe(Effect.orElseSucceed(() => false)) as Effect.Effect<boolean>;

// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- these keys read no runtime
const sign = (key: Domain.ReceiptKey["Service"], to: { stream: string; version: number }) =>
  key.sign(to) as Effect.Effect<string, ReceiptKeyError>;

describe("Domain receipt keys", { tags: ["unit", "local"] }, () => {
  it.live("a secret key passes every receipt case", () =>
    Effect.gen(function* () {
      const results = yield* casesOf({
        one: yield* secret("receipt-secret"),
        two: yield* secret("receipt-secret"),
        foreign: yield* secret("another-secret"),
      });
      expect(results).toEqual(passed);
    }),
  );

  it.live("a kept-key signer passes every receipt case", () =>
    Effect.gen(function* () {
      const service = keyService();
      const results = yield* casesOf({
        one: service.process(),
        two: service.process(),
        foreign: keyService().process(),
      });
      expect(results).toEqual(passed);
    }),
  );

  it.live("a process signs every receipt with one call, and another checks them with one", () =>
    Effect.gen(function* () {
      const service = keyService();
      const one = service.process();
      const signatures = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (version) =>
        sign(one, write(version)),
      );
      expect(service.calls).toEqual({ make: 1, unwrap: 0 });

      const two = service.process();
      const checked = yield* Effect.forEach(signatures, (sig, i) =>
        accepts(two, write(i + 1), sig),
      );
      expect(checked.every(Boolean)).toBe(true);
      // The signer had its own key in memory: only the other process unwrapped it, once.
      expect(service.calls).toEqual({ make: 1, unwrap: 1 });
    }),
  );

  it.effect("a signing key is kept no longer than `keep`, and its receipts still check", () =>
    Effect.gen(function* () {
      const service = keyService();
      const one = service.process("1 minute");
      const first = yield* sign(one, write(1));
      yield* sign(one, write(2));
      expect(service.calls).toEqual({ make: 1, unwrap: 0 });

      yield* TestClock.adjust("2 minutes");

      // A new receipt gets a new key, and the old key is unwrapped again to check an old receipt.
      yield* sign(one, write(3));
      expect(service.calls).toEqual({ make: 2, unwrap: 0 });
      expect(yield* accepts(one, write(1), first)).toBe(true);
      expect(service.calls).toEqual({ make: 2, unwrap: 1 });
    }),
  );

  it.live("only a signature of the kept-key shape reaches the key service", () =>
    Effect.gen(function* () {
      const service = keyService();
      const one = service.process();
      const fromSecret = yield* sign(yield* secret("receipt-secret"), write(1));
      for (const sig of [fromSecret, "k1.", "k1.abc", "k1.abc.def.ghi", "not a signature!"]) {
        expect(yield* accepts(one, write(1), sig)).toBe(false);
      }
      expect(service.calls).toEqual({ make: 0, unwrap: 0 });

      // A well-formed signature over a key the service never wrapped costs one call, and fails.
      const forged = `k1.${"A".repeat(22)}.${"A".repeat(43)}`;
      expect(yield* accepts(one, write(1), forged)).toBe(false);
      expect(service.calls).toEqual({ make: 0, unwrap: 1 });
    }),
  );
});
