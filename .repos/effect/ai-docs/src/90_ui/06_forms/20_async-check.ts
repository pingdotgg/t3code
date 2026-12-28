/**
 * @title Checking a field on the server
 *
 * Check a field on the server with a debounced query, and show a server
 * rejection with `reject`.
 */
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Query, UiSchema, Validation } from "effect/ui"
import { Html } from "effect/ui/html"
import { Story } from "effect/ui/testing"
import { type HandleTaken, Profiles } from "./fixtures/Profiles.ts"

export const HandleValidation = Validation.make({
  handle: {
    required: "Pick a handle",
    rules: [Validation.Rule.minLength(3), Validation.Rule.pattern(/^[a-z0-9_]+$/, "Use a-z, 0-9 and _")]
  }
}, { mode: "onChange" })

// "Is it taken" is a read, so it is a query: answers are cached per handle,
// so an answer about an earlier value is never shown for the current one.
export class IsHandleTaken extends Query.Service<IsHandleTaken>()("profiles/IsHandleTaken", {
  args: { handle: Schema.String },
  success: Schema.Boolean,
  staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const profiles = yield* Profiles
    return ({ handle }) => profiles.isTaken(handle)
  }))
}

export const HandleFormMessage = UiSchema.TaggedEnum({
  ChangedHandle: { value: Schema.String },
  SubmittedForm: {},
  SavedHandle: {},
  RejectedHandle: { message: Schema.String }
})

// The server checks again on save: two users can claim one handle between
// the check and the save. Its refusal comes back as a message.
export class SaveHandle extends Command.Service<SaveHandle>()("profiles/SaveHandle", {
  args: { handle: Schema.String },
  success: HandleFormMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const profiles = yield* Profiles
    return ({ handle }) =>
      profiles.claim(handle).pipe(Effect.match({
        onSuccess: () => HandleFormMessage.SavedHandle(),
        onFailure: (e: HandleTaken) => HandleFormMessage.RejectedHandle({ message: e.message })
      }))
  }))
}

// One function derives the fields for `view`, `update` and tests. While
// the query loads (or waits out its debounce) the field is `Validating`
// and `value` is `None`, so a submit waits for the answer.
export const validateHandle = (
  form: typeof HandleValidation.State.Type,
  taken: AsyncResult.AsyncResult<boolean>
) =>
  HandleValidation.validate(form, {
    handle: AsyncResult.map(taken, (isTaken) => isTaken ? ["That handle is taken"] : [])
  })

export const HandleForm = Html.component({
  name: "HandleForm",
  model: Schema.Struct({ form: HandleValidation.State, saving: Schema.Boolean }),
  message: HandleFormMessage,
  queries: {
    taken: {
      query: IsHandleTaken,
      debounce: "300 millis",
      // Ask only about a handle that passes its own rules: "ab" never
      // reaches the server.
      args: ({ model }) =>
        HandleValidation.passes(model.form, "handle") ? { handle: model.form.values.handle } : undefined
    }
  }
}).make({
  init: () => ({ form: HandleValidation.init({ handle: "" }), saving: false }),
  update: {
    ChangedHandle: ($, { value }) => $.evolve({ form: HandleValidation.change("handle", value) }),
    SubmittedForm: ($) => {
      const form = HandleValidation.submit($.model.form)
      return Option.match(validateHandle(form, $.queries.taken).value, {
        onNone: () => $.evolve({ form: () => form }),
        onSome: ({ handle }) =>
          $.model.saving ? $.model : $.set({ form, saving: true }).run(SaveHandle.make({ handle }))
      })
    },
    SavedHandle: ($) => $.evolve({ saving: false }),
    // `reject` shows the error at once and holds back `value` until the
    // user edits the field.
    RejectedHandle: ($, { message }) =>
      $.evolve({ saving: false, form: HandleValidation.reject({ handle: [message] }) })
  },
  view: (h, model) => {
    const handle = validateHandle(model.form, h.queries.taken).fields.handle
    return h.form.attr("novalidate", "").on("submit", HandleFormMessage.SubmittedForm()).children(
      h.label(
        "Handle",
        h.input.value(handle.value).disabled(model.saving)
          .on("input", ({ value }) => HandleFormMessage.ChangedHandle({ value }))
      ),
      handle._tag === "Validating" ? h.span("Checking…") : null,
      handle._tag === "Invalid" ? h.p.attr("role", "alert").children(handle.errors[0]) : null,
      h.button.attr("type", "submit").disabled(model.saving).children("Save")
    )
  }
})

// A story answers the query with `loaded` and the save with `resolve`.
export const rejectedOnSave = Effect.gen(function*() {
  const s = yield* Story.make(HandleForm, {})
  s.send(HandleFormMessage.ChangedHandle({ value: "ada" }))
    .loaded("taken", false)
    .send(HandleFormMessage.SubmittedForm())
    .resolve(SaveHandle, HandleFormMessage.RejectedHandle({ message: "Someone just took it" }))
  return validateHandle(s.model.form, s.queries.taken).fields.handle
  // { _tag: "Invalid", errors: ["Someone just took it"], ... }
})
