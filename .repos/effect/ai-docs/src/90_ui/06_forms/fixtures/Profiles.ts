import { Context, type Effect, Schema } from "effect"

export class HandleTaken extends Schema.TaggedError<HandleTaken>()("HandleTaken", {
  message: Schema.String
}) {}

// The app's profile API. Its Layer calls the server and is provided where
// the form is mounted.
export class Profiles extends Context.Service<Profiles, {
  isTaken(handle: string): Effect.Effect<boolean>
  claim(handle: string): Effect.Effect<void, HandleTaken>
}>()("app/Profiles") {}
