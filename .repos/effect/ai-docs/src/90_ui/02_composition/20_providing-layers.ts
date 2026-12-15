/**
 * @title Providing Layers to components
 *
 * Commands provided per component, stateful services at the root, and `{
 * local: true }`.
 */
import { Context, Effect, Layer, Ref, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// A stateful service: who is signed in. It must be one instance for the
// whole app, so it is provided by the component that owns its lifetime.
export class Session extends Context.Service<Session, {
  readonly user: Ref.Ref<string | null>
}>()("app/Session") {
  static readonly layer = Layer.effect(
    Session,
    Effect.map(Ref.make<string | null>("ada"), (user) => Session.of({ user }))
  )
}

const AccountMenuMessage = UiSchema.TaggedEnum({ ClickedSignOut: {} })

// Silent: no `success`, so it sends no message when it ends.
class SignOut extends Command.Service<SignOut>()("app/SignOut", {}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const session = yield* Session
    return () => Ref.set(session.user, null)
  }))
}

// The component as defined requires `SignOut`. Export it as `...NoDeps` so a
// test or a story can provide fakes: `SignOut.toLayer(() => Effect.void)`.
export const AccountMenuNoDeps = Html.component({
  name: "AccountMenu",
  model: Schema.Struct({}),
  message: AccountMenuMessage
}).make({
  init: () => ({}),
  update: { ClickedSignOut: ($) => $.run(SignOut.make()) },
  view: (h) => h.button.on("click", AccountMenuMessage.ClickedSignOut()).children("Sign out")
})

// The plain name provides the component's own domain Layers, so whoever
// renders it needs to know nothing about `SignOut` or `Session`. It names
// `Session.layer` too: a Layer value is memoised per Env, so under `Shell`,
// which already built `Session.layer`, this provide reuses that instance
// instead of building a second session. Rendered somewhere without it, it
// builds its own.
export const AccountMenu = AccountMenuNoDeps.pipe(
  Component.provide(SignOut.layer.pipe(Layer.provide(Session.layer)))
)

// The root owns the session, so it provides it. It is built when `Shell`
// mounts and closed when the last user of it unmounts.
export const Shell = Html.component({
  name: "Shell",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.header(h.h1("Notes"), AccountMenu(h, {}))
}).pipe(Component.provide(Session.layer))

// Other shapes, all documented on `Component.provide`:
//
// - `Component.provide(UndoStack.layer, { local: true })`, or a function of
//   props, builds the Layer once per instance: state each editor owns.
// - Nothing is rebuilt when props change. Re-key the child, or pass
//   `{ key, layer }` to select a Layer by a Model or props value.
// - A Layer that can fail needs `onFailure`, which only the data-first form
//   takes: `Component.provide(Page, layer, { onFailure })`.
//
// The entry module provides platform Layers only (HTTP client, Router,
// logging). The server and whole-app tests swap those, never the domain.
