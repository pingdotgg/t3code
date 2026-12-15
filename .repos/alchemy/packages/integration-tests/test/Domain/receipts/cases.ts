import type * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";

/** What each case found: `true`, or what went wrong. */
export type CaseResults = Record<string, true | string>;

/** The cases every ReceiptKey passes, whatever signs its receipts. */
export const caseNames = [
  "a signature checks for the write it signed",
  "another process checks it too",
  "it does not check for a later version",
  "it does not check for another stream",
  "a tampered signature does not check",
  "another key's signature does not check",
  "text that is not a signature does not check",
] as const;

const write = { stream: "Account/a-1", version: 3 };

const check = (found: boolean, otherwise: string): true | string => (found ? true : otherwise);

/** Flip one character of the signature's last part. */
const tamper = (signature: string) => {
  const at = signature.length - 2;
  const flipped = signature[at] === "A" ? "B" : "A";
  return signature.slice(0, at) + flipped + signature.slice(at + 1);
};

/**
 * Run every case against a ReceiptKey as two processes have it (`one`,
 * `two`: built apart, so neither shares the other's memory), and a
 * signature from another key (`foreign`).
 */
export const runReceiptCases = Effect.fn(function* (keys: {
  readonly one: Domain.ReceiptKey["Service"];
  readonly two: Domain.ReceiptKey["Service"];
  readonly foreign: Domain.ReceiptKey["Service"];
}) {
  const results: CaseResults = {};
  const run = <R>(
    name: (typeof caseNames)[number],
    body: Effect.Effect<true | string, unknown, R>,
  ) =>
    body.pipe(
      Effect.catchCause((cause) => Effect.succeed(`failed: ${String(cause)}`)),
      Effect.map((result) => {
        results[name] = result;
      }),
    );
  const verify = (key: Domain.ReceiptKey["Service"], to: typeof write, signature: string) =>
    key.verify(to, signature).pipe(Effect.orElseSucceed(() => false));
  const signature = yield* keys.one.sign(write);

  yield* run(
    "a signature checks for the write it signed",
    Effect.map(verify(keys.one, write, signature), (ok) => check(ok, `rejected ${signature}`)),
  );
  yield* run(
    "another process checks it too",
    Effect.map(verify(keys.two, write, signature), (ok) => check(ok, `rejected ${signature}`)),
  );
  yield* run(
    "it does not check for a later version",
    Effect.map(verify(keys.two, { ...write, version: 4 }, signature), (ok) =>
      check(!ok, "accepted for version 4"),
    ),
  );
  yield* run(
    "it does not check for another stream",
    Effect.map(verify(keys.two, { ...write, stream: "Account/a-2" }, signature), (ok) =>
      check(!ok, "accepted for Account/a-2"),
    ),
  );
  yield* run(
    "a tampered signature does not check",
    Effect.map(verify(keys.two, write, tamper(signature)), (ok) =>
      check(!ok, "accepted a tampered signature"),
    ),
  );
  yield* run(
    "another key's signature does not check",
    Effect.flatMap(keys.foreign.sign(write), (other) =>
      Effect.map(verify(keys.two, write, other), (ok) => check(!ok, `accepted ${other}`)),
    ),
  );
  yield* run(
    "text that is not a signature does not check",
    Effect.map(verify(keys.two, write, "not a signature!"), (ok) =>
      check(!ok, "accepted plain text"),
    ),
  );
  return results;
});
