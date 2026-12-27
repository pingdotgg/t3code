import type { RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class IdentityProviderError extends Schema.TaggedError<IdentityProviderError>()(
  "IdentityProviderError",
  {
    operation: Schema.Literals(["verify_token", "get_user"]),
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
    readonly oidc?: { readonly issuer: string; readonly clientId: string };
    /** Only a session may be exchanged for a relay DPoP access token. */
    readonly verifyToken: (
      token: string,
    ) => Effect.Effect<
      { readonly sub: string; readonly kind: "session" | "oauth" },
      IdentityProviderError
    >;
    readonly getUserEmails: (
      principal: RelayClientPrincipal["Service"],
    ) => Effect.Effect<IdentityUserEmails, IdentityProviderError>;
  }
>()("t3code-relay/auth/IdentityProvider") {}
