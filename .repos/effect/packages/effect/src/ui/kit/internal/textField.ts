import * as Equal from "../../../Equal.ts"
import * as Schema from "../../../Schema.ts"
import * as Stream from "../../../Stream.ts"
import type * as Component from "../../Component.ts"
import * as Html from "../../html/Html.ts"
import * as Subscription from "../../Subscription.ts"
import * as UiSchema from "../../UiSchema.ts"
import * as View from "../../View.ts"
import { defaults, flag, textInputDefaults } from "./attributes.ts"
import { CalendarLocale } from "./calendar.ts"
import { input as hiddenInput } from "./formInputs.ts"
import { formatControls, type Locale, toAsciiDigits } from "./number.ts"

export const PropsFields = {
  locale: Schema.optional(CalendarLocale),
  name: Schema.optional(Schema.String),
  form: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  readOnly: Schema.optional(Schema.Boolean),
  required: Schema.optional(Schema.Boolean)
}

interface Props {
  readonly locale?: Locale
  readonly name?: string | undefined
  readonly form?: string | undefined
  readonly disabled?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly required?: boolean | undefined
}

export const Model = Schema.Struct({
  draft: Schema.NullOr(Schema.String)
})

export type Model = typeof Model.Type

export const Message = UiSchema.TaggedEnum({
  UpdatedInput: { value: Schema.String },
  BlurredInput: { disabled: Schema.Boolean },
  PressedEnter: {}
})

export type Message = typeof Message.Type

const idle: Model = { draft: null }

export const init = (): Model => idle

const isLocked = (props: Props): boolean => props.disabled === true || props.readOnly === true

// `parse` gets trimmed, non-empty text with ASCII digits and returns `null`
// for invalid input.
export const update = <P extends Props, V, E>(
  parse: (text: string, props: P) => V | null,
  valueOf: (props: P) => V | null,
  committed: (value: V | null) => E
) => {
  const commit = (
    $: Component.Update<Model, Message, E, P>,
    keepOnInvalid: boolean
  ) => {
    if ($.model.draft === null) return $.model
    const text = toAsciiDigits(
      $.model.draft.replace(formatControls, ""),
      $.props.locale
    ).trim()
    const value = text === "" ? null : parse(text, $.props)
    if (value === null && text !== "") return keepOnInvalid ? $.model : idle
    return Equal.equals(value, valueOf($.props))
      ? idle
      : $.set(idle).emit(committed(value))
  }
  return {
    UpdatedInput: (
      $: Component.Update<Model, Message, E, P>,
      { value }: { readonly value: string }
    ) => isLocked($.props) ? $.model : { draft: value },
    BlurredInput: (
      $: Component.Update<Model, Message, E, P>,
      { disabled }: { readonly disabled: boolean }
    ) => disabled || isLocked($.props) ? idle : commit($, false),
    PressedEnter: ($: Component.Update<Model, Message, E, P>) => isLocked($.props) ? $.model : commit($, true)
  }
}

// A browser may not fire blur when a focused input is disabled, so drop the
// draft here.
const lostFocus = Subscription.make(
  "lostFocus",
  Stream.make(Message.BlurredInput({ disabled: true }))
)

export const subscriptions = (
  { model, props }: { readonly model: Model; readonly props: Props }
) => [model.draft !== null && props.disabled === true && lostFocus]

export const parts = (
  p: Component.PartsHelper<Message, Props, Html.Elements>,
  model: Model,
  // Lazy to avoid formatting on each keystroke.
  formatted: () => string,
  formValue: string
) => {
  const props = p.props
  const disabled = props.disabled === true
  const readOnly = props.readOnly === true
  const required = props.required === true
  const locked = disabled || readOnly
  const inputValue = model.draft !== null && !disabled
    ? model.draft
    : formatted()
  const hidden = props.name === undefined ? undefined : View.toNode(
    hiddenInput()
      .attrs({
        type: "hidden",
        name: props.name,
        form: props.form,
        value: formValue
      })
      .value(formValue)
      .disabled(disabled)
  )
  return {
    inputValue,
    disabled,
    readOnly,
    required,
    input: p.part("input", (b) =>
      b
        .attrs({
          type: "text",
          name: undefined,
          form: props.form,
          required: flag(required),
          readonly: flag(readOnly),
          "aria-disabled": undefined,
          "data-disabled": flag(disabled),
          "data-readonly": flag(readOnly),
          "data-required": flag(required)
        })
        .disabled(disabled)
        .value(inputValue)
        .on("input", ({ value }) => Message.UpdatedInput({ value }))
        .on("blur", (payload) => Message.BlurredInput({ disabled: payload.disabled === true }))
        .on("keydown", ({ alt, composing, ctrl, key, meta, shift }) =>
          !locked && !composing && !alt && !ctrl && !meta && !shift &&
            key === "Enter"
            ? Message.PressedEnter()
            : undefined)
        .forward((node) =>
          new Html.Element<Message>("span")
            .attr("style", "display:contents")
            .children(defaults(node, textInputDefaults), hidden)
        ))
  }
}
