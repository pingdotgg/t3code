/**
 * @title Updating the Model with evolve
 *
 * `$.evolve` and `UiStruct.evolve` on rows, nested structs, unions and
 * nullable fields.
 */
import { Array as Arr, Schema } from "effect"
import { UiSchema, UiStruct } from "effect/ui"
import { Html } from "effect/ui/html"

const Row = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  pinned: Schema.Boolean
})

// A union in the Model is a `UiSchema.TaggedEnum`, which has `match`.
const Sync = UiSchema.TaggedEnum({
  Idle: {},
  Failed: { reason: Schema.String, attempts: Schema.Number }
})

const NoteBoardModel = Schema.Struct({
  rows: Schema.Array(Row),
  filter: Schema.Struct({ query: Schema.String, pinnedOnly: Schema.Boolean }),
  sync: Sync,
  rename: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))
})
type NoteBoardModel = typeof NoteBoardModel.Type

const NoteBoardMessage = UiSchema.TaggedEnum({
  ClickedPin: { id: Schema.String },
  UpdatedQuery: { query: Schema.String },
  ClickedClearFilter: {},
  UpdatedRenameTitle: { title: Schema.String },
  FailedSync: { reason: Schema.String }
})

// Fields declared apart from `evolve` aren't checked for misspelt keys at the
// call. `satisfies` checks them where they are written and types the updaters.
const clearFilter = {
  filter: UiStruct.evolve({ query: "", pinnedOnly: false })
} satisfies UiStruct.EvolveFields<NoteBoardModel>

export const NoteBoard = Html.component({
  name: "NoteBoard",
  model: NoteBoardModel,
  message: NoteBoardMessage
}).make({
  init: () => ({
    rows: [],
    filter: { query: "", pinnedOnly: false },
    sync: Sync.Idle(),
    rename: null
  }),
  update: {
    // A row of a list: map the array and evolve the one row, data-first.
    ClickedPin: ($, { id }) =>
      $.evolve({
        rows: Arr.map((row) => row.id === id ? UiStruct.evolve(row, { pinned: (p) => !p }) : row)
      }),
    // A nested struct: data-last, so the struct's type comes from the field.
    // `filter: { query }` would be an error: a field takes a whole value.
    UpdatedQuery: ($, { query }) => $.evolve({ filter: UiStruct.evolve({ query }) }),
    ClickedClearFilter: ($) => $.evolve(clearFilter),
    // A nullable struct is a union, so check it before evolving.
    UpdatedRenameTitle: ($, { title }) =>
      $.evolve({
        rename: (rename) => rename === null ? null : UiStruct.evolve(rename, { title })
      }),
    // A union field: `match` data-last, then evolve the member. Switching to
    // another member is a whole new value. An updater sees only its own
    // field: read any other field from `$.model`, the Model before this step.
    FailedSync: ($, { reason }) =>
      $.evolve({
        sync: Sync.match({
          Idle: () => Sync.Failed({ reason, attempts: 1 }),
          Failed: UiStruct.evolve({ reason, attempts: (n) => n + 1 })
        })
      })
  },
  view: (h, model) =>
    h.ul(
      model.rows.map((row) =>
        h.li.key(row.id).children(
          row.title,
          h.button.on("click", NoteBoardMessage.ClickedPin({ id: row.id })).children(
            row.pinned ? "Unpin" : "Pin"
          )
        )
      )
    )
})

// A union Model has no `$.evolve`. Match it and wrap the result in `$.set`,
// which also lets `.run` follow. `evolve` is for plain structs: on a
// `Schema.Class` instance it drops the prototype, so use `$.set` with a
// constructor there.
//
//   update: ($, { name }) =>
//     $.set(Auth.match($.model, {
//       LoggedOut: (auth) => auth,
//       LoggedIn: UiStruct.evolve({ name })
//     }))
