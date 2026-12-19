import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Schema from "effect/Schema";

const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

/** The sign-in instruction for a session that failed to open because the provider is signed out. */
export function providerSignInMessage(error: unknown, then: string): string | undefined {
  let current = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    if (isProviderAdapterOpenSessionError(current)) {
      if (current.requiresSignIn !== true) return undefined;
      const name = PROVIDER_DISPLAY_NAMES[current.driver] ?? current.driver;
      return `Sign in to ${name} in Settings, then ${then}.`;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}
