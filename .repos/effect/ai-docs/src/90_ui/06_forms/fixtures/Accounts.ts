import { Context, type Effect, type Redacted, Schema } from "effect"

export class WrongPassword extends Schema.TaggedError<WrongPassword>()("WrongPassword", {}) {}

// The app's account API. Passwords cross it as `Redacted`, so a log or a
// trace of the call never prints one.
export class Accounts extends Context.Service<Accounts, {
  changePassword(
    current: Redacted.Redacted<string>,
    next: Redacted.Redacted<string>
  ): Effect.Effect<void, WrongPassword>
}>()("app/Accounts") {}
