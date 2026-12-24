import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { isProviderReadyAfterSignIn } from "./providerSignIn.logic";

const REFRESH_FALLBACK_DELAY_MS = 1_500;
const POST_SUCCEEDED_GRACE_MS = 4_000;

function createSignInAbortedError(): DOMException {
  return new DOMException("Provider sign-in was cancelled.", "AbortError");
}

/**
 * Waits until `instanceId` in `environmentId` completes sign-in (including
 * model discovery for Antigravity), triggering a single fallback provider
 * refresh if auth succeeds before the model catalog updates.
 */
export function waitForEnvironmentProviderSignIn(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly signal: AbortSignal;
}): Promise<ServerProvider> {
  const { environmentId, instanceId, signal } = input;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createSignInAbortedError());
      return;
    }

    let settled = false;
    let refreshRequested = false;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let latestProviders: ReadonlyArray<ServerProvider> =
      appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ?? [];
    let latestAuthState: ProviderAuthState | null = null;

    let unsubscribeProviders: (() => void) | undefined;
    let unsubscribeAuth: (() => void) | undefined;

    const cleanup = () => {
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      unsubscribeProviders?.();
      unsubscribeAuth?.();
      signal.removeEventListener("abort", onAbort);
    };

    const resolveWith = (provider: ServerProvider) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(provider);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createSignInAbortedError());
    };

    const currentProvider = () =>
      latestProviders.find((candidate) => candidate.instanceId === instanceId);

    const evaluate = () => {
      if (settled) return;
      const provider = currentProvider();
      if (provider && isProviderReadyAfterSignIn(provider, latestAuthState)) {
        resolveWith(provider);
        return;
      }

      if (latestAuthState?.phase === "succeeded") {
        if (!refreshRequested && refreshTimer === null) {
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (settled || refreshRequested) return;
            refreshRequested = true;
            void runAtomCommand(
              appAtomRegistry,
              serverEnvironment.refreshProviders,
              { environmentId, input: { instanceId } },
              { reportFailure: false },
            ).catch(() => undefined);
          }, REFRESH_FALLBACK_DELAY_MS);
        }
        if (graceTimer === null) {
          graceTimer = setTimeout(() => {
            graceTimer = null;
            if (settled) return;
            const latest = currentProvider();
            if (
              latest &&
              latest.enabled &&
              latest.installed &&
              latest.auth.status !== "unauthenticated"
            ) {
              resolveWith(latest);
            }
          }, POST_SUCCEEDED_GRACE_MS);
        }
      }
    };

    signal.addEventListener("abort", onAbort, { once: true });

    unsubscribeProviders = appAtomRegistry.subscribe(
      serverEnvironment.providersValueAtom(environmentId),
      (providers) => {
        latestProviders = providers ?? [];
        evaluate();
      },
      { immediate: true },
    );

    if (!settled) {
      unsubscribeAuth = appAtomRegistry.subscribe(
        serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
        (result) => {
          if (AsyncResult.isSuccess(result) || AsyncResult.isWaiting(result)) {
            latestAuthState = AsyncResult.getOrElse(result, () => latestAuthState);
          }
          evaluate();
        },
        { immediate: true },
      );
    }

    if (settled) {
      cleanup();
    }
  });
}
