import { useAtomValue } from "@effect/atom-react";
import { createBotsEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";

export const botsEnvironment = createBotsEnvironmentAtoms(connectionAtomRuntime);

/** True when at least one connected machine exposes personal or team bots this user can use. */
export const hasBotsAccessAtom = Atom.make<boolean>((get) => {
  const connectedIds = get(connectedEnvironmentIdsAtom);
  for (const environmentId of connectedIds) {
    const result = get(botsEnvironment.list({ environmentId, input: {} }));
    if (AsyncResult.isSuccess(result) && result.value.bots.length > 0) {
      return true;
    }
  }
  return false;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:has-bots-access"));

export function useHasBotsAccess(): boolean {
  return useAtomValue(hasBotsAccessAtom);
}
