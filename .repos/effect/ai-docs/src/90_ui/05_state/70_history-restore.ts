/**
 * @title What Back and forward restore
 *
 * Use `restore` to keep secrets and in-flight state out of what Back and
 * forward bring back.
 */
import { Redacted, Schema } from "effect"
import { Command, UiSchema, UiStruct } from "effect/ui"
import { Html } from "effect/ui/html"

// Before the Router leaves a history entry it saves every mounted instance's
// Model and query results. On Back, forward, or a reload of a pushed entry,
// an instance that restores saved state replays `init` for its Commands.
// Pipe an init Command through `Command.skipOnRestore` to skip it when restoring
// work already recorded in the Model. Fresh mounts and hydration from server
// state still run it. Owners of shared state restore like any other component.
// Pass `restore: false` to `BrowserRouter.layer`, `BrowserRouter.layerHash`, or
// `Router.memory` to disable saving and restoring state for the whole router.

const ShareNoteMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { email: Schema.String },
  UpdatedPassword: { password: Schema.String },
  SubmittedForm: {},
  SucceededShare: {},
  FailedShare: { reason: Schema.String }
})

// The share request. Its Layer is provided where the form is placed.
class ShareNote extends Command.Service<ShareNote>()("notes/ShareNote", {
  args: {
    noteId: Schema.String,
    email: Schema.String,
    password: Schema.Redacted(Schema.String)
  },
  success: ShareNoteMessage
}) {}

export const ShareNoteForm = Html.component({
  name: "ShareNoteForm",
  props: Schema.Struct({ noteId: Schema.String }),
  model: Schema.Struct({
    email: Schema.String,
    // A password for the shared link, typed by the user.
    password: Schema.String,
    sending: Schema.Boolean,
    error: Schema.NullOr(Schema.String)
  }),
  message: ShareNoteMessage,
  // Runs when the Router saves, not on Back, so the password is never written
  // to `history.state`. Clear what depends on a Command an `update` started
  // (after Back, `sending: true` would wait for a request that isn't running)
  // and what only the DOM knew (hover, focus, a measurement). Use
  // `Schema.Redacted` in the Model instead when a value must never be
  // serialised at all, the server's page state included.
  //
  // `restore: false` saves nothing, and the instance starts from `init`; the
  // components below are saved as usual. A `queries` entry takes its own
  // `restore: false` to keep one large result out of history.
  restore: (model) => UiStruct.evolve(model, { password: "", sending: false })
}).make({
  init: () => ({ email: "", password: "", sending: false, error: null }),
  update: ($, message) =>
    ShareNoteMessage.match(message, {
      UpdatedEmail: ({ email }) => $.evolve({ email }),
      UpdatedPassword: ({ password }) => $.evolve({ password }),
      SubmittedForm: () =>
        $.evolve({ sending: true, error: null }).run(
          ShareNote.make({
            noteId: $.props.noteId,
            email: $.model.email,
            password: Redacted.make($.model.password)
          })
        ),
      SucceededShare: () => $.evolve({ sending: false, password: "" }),
      FailedShare: ({ reason }) => $.evolve({ sending: false, error: reason })
    }),
  view: (h, model) =>
    h.form.on("submit", ShareNoteMessage.SubmittedForm()).children(
      h.input
        .attrs({ type: "email", "aria-label": "Email" })
        .value(model.email)
        .on("input", ({ value }) => ShareNoteMessage.UpdatedEmail({ email: value })),
      h.input
        .attrs({ type: "password", "aria-label": "Link password" })
        .value(model.password)
        .on("input", ({ value }) => ShareNoteMessage.UpdatedPassword({ password: value })),
      h.button.attr("type", "submit").disabled(model.sending).children("Share"),
      model.error !== null && h.p.attr("role", "alert").children(model.error)
    )
})

// Most `effect/ui/kit` components with transient state (popups, dialogs,
// tooltips, tabs) set `restore: false`. Their props are the consumer's, so a
// page's own `open` field or active tab still restores. A page that wants its
// dialog closed after Back clears that field in its own `restore`.
