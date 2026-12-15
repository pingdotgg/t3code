import { createClerkClient } from "@clerk/backend";
import { isFeedbackUsername } from "@t3tools/contracts/feedbackFix";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

// Only callable over a Worker service binding. Keep addresses and directory credentials here.
export const feedbackUsername = (secretKey: Redacted.Redacted<string>, publishableKey: string) =>
  Effect.fn("relay.accounts.feedback_username")(function* (account: string) {
    if (typeof account !== "string" || !/^user_[a-zA-Z0-9]{1,100}$/.test(account)) return null;
    const user = yield* Effect.tryPromise({
      try: () =>
        createClerkClient({
          secretKey: Redacted.value(secretKey),
          publishableKey,
          telemetry: { disabled: true },
        }).users.getUser(account),
      catch: () => "lookup_failed" as const,
    }).pipe(
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed(() => null),
    );
    if (!user || user.id !== account) return null;
    if (isFeedbackUsername(user.username)) return user.username;
    const primary = user.primaryEmailAddress;
    if (primary?.verification?.status !== "verified") return null;
    const name = /^([^@]+)@[^@]+$/.exec(primary.emailAddress)?.[1];
    return isFeedbackUsername(name) ? name : null;
  });
