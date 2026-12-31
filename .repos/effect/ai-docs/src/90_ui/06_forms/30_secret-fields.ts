/**
 * @title Secret fields such as passwords
 *
 * Keep passwords as `Schema.Redacted` in the Model, messages and Command args.
 */
import { Effect, Equal, Option, Redacted, Schema } from "effect"
import { Command, UiSchema, Validation } from "effect/ui"
import { Html } from "effect/ui/html"
import { Accounts } from "./fixtures/Accounts.ts"

const Secret = Schema.Redacted(Schema.String)
const length = (secret: Redacted.Redacted<string>) => Redacted.value(secret).length

// A `Redacted` anywhere in a component's state keeps that whole state out of
// `history.state` and the server's page state: nothing in this component
// restores on Back or hydrates. Keep a secret form a leaf component so the
// rest of the page still does. (To keep a plain string out of history only,
// clear it in the component's `restore` instead.)
export const PasswordValidation = Validation.make({
  current: { value: Secret, required: "Enter your current password" },
  // The default `isEmpty` unwraps a `Redacted`, so `required` works as for
  // a string. Rules unwrap it with `Redacted.value`.
  next: {
    value: Secret,
    required: "Choose a new password",
    rules: [
      [(next) => length(next) >= 12, "At least 12 characters"],
      [(next) => /\d/.test(Redacted.value(next)), "At least one digit"]
    ]
  },
  // Two `Redacted` compare by what they hold, so nothing is unwrapped.
  confirm: {
    value: Secret,
    required: "Repeat the new password",
    rules: [[(confirm, values) => Equal.equals(confirm, values.next), "Passwords must match"]]
  }
})

const FieldName = Schema.Literals(["current", "next", "confirm"])

// Carry the secret as `Redacted` in messages too, so the message log and
// devtools show `<redacted>` instead of what the user typed.
export const PasswordFormMessage = UiSchema.TaggedEnum({
  ChangedField: { name: FieldName, value: Secret },
  SubmittedForm: {},
  ChangedPassword: {},
  RejectedCurrent: {}
})

export class ChangePassword extends Command.Service<ChangePassword>()("accounts/ChangePassword", {
  args: { current: Secret, next: Secret },
  success: PasswordFormMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const accounts = yield* Accounts
    return ({ current, next }) =>
      accounts.changePassword(current, next).pipe(Effect.match({
        onSuccess: () => PasswordFormMessage.ChangedPassword(),
        onFailure: () => PasswordFormMessage.RejectedCurrent()
      }))
  }))
}

const empty = Redacted.make("")
const blank = PasswordValidation.init({ current: empty, next: empty, confirm: empty })

export const PasswordForm = Html.component({
  name: "PasswordForm",
  model: Schema.Struct({
    form: PasswordValidation.State,
    saving: Schema.Boolean,
    done: Schema.Boolean
  }),
  message: PasswordFormMessage
}).make({
  init: () => ({ form: blank, saving: false, done: false }),
  update: {
    // A new edit starts a new attempt, so the last success notice goes.
    ChangedField: ($, { name, value }) => $.evolve({ form: PasswordValidation.change(name, value), done: false }),
    SubmittedForm: ($) => {
      const form = PasswordValidation.submit($.model.form)
      return Option.match(PasswordValidation.validate(form).value, {
        onNone: () => $.evolve({ form: () => form }),
        // Commands run concurrently by default, so guard against a second
        // submit while one is pending. The fields are disabled meanwhile too,
        // so the success below can't clear anything typed after the submit.
        onSome: ({ current, next }) =>
          $.model.saving
            ? $.model
            : $.evolve({ form: () => form, saving: true }).run(ChangePassword.make({ current, next }))
      })
    },
    // Clear the fields, so the form stops holding the passwords.
    ChangedPassword: () => ({ form: blank, saving: false, done: true }),
    RejectedCurrent: ($) =>
      $.evolve({ saving: false, form: PasswordValidation.reject({ current: ["That isn't your current password"] }) })
  },
  view: (h, model) => {
    const { fields } = PasswordValidation.validate(model.form)
    // The value is unwrapped only to fill the input, and what is typed is
    // wrapped again before it leaves the view.
    const input = (name: typeof FieldName.Type, label: string) =>
      h.label(
        label,
        h.input.attrs({
          type: "password",
          autocomplete: name === "current" ? "current-password" : "new-password",
          "aria-invalid": fields[name]._tag === "Invalid" ? "true" : undefined
        }).value(Redacted.value(fields[name].value)).disabled(model.saving)
          .on("input", ({ value }) => PasswordFormMessage.ChangedField({ name, value: Redacted.make(value) })),
        fields[name]._tag === "Invalid" ? h.span.attr("role", "alert").children(fields[name].errors[0]) : null
      )

    return h.form.attr("novalidate", "").on("submit", PasswordFormMessage.SubmittedForm()).children(
      model.done ? h.p.attr("role", "status").children("Password changed.") : null,
      input("current", "Current password"),
      input("next", "New password"),
      h.ul(
        PasswordValidation.checklist(model.form, "next").map(({ message, met }) =>
          h.li.class(met && "met").children(message)
        )
      ),
      input("confirm", "Repeat new password"),
      h.button.attr("type", "submit").disabled(model.saving).children("Change password")
    )
  }
})
