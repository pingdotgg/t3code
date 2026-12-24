import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

// Relay (DPoP) environments authorize through services only the connection runtime provides.
export function inEnvironmentSpeechRuntime<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
) {
  return AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
    Effect.flatMap((context) => Effect.provide(effect, context)),
  );
}

export function runEnvironmentSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  options?: Effect.RunOptions,
): Promise<A> {
  return Effect.runPromise(inEnvironmentSpeechRuntime(effect), options);
}
