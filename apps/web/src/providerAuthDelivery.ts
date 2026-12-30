import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { DesktopProviderAuthCallbackDelivery } from "@t3tools/contracts/ipc";
import { readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { toastManager } from "./components/ui/toast";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentPresentations, environmentUnreachableAtom } from "./state/presentation";
import { serverEnvironment } from "./state/server";

type ProviderAuthDelivery = DesktopProviderAuthCallbackDelivery;

/**
 * Remove the code before the router, tracing, or welcome screen sees the incoming address,
 * then hand it to its environment once that environment connects, or report that it never
 * will. Hosted web receives only the one-time code; the selected environment verifies and
 * stores tokens.
 */
export function startProviderAuthDelivery(
  deliver: (delivery: ProviderAuthDelivery) => void = deliverProviderAuthCallback,
): void {
  window.desktopBridge?.onProviderAuthCallback?.(deliver);
  if (!window.location.hash.startsWith("#codex-auth=")) return;
  const delivery = readCodexAuthDelivery(window.location.href);
  window.history.replaceState(
    window.history.state,
    "",
    delivery?.returnUrl ?? `${window.location.pathname}${window.location.search}`,
  );
  if (!delivery) return;

  deliver(delivery);
}

function deliverProviderAuthCallback(delivery: ProviderAuthDelivery): void {
  const presentationAtom = environmentPresentations.presentationAtom(delivery.environmentId);
  const unreachableAtom = environmentUnreachableAtom(delivery.environmentId);
  const destinationAtom = Atom.make((get) => {
    if (get(presentationAtom)?.connection.phase === "connected") return "connected";
    return get(unreachableAtom) ? "unavailable" : "pending";
  });
  const deliver = (destination: "connected" | "unavailable" | "pending"): boolean => {
    if (destination === "pending") return false;
    if (destination === "connected") void completeProviderAuth(delivery);
    else void reportUnavailableEnvironment();
    return true;
  };
  if (deliver(appAtomRegistry.get(destinationAtom))) return;
  const unsubscribe = appAtomRegistry.subscribe(destinationAtom, (destination) => {
    if (deliver(destination)) unsubscribe();
  });
}

async function reportUnavailableEnvironment(): Promise<void> {
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title: m(msg("ChatGPT sign-in couldn't finish")),
    description: m(msg("The environment it was for isn't available on this device.")),
  });
}

async function completeProviderAuth(delivery: ProviderAuthDelivery): Promise<void> {
  const m = await getMessages();
  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.completeProviderAuth,
      {
        environmentId: delivery.environmentId,
        input: {
          instanceId: delivery.instanceId,
          flowId: delivery.flowId,
          callbackUrl: delivery.callbackUrl,
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("ChatGPT sign-in couldn't finish")),
        description: m(msg("Return to the provider and try again.")),
      });
    }
  } catch {
    toastManager.add({
      type: "error",
      title: m(msg("ChatGPT sign-in couldn't finish")),
      description: m(msg("Reconnect to the environment and try again.")),
    });
  }
}
