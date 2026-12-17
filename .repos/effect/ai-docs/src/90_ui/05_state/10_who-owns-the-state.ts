/**
 * @title Who owns the state
 *
 * Choose between a controlled prop, the Model and an `initial*` seed, and
 * which channel carries what.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// Give each value one authoritative source:
//
// - The caller sets the value or can refuse a change: a controlled prop.
// - Nobody outside decides it: the component's Model.
// - Observing a value doesn't move ownership. Part values, shared reads,
//   reports and events let others observe it.
//
// | Direction            | A current value                | A request or something that happened |
// | -------------------- | ------------------------------ | ------------------------------------ |
// | Parent to child      | props                          | props                                |
// | Child to parent      | a headless child's part values | `events`                             |
// | Owner to descendants | `shares`                       | `reads.onChange`                     |
// | Descendant to owner  | `report` and `collects`        | `receives` and `$.send(Owner)`       |
//
// A send happens once: it isn't withdrawn when the sender unmounts, and isn't
// replayed when the receiver remounts. A report goes away with its reader.
// When a fact should stop being true as its sender unmounts, use the
// current-value column.

const PinToggleMessage = UiSchema.TaggedEnum({ Clicked: {} })
export const PinToggleEvents = UiSchema.TaggedEnum({
  RequestedPin: { pinned: Schema.Boolean }
})

// Controlled: the notes list stores which notes are pinned, and may refuse a
// pin (say, past ten). So `pinned` is a prop, and the toggle emits what the
// user asked for instead of updating a copy.
export const PinToggle = Html.component({
  name: "PinToggle",
  props: Schema.Struct({ pinned: Schema.Boolean, disabled: Schema.Boolean }),
  // No copy of `pinned` here. A Model field set from the prop in `init` and
  // then by the toggle's own clicks compiles fine, but leaves two sources
  // that drift apart. A controlled component's Model holds only interaction
  // state the caller would never store, such as a typeahead buffer.
  model: Schema.Null,
  message: PinToggleMessage,
  events: PinToggleEvents
}).make({
  init: () => null,
  update: ($) =>
    // A disabled control ignores interaction: guard `update`, or leave the
    // handler out of the view. `aria-disabled` keeps the button focusable, so
    // the click still arrives. A read-only control would allow focus and
    // browsing, and refuse only requests that change the value.
    $.props.disabled
      ? $.model
      : $.emit(PinToggleEvents.RequestedPin({ pinned: !$.props.pinned })),
  view: (h) =>
    h.button
      .attrs({
        "aria-pressed": `${h.props.pinned}`,
        "aria-disabled": h.props.disabled ? "true" : undefined
      })
      .on("click", PinToggleMessage.Clicked())
      .children(h.props.pinned ? "Unpin" : "Pin")
})

const WordGoalMessage = UiSchema.TaggedEnum({
  UpdatedGoal: { goal: Schema.Number }
})

// Seeded: a prop read only in `init` hands the value to the Model, and later
// changes to it never arrive. Name it `initial*` so callers know. (An API can
// fix the name instead: a root's `route` from `Router.props` is a seed, and
// `Router.subscription` delivers each later route.)
export const WordGoal = Html.component({
  name: "WordGoal",
  props: Schema.Struct({ initialGoal: Schema.Number, words: Schema.Number }),
  model: Schema.Struct({ goal: Schema.Number }),
  message: WordGoalMessage
}).make({
  init: ($) => ({ goal: $.props.initialGoal }),
  update: (_, { goal }) => ({ goal }),
  view: (h, model) =>
    h.label(
      `${h.props.words} of `,
      h.input
        .attrs({ type: "number", min: "0", "aria-label": "Word goal" })
        .value(String(model.goal))
        .on("input", ({ value }) => WordGoalMessage.UpdatedGoal({ goal: Number(value) })),
      " words"
    )
})

// A parent can only pass props, so a request to a child is a prop, or a mount
// (see the import wizard in "Choosing a popup or modal"). Don't pass a counter
// prop the child watches to mean "do it again": it replays when the child
// remounts. To make a child act on state only it holds, lift that state into
// the parent, or let the child's own controls, Subscriptions or parts trigger
// the work.
