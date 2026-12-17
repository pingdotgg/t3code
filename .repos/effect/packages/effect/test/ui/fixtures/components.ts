/**
 * The components the tests drive: a counter, a todo row that saves through a
 * Command service and reports to its parent, and the list that reacts to it.
 */
import { Effect, Schema, Stream } from "effect"
import { KeyValueStore } from "effect/persistence"
import { Command, Component, Subscription, UiSchema } from "effect/ui"

// ---------------------------------------------------------------------------
// Counter
// ---------------------------------------------------------------------------

export const CounterMessage = UiSchema.TaggedEnum({
  Increment: {},
  Decrement: {}
})
export type CounterMessage = typeof CounterMessage.Type

export const Counter = Component.define({
  name: "Counter",
  props: Schema.Struct({ initial: Schema.Number }),
  model: Schema.Struct({ count: Schema.Number }),
  message: CounterMessage
}).make({
  init: ($) => ({ count: $.props.initial }),
  update: ($, message) =>
    CounterMessage.match(message, {
      Increment: () => ({ count: $.model.count + 1 }),
      Decrement: () => ({ count: $.model.count - 1 })
    }),
  view: (h, model) =>
    h.el(
      "div",
      h.el("button").on("click", CounterMessage.Decrement()).children("-"),
      h.el("span", String(model.count)),
      h.el("button").on("click", CounterMessage.Increment()).children("+")
    )
})

// ---------------------------------------------------------------------------
// TodoItem: saves through a Command service, reports a toggle to its parent
// ---------------------------------------------------------------------------

export const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  done: Schema.Boolean
})
export type Todo = typeof Todo.Type

export const TodoItemMessage = UiSchema.TaggedEnum({
  Toggle: {},
  Save: {},
  Saved: {},
  SaveFailed: { reason: Schema.String }
})
export type TodoItemMessage = typeof TodoItemMessage.Type

export const TodoItemEvents = UiSchema.TaggedEnum({
  Toggled: { done: Schema.Boolean }
})
export type TodoItemEvents = typeof TodoItemEvents.Type

const encodeTodo = Schema.encodeSync(Schema.fromJsonString(Todo))

export class SaveTodo extends Command.Service<SaveTodo>()(
  "todos/SaveTodo",
  { args: Todo, success: TodoItemMessage, invalidates: () => [] }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const kv = yield* KeyValueStore.KeyValueStore
      return (todo) =>
        kv.set(`todo/${todo.id}`, encodeTodo(todo)).pipe(
          Effect.as(TodoItemMessage.Saved()),
          Effect.catchTag("KeyValueStoreError", (error) =>
            Effect.succeed(
              TodoItemMessage.SaveFailed({ reason: error.message })
            ))
        )
    })
  )
}

export const TodoItem = Component.define({
  name: "TodoItem",
  props: Schema.Struct({ todo: Todo }),
  model: Schema.Struct({ saving: Schema.Boolean }),
  message: TodoItemMessage,
  events: TodoItemEvents
}).make({
  init: ($) => $.set({ saving: false }),
  update: ($, message) =>
    TodoItemMessage.match(message, {
      Toggle: () => $.emit(TodoItemEvents.Toggled({ done: !$.props.todo.done })),
      Save: () => $.set({ saving: true }).run(SaveTodo.make($.props.todo)),
      Saved: () => ({ saving: false }),
      SaveFailed: () => ({ saving: false })
    }),
  view: (h, model) =>
    h.el(
      "li",
      h.el("button").on("click", TodoItemMessage.Toggle()).children(
        h.props.todo.done ? "[x]" : "[ ]"
      ),
      h.el("span", h.props.todo.title),
      h.el("button").on("click", TodoItemMessage.Save()).children(
        model.saving ? "saving" : "save"
      )
    )
})

// ---------------------------------------------------------------------------
// TodoList: keyed TodoItem children, reacting to what a row reports
// ---------------------------------------------------------------------------

export const TodoListMessage = UiSchema.TaggedEnum({
  SetDone: { id: Schema.String, done: Schema.Boolean },
  RowFailed: { id: Schema.String }
})
export type TodoListMessage = typeof TodoListMessage.Type

export const TodoList = Component.define({
  name: "TodoList",
  props: Schema.Struct({ initial: Schema.Array(Todo) }),
  model: Schema.Struct({
    todos: Schema.Array(Todo),
    failed: Schema.Array(Schema.String)
  }),
  message: TodoListMessage
}).make({
  init: ($) => ({ todos: $.props.initial, failed: [] }),
  update: ($, message) =>
    TodoListMessage.match(message, {
      SetDone: ({ done, id }) => ({
        ...$.model,
        todos: $.model.todos.map((todo) => todo.id === id ? { ...todo, done } : todo)
      }),
      RowFailed: ({ id }) => ({ ...$.model, failed: [...$.model.failed, id] })
    }),
  view: (h, model) =>
    h.el(
      "ul",
      model.todos.map((todo) =>
        TodoItem(h, {
          key: todo.id,
          props: { todo },
          onEmit: (events) => TodoListMessage.SetDone({ id: todo.id, done: events.done }),
          onFailure: () => TodoListMessage.RowFailed({ id: todo.id }),
          fallback: () => h.el("li", `${todo.title} failed`)
        })
      ),
      model.failed.length > 0 &&
        h.el("li", `rows failed: ${model.failed.join(",")}`)
    )
})

// ---------------------------------------------------------------------------
// Search: Command modes, a stream Command, an interrupt, and a Subscription
// ---------------------------------------------------------------------------

export const SearchMessage = UiSchema.TaggedEnum({
  Query: { text: Schema.String },
  Results: { items: Schema.Array(Schema.String) },
  Start: {},
  Cancel: {},
  Progress: { percent: Schema.Number },
  Tick: {}
})
export type SearchMessage = typeof SearchMessage.Type

export const Search = Command.make(
  "Search",
  { args: { text: Schema.String }, mode: "switch" },
  ({ text }) => Effect.succeed(SearchMessage.Results({ items: [text] }))
)

export const Upload = Command.make(
  "Upload",
  {
    args: { name: Schema.String },
    stream: true,
    mode: "queue",
    group: ["name"]
  },
  () => Stream.make(SearchMessage.Progress({ percent: 100 }))
)

export const SearchBox = Component.define({
  name: "SearchBox",
  model: Schema.Struct({
    text: Schema.String,
    items: Schema.Array(Schema.String),
    percent: Schema.Number,
    ticks: Schema.Number
  }),
  message: SearchMessage
}).make({
  init: () => ({ text: "", items: [], percent: 0, ticks: 0 }),
  update: ($, message) =>
    SearchMessage.match(message, {
      Query: ({ text }) => $.set({ ...$.model, text }).run(Search.make({ text })),
      Results: ({ items }) => ({ ...$.model, items }),
      Start: () => $.run(Upload.make({ name: "photo.png" })),
      Cancel: () => $.run(Command.interrupt(Upload, { name: "photo.png" })),
      Progress: ({ percent }) => ({ ...$.model, percent }),
      Tick: () => ({ ...$.model, ticks: $.model.ticks + 1 })
    }),
  view: (h, model) => h.el("div", model.text),
  subscriptions: ({ model }) => [
    model.percent > 0 && model.percent < 100 &&
    Subscription.make("tick", Stream.make(SearchMessage.Tick())),
    Subscription.make("query", model.text, () => Stream.empty)
  ]
})
