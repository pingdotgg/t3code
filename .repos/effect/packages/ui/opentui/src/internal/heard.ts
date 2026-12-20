/**
 * What a global listener reports while a test tool fires an event: whether
 * one heard it, and whether one produced a message.
 *
 * @internal
 */

/** @internal */
export interface Heard {
  heard: boolean
  handled: boolean
}

let current: Heard | undefined

/**
 * Runs `fire` and returns its result with what the listeners it reached
 * reported. An event a listener fires reports to its own frame.
 *
 * @internal
 */
export const observe = <A>(fire: () => A): readonly [A, Heard] => {
  const outer = current
  const own: Heard = current = { heard: false, handled: false }
  try {
    return [fire(), own]
  } finally {
    current = outer
  }
}

/**
 * Called by a global listener as it runs, with whether it produced a message.
 *
 * @internal
 */
export const hear = (handled: boolean): void => {
  if (current === undefined) return
  current.heard = true
  if (handled) current.handled = true
}
