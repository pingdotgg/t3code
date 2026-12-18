import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useEnvironmentQuery } from "./query";

const launchers = Atom.make(
  Effect.promise(() => window.desktopBridge?.machineLaunchers?.list() ?? Promise.resolve([])),
).pipe(Atom.keepAlive, Atom.withLabel("desktop:machine-launchers"));

export function useMachineLaunchers() {
  return useEnvironmentQuery(window.desktopBridge?.machineLaunchers ? launchers : null);
}
