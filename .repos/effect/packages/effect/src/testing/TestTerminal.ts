/**
 * Provides scripted terminal input and captures displayed text for tests.
 *
 * Tests queue keys and text before or while a program reads terminal input,
 * then inspect the displayed text with {@link output}. Input is finite by default:
 * if a prompt still needs input when the script runs out, `Prompt.run` fails
 * with `Terminal.QuitError`.
 * Pass `open: true` to keep input open until {@link endInput}.
 *
 * @stability unstable
 * @since 4.1.8
 */
import type * as Cause from "../Cause.ts"
import * as Effect from "../Effect.ts"
import * as Layer from "../Layer.ts"
import * as Option from "../Option.ts"
import * as Queue from "../Queue.ts"
import * as Terminal from "../Terminal.ts"

/**
 * A `Terminal` that reads scripted input and records displayed text.
 *
 * **Details**
 *
 * Each reader takes the scripted input that is still unread. Input it leaves
 * unread returns to the script when its scope closes, so one script can feed
 * several `Prompt.run` calls in a row. Escape, Ctrl+C and Ctrl+D are
 * delivered and then end input for the current reader, as `NodeTerminal`
 * does.
 *
 * **Example** (Scripting a select prompt)
 *
 * ```ts import.meta.vitest
 * import { Effect } from "effect"
 * import { Prompt } from "effect/cli"
 * import { TestTerminal } from "effect/testing"
 *
 * const program = Effect.gen(function*() {
 *   yield* TestTerminal.inputKey("down")
 *   yield* TestTerminal.inputKey("enter")
 *
 *   return yield* Prompt.run(Prompt.Select({
 *     message: "Pick",
 *     choices: [{ title: "Alpha", value: "alpha" }, { title: "Beta", value: "beta" }]
 *   }))
 * }).pipe(Effect.provide(TestTerminal.layer()))
 *
 * await Effect.runPromise(program) // => "beta"
 * ```
 *
 * @see {@link layer} for providing a `TestTerminal` to an effect
 *
 * @stability unstable
 * @category models
 * @since 4.1.8
 */
export interface TestTerminal extends Terminal.Terminal {
  /**
   * Queues one key event per character of `text`, with `\n` as `enter`
   * and `\r` as `return`.
   */
  readonly inputText: (text: string) => Effect.Effect<void>
  /**
   * Queues one key event. Only single-character names carry `input`.
   */
  readonly inputKey: (name: string, modifiers?: TestTerminal.Modifiers) => Effect.Effect<void>
  /**
   * Ends input once the queued script has been read.
   */
  readonly endInput: Effect.Effect<void>
  /**
   * Returns every chunk passed to `display`, in order.
   */
  readonly output: Effect.Effect<ReadonlyArray<string>>
}

/**
 * Types used to configure a `TestTerminal`.
 *
 * @stability unstable
 * @since 4.1.8
 */
export declare namespace TestTerminal {
  /**
   * Modifier keys held during a scripted key event.
   *
   * @category models
   * @since 4.1.8
   */
  export interface Modifiers {
    readonly ctrl?: boolean | undefined
    readonly meta?: boolean | undefined
    readonly shift?: boolean | undefined
  }

  /**
   * Options for creating a `TestTerminal`.
   *
   * @category models
   * @since 4.1.8
   */
  export interface Options {
    /**
     * Number of columns the terminal reports.
     *
     * @default 80
     */
    readonly columns?: number | undefined
    /**
     * Number of rows the terminal reports.
     *
     * @default 24
     */
    readonly rows?: number | undefined
    /**
     * Keeps input open after the script runs out until `endInput`.
     *
     * @default false
     */
    readonly open?: boolean | undefined
  }
}

/**
 * Creates a `TestTerminal` with fixed dimensions and an empty script.
 *
 * **Details**
 *
 * `readLine` returns the text up to the next `enter` or `return`. When input
 * ends first, it returns the partial line, or fails with `Terminal.QuitError`
 * when no text was typed. Escape, Ctrl+C and Ctrl+D fail with `Terminal.QuitError`,
 * even after partial input.
 *
 * @see {@link layer} for providing the terminal as the `Terminal` service
 *
 * @stability unstable
 * @category constructors
 * @since 4.1.8
 */
export const make = (options?: TestTerminal.Options): Effect.Effect<TestTerminal> =>
  Effect.sync(() => {
    const columns = options?.columns ?? 80
    const rows = options?.rows ?? 24
    let open = options?.open === true
    let script: Array<Terminal.UserInput> = []
    const readers = new Set<Queue.Queue<Terminal.UserInput, Cause.Done>>()
    const output: Array<string> = []

    // The oldest reader receives input until its input ends or its scope closes.
    const deliver = () => {
      for (const reader of readers) {
        const quit = script.findIndex(isQuitKey)
        Queue.offerAllUnsafe(reader, script.splice(0, quit === -1 ? script.length : quit + 1))
        if (quit === -1 && open) return
        Queue.endUnsafe(reader)
        readers.delete(reader)
      }
    }

    const enqueue = (inputs: ReadonlyArray<Terminal.UserInput>) =>
      Effect.sync(() => {
        script = script.concat(inputs)
        deliver()
      })

    const readInput = Effect.acquireRelease(
      Effect.tap(Queue.make<Terminal.UserInput, Cause.Done>(), (reader) =>
        Effect.sync(() => {
          readers.add(reader)
          deliver()
        })),
      (reader) =>
        Effect.map(Queue.clear(reader), (unread) => {
          readers.delete(reader)
          Queue.endUnsafe(reader)
          script = unread.concat(script)
          deliver()
        })
    )

    const readLine = Effect.scoped(Effect.gen(function*() {
      const reader = yield* readInput
      let line = ""
      while (true) {
        const input = yield* Effect.option(Queue.take(reader))
        if (Option.isNone(input)) {
          return line.length > 0 ? line : yield* new Terminal.QuitError({})
        }
        if (isQuitKey(input.value)) return yield* new Terminal.QuitError({})
        const { key } = input.value
        if (key.name === "enter" || key.name === "return") return line
        if (Option.isSome(input.value.input)) line += input.value.input.value
      }
    }))

    const terminal = Terminal.make({
      columns: Effect.succeed(columns),
      rows: Effect.succeed(rows),
      size: Effect.acquireRelease(
        Effect.tap(Queue.make<Terminal.Size, Cause.Done>(), (queue) => Queue.offer(queue, { columns, rows })),
        Queue.end
      ),
      readInput,
      readLine,
      display: (text) =>
        Effect.sync(() => {
          output.push(text)
        })
    })

    return Object.assign(terminal, {
      inputText: (text: string) => enqueue(Array.from(text, textInput)),
      inputKey: (name: string, modifiers?: TestTerminal.Modifiers) => enqueue([keyInput(name, modifiers)]),
      endInput: Effect.sync(() => {
        open = false
        deliver()
      }),
      output: Effect.sync(() => output.slice())
    })
  })

/**
 * Creates a `Layer` that provides a fresh `TestTerminal` as the `Terminal`
 * service.
 *
 * **Example** (Feeding input to a running prompt)
 *
 * ```ts import.meta.vitest
 * import { Effect, Fiber } from "effect"
 * import { Prompt } from "effect/cli"
 * import { TestTerminal } from "effect/testing"
 *
 * const program = Effect.gen(function*() {
 *   const fiber = yield* Effect.forkChild(Prompt.run(Prompt.String({ message: "Name" })))
 *   yield* Effect.yieldNow
 *   yield* TestTerminal.inputText("Ada\n")
 *   return yield* Fiber.join(fiber)
 * }).pipe(Effect.provide(TestTerminal.layer({ open: true })))
 *
 * await Effect.runPromise(program) // => "Ada"
 * ```
 *
 * @see {@link TestTerminal.Options} for the terminal options
 *
 * @stability unstable
 * @category layers
 * @since 4.1.8
 */
export const layer = (options?: TestTerminal.Options): Layer.Layer<Terminal.Terminal> =>
  Layer.effect(Terminal.Terminal, make(options))

const testTerminalWith = <A>(
  f: (terminal: TestTerminal) => Effect.Effect<A>
): Effect.Effect<A, never, Terminal.Terminal> =>
  Effect.flatMap(Terminal.Terminal, (terminal) => f(terminal as TestTerminal))

/**
 * Queues one key event per character of `text` on the provided
 * `TestTerminal`, with `\n` as `enter` and `\r` as `return`.
 *
 * @see {@link inputKey} for named keys and modifiers
 *
 * @stability unstable
 * @category testing
 * @since 4.1.8
 */
export const inputText = (text: string): Effect.Effect<void, never, Terminal.Terminal> =>
  testTerminalWith((terminal) => terminal.inputText(text))

/**
 * Queues one key event on the provided `TestTerminal`.
 *
 * **Details**
 *
 * Only single-character names carry `input`. Escape, Ctrl+C and Ctrl+D end
 * input for the reader that receives them.
 *
 * @see {@link inputText} for typing text
 *
 * @stability unstable
 * @category testing
 * @since 4.1.8
 */
export const inputKey = (
  name: string,
  modifiers?: TestTerminal.Modifiers
): Effect.Effect<void, never, Terminal.Terminal> => testTerminalWith((terminal) => terminal.inputKey(name, modifiers))

/**
 * Ends input on a `TestTerminal` created with `open: true` once the queued
 * script has been read.
 *
 * @stability unstable
 * @category testing
 * @since 4.1.8
 */
export const endInput: Effect.Effect<void, never, Terminal.Terminal> = testTerminalWith((terminal) => terminal.endInput)

/**
 * Returns every chunk displayed on the provided `TestTerminal`, in order.
 *
 * @stability unstable
 * @category testing
 * @since 4.1.8
 */
export const output: Effect.Effect<ReadonlyArray<string>, never, Terminal.Terminal> = testTerminalWith((
  terminal
) => terminal.output)

const isQuitKey = ({ key }: Terminal.UserInput): boolean =>
  key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))

const keyInput = (name: string, modifiers?: TestTerminal.Modifiers): Terminal.UserInput => ({
  input: Array.from(name).length === 1 ? Option.some(name) : Option.none(),
  key: {
    name,
    ctrl: modifiers?.ctrl === true,
    meta: modifiers?.meta === true,
    shift: modifiers?.shift === true
  }
})

const textInput = (char: string): Terminal.UserInput =>
  keyInput(char === "\n" ? "enter" : char === "\r" ? "return" : char)
