/**
 * Matches typed prefixes against enabled items in a labelled list, with
 * repeated-letter cycling. Use it to add type-to-jump navigation to a picker.
 *
 * **Details**
 *
 * Keep `Typeahead.State` in your component's Model, call `Typeahead.step` in
 * `update`, and use `Typeahead.waitReset` to send a message that resets the
 * buffer after a pause.
 *
 * **Example** (Typing to jump and cycling on repeated letters)
 *
 * ```ts import.meta.vitest
 * import { Typeahead } from "effect/ui/kit"
 *
 * const items = [
 *   { label: "Apple" },
 *   { label: "Apricot", disabled: true },
 *   { label: "Avocado" },
 *   { label: "Banana" }
 * ]
 *
 * const first = Typeahead.step(Typeahead.initial, "a", items, -1)
 * if (first.index !== 0) throw new Error("should match Apple")
 *
 * // Repeating the same letter cycles past disabled Apricot to Avocado.
 * const second = Typeahead.step(first.state, "a", items, first.index)
 * if (second.index !== 2) throw new Error("should cycle to Avocado")
 *
 * // Resetting clears the buffer so typing starts fresh.
 * const cleared = Typeahead.reset(second.state)
 * if (Typeahead.isTyping(cleared)) throw new Error("buffer should be cleared")
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Schema from "../../Schema.ts"
import * as Command from "../Command.ts"
import type * as Html from "../html/Html.ts"
import { sleep } from "./internal/sleep.ts"
import { available } from "./ListNavigation.ts"

const defaultDelay = 750

/**
 * A labelled item for `step`. Disabled items are skipped.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Item {
  readonly label: string
  readonly disabled?: boolean | undefined
}

/**
 * The typeahead buffer stored in a component's Model.
 *
 * @stability unstable
 * @category schemas
 * @since 4.2.0
 */
export const State = Schema.Struct({
  typed: Schema.String,
  typedFrom: Schema.Number,
  matched: Schema.Number
})

/**
 * The typeahead buffer stored in a component's Model.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type State = typeof State.Type

/**
 * The result of `step`: the next `State` to store in the Model, and `index`,
 * the index of the matched item in `items` or `-1` when nothing matched.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Step {
  readonly state: State
  readonly index: number
}

/**
 * The subset of `Html.KeyPayload` that `isPrintable` inspects.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type KeyEvent = Pick<
  Html.KeyPayload,
  "key" | "alt" | "ctrl" | "meta" | "composing"
>

/**
 * The initial empty `State`.
 *
 * @stability unstable
 * @category constants
 * @since 4.2.0
 */
export const initial: State = {
  typed: "",
  typedFrom: -1,
  matched: -1
}

const matchOf = (
  items: ReadonlyArray<Item>,
  text: string,
  start: number
): number => {
  if (items.length === 0) return -1
  const lower = text.toLowerCase()
  const from = ((start % items.length) + items.length) % items.length
  for (let offset = 0; offset < items.length; offset++) {
    const index = (from + offset) % items.length
    const item = items[index]!
    if (available(item) && item.label.toLowerCase().startsWith(lower)) {
      return index
    }
  }
  return -1
}

/**
 * Appends `key` to the buffer and returns the next state and matching index
 * (`-1` if no item matches). A new search starts after `from` (the start of
 * `items` when `from` is `-1`).
 *
 * **Details**
 *
 * Matching is case-insensitive and skips disabled items. Pressing the same
 * single letter repeatedly cycles through items starting with that letter,
 * unless an enabled item's label begins with that letter doubled (such as
 * `"Aaron"`). A space that fails to extend a match is kept in the buffer so
 * multi-word labels can still match; any other unmatched key clears it.
 *
 * @stability unstable
 * @category matching
 * @since 4.2.0
 */
export const step = (
  state: State,
  key: string,
  items: ReadonlyArray<Item>,
  from = -1
): Step => {
  let typed = state.typed
  let typedFrom = typed === "" ? from : state.typedFrom
  if (
    typed.toLowerCase() === key.toLowerCase() &&
    matchOf(items, typed + key, 0) === -1
  ) {
    typed = ""
    typedFrom = state.matched
  }
  typed += key
  const index = matchOf(items, typed, typedFrom + 1)
  if (index !== -1) {
    return { state: { typed, typedFrom, matched: index }, index }
  }
  return {
    state: {
      typed: key === " " ? typed : "",
      typedFrom,
      matched: state.matched
    },
    index
  }
}

/**
 * Clears the buffered text so the next key starts a fresh search.
 *
 * @stability unstable
 * @category matching
 * @since 4.2.0
 */
export const reset = (state: State): State => state.typed === "" ? state : { ...state, typed: "" }

/**
 * Returns `true` while characters are buffered in `state`.
 *
 * **Details**
 *
 * Use it to distinguish a Space pressed mid-word (part of typeahead) from a
 * standalone Space (which activates the highlighted item or opens a trigger).
 *
 * @stability unstable
 * @category guards
 * @since 4.2.0
 */
export const isTyping = (state: State): boolean => state.typed !== ""

/**
 * Returns `true` when a keydown payload is a single printable character that
 * is not part of an IME composition and has no `Alt`, `Ctrl` or `Meta`
 * modifier.
 *
 * @stability unstable
 * @category guards
 * @since 4.2.0
 */
export const isPrintable = (event: KeyEvent): boolean =>
  !event.composing && event.key.length === 1 && !event.alt && !event.ctrl &&
  !event.meta

/**
 * The reset timer Command. In stories, resolve it with
 * `.resolve(Typeahead.WaitReset, undefined)`.
 *
 * **Details**
 *
 * Waits `delay` milliseconds (750 ms when omitted). Each new
 * run interrupts the previous one in the same component instance.
 *
 * @stability unstable
 * @category commands
 * @since 4.2.0
 */
export const WaitReset: Command.Factory<
  { readonly delay?: number | undefined },
  void
> = Command.make(
  "Typeahead.waitReset",
  { args: { delay: Schema.optional(Schema.Number) }, mode: "switch" },
  ({ delay }) => sleep(delay ?? defaultDelay)
)

/**
 * Creates a Command that sends `onComplete`'s message after `delay`
 * milliseconds (default: 750). Running it again restarts the timer.
 *
 * @stability unstable
 * @category commands
 * @since 4.2.0
 */
export const waitReset = <Msg>(
  onComplete: () => Msg,
  delay?: number | undefined
): Command.Mapped<Command.Issued<void, never, void, "Effect">, Msg> =>
  Command.map(
    WaitReset.make(delay === undefined ? {} : { delay }),
    onComplete
  )
