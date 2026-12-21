import {
  type ProviderAuthInteraction,
  type ProviderAuthState,
  ProviderInstanceId,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** How each provider's sign-in goes on this server. */
export interface ProviderAuthOptions {
  /** What a provider's sign-in asks of the user, by instance id; none start unless set. */
  readonly interactions?: Readonly<Record<string, ProviderAuthInteraction>>;
}

const idle = (instanceId: string): ProviderAuthState => ({
  instanceId: ProviderInstanceId.make(instanceId),
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
  interaction: null,
});

/**
 * Providers' sign-in flows: a start waits on the interaction the story gave the provider, and
 * every change streams to the provider's subscribers; a cancel ends the flow.
 */
export const install = (ctx: ServerContext, options: ProviderAuthOptions = {}) => {
  const states = new Map<string, ProviderAuthState>();
  const stateOf = (instanceId: string) => states.get(instanceId) ?? idle(instanceId);
  const stream = subscription(ctx.host, WS_METHODS.providerAuthSubscribe, ({ instanceId }) => [
    stateOf(instanceId),
  ]);
  const set = (state: ProviderAuthState) => {
    states.set(state.instanceId, state);
    stream.push([state], (payload) => payload.instanceId === state.instanceId);
    return state;
  };
  let flows = 0;
  const starts = answer(ctx.host, WS_METHODS.providerAuthStart, ({ instanceId }) => {
    const interaction = options.interactions?.[instanceId];
    if (interaction === undefined) {
      ctx.miss(`a sign-in for ${instanceId}, which the story gave no interaction`);
      return set({ ...idle(instanceId), phase: "failed", message: "No sign-in configured." });
    }
    return set({
      ...idle(instanceId),
      phase: "waiting",
      flowId: `flow-${ctx.idPrefix}-${++flows}`,
      interaction,
    });
  });
  answer(ctx.host, WS_METHODS.providerAuthCancel, ({ instanceId }) =>
    set({ ...idle(instanceId), phase: "cancelled" }),
  );
  // A pasted code or a callback finishes the flow: the provider is signed in and ready.
  const signedIn = (instanceId: string) => {
    const { host } = ctx;
    const providers = host.serverConfig.providers.map((provider) =>
      provider.instanceId === instanceId
        ? { ...provider, status: "ready" as const, auth: { status: "authenticated" as const } }
        : provider,
    );
    host.serverConfig = { ...host.serverConfig, providers };
    host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
    return set({ ...stateOf(instanceId), phase: "succeeded", interaction: null });
  };
  const responses = answer(ctx.host, WS_METHODS.providerAuthRespond, ({ instanceId }) =>
    signedIn(instanceId),
  );
  const completions = answer(ctx.host, WS_METHODS.providerAuthComplete, ({ instanceId }) =>
    signedIn(instanceId),
  );
  return { starts, responses, completions, current: stateOf };
};

export type FakeProviderAuth = ReturnType<typeof install>;
