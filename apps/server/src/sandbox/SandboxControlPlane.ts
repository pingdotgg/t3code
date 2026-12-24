/**
 * Sandboxes through an sbxctl control plane. The requests and parsers live in
 * `@t3tools/shared/sandbox/controlPlane`, shared with the mobile app, which asks the control
 * plane itself; this runs them as Effects, failing with what the control plane said.
 */
import { SandboxOperationError } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export * from "@t3tools/shared/sandbox/controlPlane";

const isSandboxOperationError = Schema.is(SandboxOperationError);

const toOperationError = (cause: unknown) =>
  isSandboxOperationError(cause)
    ? cause
    : new SandboxOperationError({
        message: cause instanceof Error ? cause.message : String(cause),
      });

/** A control plane request as an Effect; interrupting it aborts the request. */
export const fromControlPlanePromise = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: toOperationError });
