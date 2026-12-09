import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import * as SandboxEnsure from "../relay/sandboxEnsure.ts";
import { createRuntimeCommand } from "./runtime.ts";

export function createSandboxEnsureAtoms<R, E>(
  runtime: Atom.AtomRuntime<SandboxEnsure.SandboxEnsure | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(
      SandboxEnsure.SandboxEnsure.pipe(
        Effect.tap((sandboxEnsure) => sandboxEnsure.ensure.pipe(Effect.forkScoped)),
        Effect.map((sandboxEnsure) => SubscriptionRef.changes(sandboxEnsure.state)),
      ),
    ),
    { initialValue: SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE },
  );
  const stateValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(stateAtom), () => SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE),
  ).pipe(Atom.withLabel("sandbox-ensure-value"));

  const retry = createRuntimeCommand(runtime, {
    label: "sandbox-ensure:retry",
    concurrency: { mode: "singleFlight", key: () => "retry" },
    execute: (_input: void) =>
      SandboxEnsure.SandboxEnsure.pipe(Effect.flatMap((sandboxEnsure) => sandboxEnsure.retry)),
  });

  return {
    stateAtom,
    stateValueAtom,
    retry,
  };
}
