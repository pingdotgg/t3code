import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";

type FillSecret = (value: string) => boolean;
const pendingRequests = new Map<string, Set<FillSecret>>();

/** The thread a pasted key can answer a secret request card in. */
export const secretRequestScope = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

/**
 * apps/web's fillPendingSecretRequest: a key pasted alone into the composer fills the newest open
 * secret request card of its thread that still has an empty secret field. False when none takes it.
 */
export const fillPendingSecretRequest = (scope: string, value: string) => {
  const requests = pendingRequests.get(scope);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
};

/** Registers a mounted card as a paste target while `accepts`; emits each value it takes. */
export const RegisterSecretRequestFill = Mount.makeStream(
  "t3/SecretRequestFill",
  { args: { scope: Schema.String, accepts: Schema.Boolean } },
  (_host: HTMLElement, initial, changes) =>
    Stream.callback<Redacted.Redacted<string>>(
      Effect.fnUntraced(function* (queue) {
        let latest = initial;
        const fill: FillSecret = (value) => {
          if (!latest.accepts) return false;
          // Until the card re-renders, it takes no second key into the same field.
          latest = { ...latest, accepts: false };
          Queue.offerUnsafe(queue, Redacted.make(value));
          return true;
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const requests = pendingRequests.get(initial.scope) ?? new Set<FillSecret>();
            pendingRequests.set(initial.scope, requests.add(fill));
            return requests;
          }),
          (requests) =>
            Effect.sync(() => {
              requests.delete(fill);
              if (requests.size === 0 && pendingRequests.get(initial.scope) === requests) {
                pendingRequests.delete(initial.scope);
              }
            }),
        );
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            latest = args;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
