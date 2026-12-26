import {
  ProviderSetupError,
  type ChatGptTransferredProfile,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderAuthState,
} from "@t3tools/contracts/providerSetup";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** How each provider's sign-in goes on this server. */
export interface ProviderAuthOptions {
  /** What a provider's sign-in asks of the user, by instance id; none start unless set. */
  readonly interactions?: Readonly<Record<string, ProviderAuthInteraction>>;
  /** The ways a provider can sign in, such as saved ChatGPT profiles, by instance id; none unless set. */
  readonly methods?: Readonly<Record<string, ReadonlyArray<ProviderAuthMethod>>>;
  /**
   * The ChatGPT account this server signs in to for another machine: a handoff's sign-in waits on
   * the instance's interaction, then the user finishes it as this account. None unless set.
   */
  readonly chatGptAccount?: string;
  /** The first this many sign-in state reads fail, as a server that can't read them yet. */
  readonly failedReads?: number;
}

const transferredProfile = (email: string): ChatGptTransferredProfile => ({
  registration: { clientId: "oaiapp_fake" },
  credentials: {
    clientId: "oaiapp_fake",
    accessToken: "fake-access-token",
    refreshToken: null,
    idToken: "fake-id-token",
    issuer: "https://auth.openai.com",
    expiresAt: 0,
    earliestRefreshAt: null,
    scopes: [],
    subject: email,
    email,
  },
});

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
  const removed = new Set<string>();
  const withMethods = (state: ProviderAuthState): ProviderAuthState => {
    const methods = options.methods?.[state.instanceId];
    return methods === undefined
      ? state
      : { ...state, methods: methods.filter((method) => !removed.has(method.id)) };
  };
  const stateOf = (instanceId: string) => states.get(instanceId) ?? withMethods(idle(instanceId));
  let failedReads = options.failedReads ?? 0;
  const stream = subscription(
    ctx.host,
    WS_METHODS.providerAuthSubscribe,
    ({ instanceId }) => [stateOf(instanceId)],
    ({ instanceId }) => {
      if (failedReads === 0) return undefined;
      failedReads -= 1;
      return new ProviderSetupError({
        instanceId: ProviderInstanceId.make(instanceId),
        operation: "subscribe",
        detail: "Sign-in state is unavailable.",
      });
    },
  );
  const set = (next: ProviderAuthState) => {
    const state = withMethods(next);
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
  const signedIn = (instanceId: string, email?: string) => {
    const { host } = ctx;
    const providers = host.serverConfig.providers.map((provider) =>
      provider.instanceId === instanceId
        ? {
            ...provider,
            status: "ready" as const,
            auth: { status: "authenticated" as const, ...(email === undefined ? {} : { email }) },
          }
        : provider,
    );
    host.serverConfig = { ...host.serverConfig, providers };
    host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
    return set({ ...stateOf(instanceId), phase: "succeeded", interaction: null });
  };
  // A sign-out leaves the provider unauthenticated, as the server's logout does.
  const logouts = answer(ctx.host, WS_METHODS.providerAuthLogout, ({ instanceId }) => {
    const { host } = ctx;
    const providers = host.serverConfig.providers.map((provider) =>
      provider.instanceId === instanceId
        ? { ...provider, auth: { status: "unauthenticated" as const } }
        : provider,
    );
    host.serverConfig = { ...host.serverConfig, providers };
    host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
    return set(idle(instanceId));
  });
  const removals = answer(
    ctx.host,
    WS_METHODS.providerAuthRemoveMethod,
    ({ instanceId, methodId }) => {
      removed.add(methodId);
      return set(stateOf(instanceId));
    },
  );
  const responses = answer(ctx.host, WS_METHODS.providerAuthRespond, ({ instanceId }) =>
    signedIn(instanceId),
  );
  const completions = answer(ctx.host, WS_METHODS.providerAuthComplete, ({ instanceId }) =>
    signedIn(instanceId),
  );
  // A saved profile reconnects with the app registration it was signed in with.
  answer(ctx.host, WS_METHODS.chatGptReconnectProfile, ({ instanceId, methodId }) => {
    const method = options.methods?.[instanceId]?.find((entry) => entry.id === methodId);
    return method === undefined
      ? null
      : {
          clientId: "oaiapp_fake",
          ...(method.accountEmail === undefined ? {} : { email: method.accountEmail }),
        };
  });
  const imports = answer(ctx.host, WS_METHODS.chatGptImportProfile, ({ instanceId, profile }) =>
    signedIn(instanceId, profile.credentials.email ?? undefined),
  );
  const handoffs = subscription(ctx.host, WS_METHODS.chatGptHandoffSubscribe, ({ instanceId }) => {
    const interaction = options.interactions?.[instanceId];
    if (options.chatGptAccount === undefined || interaction === undefined) {
      ctx.miss(`a ChatGPT handoff for ${instanceId}, which the story gave no account`);
      return [];
    }
    return [
      {
        phase: "auth" as const,
        state: {
          ...idle(instanceId),
          phase: "waiting" as const,
          flowId: "flow-handoff",
          interaction,
        },
      },
      { phase: "finished" as const, profile: transferredProfile(options.chatGptAccount) },
    ];
  });
  return { starts, logouts, removals, responses, completions, imports, handoffs, current: stateOf };
};

export type FakeProviderAuth = ReturnType<typeof install>;
