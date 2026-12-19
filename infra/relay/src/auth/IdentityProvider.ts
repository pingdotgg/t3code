import { createClerkClient, verifyToken } from "@clerk/backend";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayConfiguration from "../Config.ts";

export class IdentityProviderError extends Schema.TaggedError<IdentityProviderError>()(
  "IdentityProviderError",
  {
    operation: Schema.Literals(["verify_session_token", "verify_oauth_token", "get_user"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Identity provider ${this.operation} failed`;
  }
}

export interface IdentityUserEmails {
  readonly primaryEmail: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
}

export class IdentityProvider extends Context.Service<
  IdentityProvider,
  {
    readonly verifySessionToken: (
      token: string,
    ) => Effect.Effect<{ readonly sub?: string; readonly aud?: unknown }, IdentityProviderError>;
    readonly verifyOAuthToken: (
      token: string,
    ) => Effect.Effect<{ readonly sub: string }, IdentityProviderError>;
    readonly getUserEmails: (
      userId: string,
    ) => Effect.Effect<IdentityUserEmails, IdentityProviderError>;
  }
>()("t3code-relay/auth/IdentityProvider") {}

const makeClerk = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const makeClient = () =>
    createClerkClient({
      secretKey: Redacted.value(config.clerkSecretKey),
      publishableKey: config.clerkPublishableKey,
    });

  return IdentityProvider.of({
    verifySessionToken: Effect.fn("IdentityProvider.verifySessionToken")(function* (token) {
      return yield* Effect.tryPromise({
        try: () =>
          verifyToken(token, {
            secretKey: Redacted.value(config.clerkSecretKey),
            audience: config.clerkJwtAudience,
          }),
        catch: (cause) => new IdentityProviderError({ operation: "verify_session_token", cause }),
      });
    }),
    verifyOAuthToken: Effect.fn("IdentityProvider.verifyOAuthToken")(function* (token) {
      return yield* Effect.tryPromise({
        try: async () => {
          const state = await makeClient().authenticateRequest(
            new Request(config.relayIssuer, {
              headers: { authorization: `Bearer ${token}` },
            }),
            { acceptsToken: "oauth_token" },
          );
          const auth = state.toAuth();
          if (!state.isAuthenticated || !auth.userId) {
            throw new Error("OAuth token is not authenticated.");
          }
          return { sub: auth.userId };
        },
        catch: (cause) => new IdentityProviderError({ operation: "verify_oauth_token", cause }),
      });
    }),
    getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(function* (userId) {
      return yield* Effect.tryPromise({
        try: async () => {
          const user = await makeClient().users.getUser(userId);
          return {
            primaryEmail: user.primaryEmailAddress?.emailAddress ?? null,
            verifiedEmails: user.emailAddresses
              .filter((address) => address.verification?.status === "verified")
              .map((address) => address.emailAddress),
          };
        },
        catch: (cause) => new IdentityProviderError({ operation: "get_user", cause }),
      });
    }),
  });
});

export const layerClerk = Layer.effect(IdentityProvider, makeClerk);
