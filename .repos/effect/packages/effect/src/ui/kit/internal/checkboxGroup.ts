import * as Schema from "../../../Schema.ts"
import * as Component from "../../Component.ts"
import * as UiSchema from "../../UiSchema.ts"

export const CheckboxGroupMessage = UiSchema.TaggedEnum({
  ToggledItem: { value: Schema.String },
  ToggledParent: {}
})

export const CheckboxGroupShared = Schema.Struct({
  value: Schema.Array(Schema.String),
  disabled: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.Struct({
    checked: Schema.Boolean,
    indeterminate: Schema.Boolean,
    controls: Schema.String
  }))
})

export const CheckboxGroupReport = Schema.NullOr(Schema.Struct({
  value: Schema.String,
  disabled: Schema.Boolean,
  id: Schema.String
}))

// Checkboxes name the group by its key, so a standalone checkbox doesn't bundle `CheckboxGroup`.
export const CheckboxGroupKey = Component.sharedKey({
  name: "CheckboxGroup",
  schema: CheckboxGroupShared,
  message: CheckboxGroupMessage,
  receives: ["ToggledItem", "ToggledParent"],
  reports: CheckboxGroupReport
})
