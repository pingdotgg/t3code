/**
 * @title Naming messages, events, Commands and mounts
 *
 * How to name messages, events, Commands, mounts and a component's Schemas.
 */
import { Note } from "#domain/Note"
import { Effect, Schema } from "effect"
import { Command, Mount, UiSchema } from "effect/ui"

// The naming follows Foldkit (https://foldkit.dev/best-practices/messages).
// A message is a fact about what happened, never an instruction, and
// `update` decides what the fact means for the current Model. `Set*`,
// `Update*` and bare imperatives such as `Save` or `GoHome` are out.
//
// A component's Schemas are `<Component>Props`, `<Component>Model`,
// `<Component>Message` and `<Component>Events`, with a type alias of the same
// name. Import them by name, never the module as a namespace.
export const NoteCardMessage = UiSchema.TaggedEnum({
  // From a view handler: verb first, past tense, the cause then the control.
  ClickedDelete: {},
  UpdatedTitle: { title: Schema.String },
  // Two DOM events are two messages, even when the handlers would differ by a
  // constant. Never `ChangedTitleFocus({ focused })` with a literal payload.
  FocusedTitleInput: {},
  BlurredTitleInput: {},
  // One message is fine when the payload is the value an event reports, or
  // says which of many: `UpdatedTitle({ title })`, `PressedKey({ key })`.
  PressedKey: { key: Schema.String },
  // Several causes (a button, Ctrl+S, an autosave): name what they share.
  RequestedSave: {},
  // A Command or mount result: `Succeeded` / `Failed` when it can fail,
  // `Completed` when it can't, then the definition's name.
  SucceededDeleteNote: {},
  FailedDeleteNote: { reason: Schema.String },
  CompletedMeasure: { width: Schema.Number },
  // A child's event: the event's verb, then this component's name for the
  // child. A kit `Select`'s `Picked` and `RequestedOpen` become
  // `PickedColorSelect` and `RequestedOpenColorSelect`, never a bare
  // `Picked`, since this union holds every other message too. There is no
  // `Got*` wrapper: a parent never sees a child's messages, only its events.
  PickedColorSelect: { value: Schema.String },
  // A child's failure: `Failed`, then the parent's name for the child.
  FailedPreview: {}
})

export const NoteCardEvents = UiSchema.TaggedEnum({
  // An event that reports: still true if the parent ignores it. Past tense,
  // no cause.
  Deleted: { id: Schema.String },
  // An event that requests a new prop value: `Requested` plus the change.
  RequestedClose: {},
  // A request may take the user's act instead, as `Toggled({ open })`, only
  // when every emit follows a user gesture and the payload carries the value
  // asked for. A bare `Opened` reads as state, so keep it for a component
  // that owns that state.
  Toggled: { open: Schema.Boolean }
})

// A Command is imperative, named for what its body does, not for what
// `update` does with the result: `WaitBeforeDismissal`, not `DismissAfter`.
// The key keeps its feature prefix, and its last segment matches the class.
export class DeleteNote extends Command.Service<DeleteNote>()(
  "notes/DeleteNote",
  { args: { note: Note }, success: NoteCardMessage }
) {}

// A mount is imperative for what it does to its element, and the binding
// matches the name string.
export const Measure = Mount.make(
  "Measure",
  {},
  (node: HTMLElement) => Effect.sync(() => node.getBoundingClientRect().width)
)

// Never add a no-op message such as `Noop`. A Command with nothing to report
// omits `success` (a `Command.Service`) or is piped through
// `Command.asNoop`, and a mount returns `Component.noop`. A message that
// names a real event stays, even when `update` returns the Model unchanged.
// A component with no messages at all takes `message: Schema.Never`.
