import { isFeedbackUsername } from "@t3tools/contracts/feedbackFix";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

import { clerkBackendGet } from "../auth/clerkBackendFetch.ts";

interface ClerkUser {
  readonly id?: unknown;
  readonly username?: unknown;
  readonly primary_email_address_id?: unknown;
  readonly email_addresses?: ReadonlyArray<{
    readonly id?: unknown;
    readonly email_address?: unknown;
    readonly verification?: { readonly status?: unknown } | null;
  }>;
}

// Only callable over a Worker service binding. Keep addresses and directory credentials here.
export const feedbackUsername = (secretKey: Redacted.Redacted<string>) =>
  Effect.fn("relay.accounts.feedback_username")(function* (account: string) {
    if (typeof account !== "string" || !/^user_[a-zA-Z0-9]{1,100}$/.test(account)) return null;
    const user = yield* clerkBackendGet<ClerkUser>(secretKey, `/v1/users/${account}`).pipe(
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed(() => null),
    );
    if (!user || user.id !== account) return null;
    if (typeof user.username === "string" && isFeedbackUsername(user.username)) {
      return user.username;
    }
    const primary = user.email_addresses?.find(
      (address) => address.id === user.primary_email_address_id,
    );
    if (primary?.verification?.status !== "verified") return null;
    if (typeof primary.email_address !== "string") return null;
    const name = /^([^@]+)@[^@]+$/.exec(primary.email_address)?.[1];
    return isFeedbackUsername(name) ? name : null;
  });
