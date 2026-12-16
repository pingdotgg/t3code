/**
 * @title Nested owners, optional reads and reports
 *
 * Owners that read their own kind, derived shares, optional readers and
 * `collects` reports.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// A group is disabled when its own prop says so or when the group around it
// is. Its settings read only the nearest group, so each group shares the
// combined value. It also counts the settings turned on below it, for a
// "3 on" badge, from what they report.
export const SettingsGroup = Html.component({
  name: "SettingsGroup",
  props: Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
  model: Schema.Null,
  message: Schema.Never,
  // Write `shares` before `reads`, so a `"self"` entry is typed by it.
  shares: {
    // `value` takes `{ model, props, reads }`, so it can derive from the
    // owner above. One that reads its own kind refers to its own type, so it
    // needs a `schema` (or an annotated return).
    value: ({ props, reads }) => ({
      disabled: props.disabled === true || reads.parent?.disabled === true
    }),
    schema: Schema.Struct({ disabled: Schema.Boolean }),
    // What each reader reports. The owner reads them as `collected`, one per
    // mounted reader, so nothing is copied into the Model. Add `onChange` here
    // for a message when the reports change.
    collects: { schema: Schema.Boolean }
  },
  // `owner: "self"` reads the nearest SettingsGroup above this one. The
  // outermost group has none, so the entry is `optional: true` and
  // `reads.parent` can be `undefined`.
  reads: { parent: { owner: "self", optional: true } }
}).make({
  init: () => null,
  update: ($) => $.model,
  parts: (p) => {
    const disabled = p.props.disabled === true ||
      p.reads.parent?.disabled === true
    return {
      disabled,
      enabledCount: p.collected.filter(Boolean).length,
      fieldset: p.part(
        "fieldset",
        (b) => b.attr("aria-disabled", disabled ? "true" : undefined)
      )
    }
  }
})

const SettingMessage = UiSchema.TaggedEnum({ Clicked: {} })
export const SettingEvents = UiSchema.TaggedEnum({
  RequestedChange: { on: Schema.Boolean }
})

// A setting works inside a group or alone, so its read is `optional: true`:
// `h.reads.group` is `undefined` with no group above, a send to it would be
// dropped (logged as `SendDropped`), and the setting carries no
// `Component.Shared<"SettingsGroup">` requirement.
//
// `report` gets the reader's Model, props and `id`, and only compiles for an
// owner whose `shares` has `collects`. A report that answers the shared
// value with a change of its own can loop; the owner fails past 100 rounds.
export const Setting = Html.component({
  name: "Setting",
  props: Schema.Struct({ label: Schema.String, on: Schema.Boolean }),
  model: Schema.Null,
  message: SettingMessage,
  events: SettingEvents,
  reads: {
    group: {
      owner: SettingsGroup,
      optional: true,
      report: (_model, props) => props.on
    }
  }
}).make({
  init: () => null,
  update: ($) =>
    $.reads.group?.disabled === true
      ? $.model
      : $.emit(SettingEvents.RequestedChange({ on: !$.props.on })),
  view: (h) =>
    h.label(
      h.input
        .attr("type", "checkbox")
        .checked(h.props.on)
        .disabled(h.reads.group?.disabled === true)
        .on("click", SettingMessage.Clicked()),
      h.props.label
    )
})

const SyncKey = Schema.Literals(["sync", "images", "attachments"])
const SyncSettingsMessage = UiSchema.TaggedEnum({
  Changed: { key: SyncKey, on: Schema.Boolean }
})

// Nested groups. A read-only viewer disables the outer group, and through it
// the inner one, whose own `disabled` follows the sync switch.
export const SyncSettings = Html.component({
  name: "SyncSettings",
  props: Schema.Struct({ readOnly: Schema.Boolean }),
  model: Schema.Struct({
    sync: Schema.Boolean,
    images: Schema.Boolean,
    attachments: Schema.Boolean
  }),
  message: SyncSettingsMessage
}).make({
  init: () => ({ sync: true, images: true, attachments: false }),
  update: ($, { key, on }) => $.evolve({ [key]: on }),
  view: (h, model) => {
    const setting = (key: typeof SyncKey.Type, label: string) =>
      Setting(h, {
        key,
        props: { label, on: model[key] },
        onEmit: {
          RequestedChange: ({ on }) => SyncSettingsMessage.Changed({ key, on })
        }
      })
    return SettingsGroup(h, {
      props: { disabled: h.props.readOnly },
      view: (outerGroup) =>
        outerGroup.fieldset(h.fieldset).children(
          setting("sync", "Sync notes"),
          SettingsGroup(h, {
            props: { disabled: !model.sync },
            view: (innerGroup) =>
              innerGroup.fieldset(h.fieldset).children(
                h.legend(`Also sync (${innerGroup.enabledCount} on)`),
                setting("images", "Images"),
                setting("attachments", "Attachments")
              )
          })
        )
    })
  }
})

// To read an owner without importing it (so an optional read doesn't bundle
// it), share a `Component.sharedKey` module and adopt it with `shares.key`.
