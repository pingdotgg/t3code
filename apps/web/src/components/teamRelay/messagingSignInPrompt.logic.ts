import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";

export type MessagingSignInPrompt =
  | { readonly kind: "hidden" }
  /** No connected server has a relay URL, or the server says it has none. */
  | { readonly kind: "no-relay" }
  /** Not signed in, and this server has no TruSphere to sign in with. */
  | { readonly kind: "no-trusphere"; readonly environmentId: EnvironmentId }
  | { readonly kind: "sign-in"; readonly environmentId: EnvironmentId };

const HIDDEN: MessagingSignInPrompt = { kind: "hidden" };

/**
 * What to tell someone who isn't signed in to Messaging. Messaging is always on, so every state
 * short of connected asks for a sign-in; unreachable isn't a sign-in problem and stays quiet.
 */
export function messagingSignInPrompt(input: {
  readonly anyEnvironmentConnected: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly status: TeamRelayStatus | null;
  readonly truSphereConfigured: boolean;
}): MessagingSignInPrompt {
  if (!input.anyEnvironmentConnected) return HIDDEN;
  if (input.environmentId === null) return { kind: "no-relay" };
  const { status } = input;
  if (status === null) return HIDDEN;
  switch (status.state) {
    case "connected":
    case "unreachable":
      return HIDDEN;
    case "not-configured":
      return { kind: "no-relay" };
    case "unbound":
      return input.truSphereConfigured
        ? { kind: "sign-in", environmentId: input.environmentId }
        : { kind: "no-trusphere", environmentId: input.environmentId };
  }
}

// Session storage, never local: Messaging is always on, so a dismissal lasts one session.
const DISMISSED_KEY = "trucode:messaging-sign-in-dismissed:v1";
const listeners = new Set<() => void>();

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(dismissed: boolean) {
  try {
    if (dismissed) window.sessionStorage.setItem(DISMISSED_KEY, "1");
    else window.sessionStorage.removeItem(DISMISSED_KEY);
  } catch {
    // Storage can be unavailable; the prompt then just stays visible.
  }
  for (const listener of listeners) listener();
}

export const messagingSignInDismissal = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  get: readDismissed,
  dismiss: () => writeDismissed(true),
  /** Called once signed in, so a later unbind prompts again. */
  clear: () => {
    if (readDismissed()) writeDismissed(false);
  },
};
