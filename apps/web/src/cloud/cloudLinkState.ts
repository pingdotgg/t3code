import { useAtomValue } from "@effect/atom-react";
import { AuthRelayReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { type CloudLinkTarget, createCloudLinkStateAtom } from "@t3tools/client-runtime/cloud-link";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import * as Cause from "effect/Cause";
import { useGT, useMessages } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { isWindowInView, subscribeWindowInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { usePrimaryEnvironmentId } from "../state/environments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { hasCloudPublicConfig } from "./publicConfig";

export const cloudLinkStateAtom = createCloudLinkStateAtom(connectionAtomRuntime);

const EMPTY_CLOUD_LINK_STATE_ATOM = Atom.make(
  AsyncResult.success<EnvironmentCloudLinkStateResult | null>(null),
).pipe(Atom.keepAlive, Atom.withLabel("cloud-link:null"));

function refreshCloudLinkState(target: CloudLinkTarget | null): void {
  if (target && readEnvironmentScope(target.environmentId, AuthRelayReadScope)) {
    appAtomRegistry.refresh(cloudLinkStateAtom(target.environmentId));
  }
}

export function readCachedCloudLinkState(target: CloudLinkTarget) {
  if (!readEnvironmentScope(target.environmentId, AuthRelayReadScope)) return null;
  const result = appAtomRegistry.get(cloudLinkStateAtom(target.environmentId));
  return result._tag === "Success" ? result.value : null;
}

export function useCloudLinkState(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const resolve = useMessages();
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const target: CloudLinkTarget | null = environmentId === null ? null : { environmentId };
  const atom: Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult | null, unknown>> =
    environmentId !== null && hasCloudPublicConfig() && canReadRelay
      ? cloudLinkStateAtom(environmentId)
      : EMPTY_CLOUD_LINK_STATE_ATOM;
  const result = useAtomValue(atom);
  const refresh = () => {
    refreshCloudLinkState(target);
  };
  let error: string | null = null;
  if (result._tag === "Failure") {
    const cause = Cause.squash(result.cause);
    error =
      (cause instanceof Error ? thrownErrorMessage(cause, resolve) : null) ??
      gt`Could not read T3 Connect link state.`;
  }

  return {
    data: result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null),
    error,
    isPending: result.waiting,
    refresh,
    target,
  };
}

/** Polls while the owning window is in view, and refreshes once when it comes back into view. */
export function useCloudLinkStatePoll(
  refresh: () => void,
  intervalMs: number,
  options: {
    readonly enabled?: boolean;
    /** Keeps polling out of view, for a change the user is waiting on. */
    readonly whileHidden?: boolean;
  } = {},
): void {
  const { enabled = true, whileHidden = false } = options;
  const runRefresh = useEffectEvent(refresh);
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polling interval tied to window visibility; the server has no push for link state
  useEffect(() => {
    if (!enabled) return;
    if (whileHidden) {
      const interval = setInterval(() => runRefresh(), intervalMs);
      return () => clearInterval(interval);
    }
    let interval: ReturnType<typeof setInterval> | undefined;
    const sync = (returning: boolean) => {
      if (isWindowInView(view)) {
        if (interval !== undefined) return;
        if (returning) runRefresh();
        interval = setInterval(() => runRefresh(), intervalMs);
      } else if (interval !== undefined) {
        clearInterval(interval);
        interval = undefined;
      }
    };
    sync(false);
    const unsubscribe = subscribeWindowInView(() => sync(true), view);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [enabled, whileHidden, intervalMs, view]);
}

export function usePrimaryCloudLinkState() {
  return useCloudLinkState(usePrimaryEnvironmentId());
}
