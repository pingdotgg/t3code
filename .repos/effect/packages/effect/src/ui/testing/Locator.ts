/**
 * Locators over a minimal structural tree, so one locator works on a story's
 * view value and on `TestHost`'s rendered tree alike.
 *
 * A node is anything with some of `tag`, `attrs`, `text` and `children`:
 * an element has a `tag`, a text node has `text`. Locators match elements.
 * `text` matches the innermost elements whose text contains the string,
 * `attr` and `className` match by attribute, `testId` by a web
 * `data-testid` or a React Native `testID`, and `inside` narrows a locator
 * to the subtree of another. `and` and `not` combine locators, so
 * `li.row:not(.selected) button` is
 * `inside(and(tag("li"), className("row"), not(className("selected"))), tag("button"))`.
 * Locators are pipeable, and `inside` and `and` have pipe forms.
 *
 * **Example** (Finding a row's button)
 *
 * ```ts import.meta.vitest
 * import { Locator } from "effect/ui/testing"
 *
 * const row = (id: string) => ({
 *   tag: "li",
 *   attrs: { "data-testid": id },
 *   children: [{ tag: "button", children: [{ text: "Save" }] }]
 * })
 * const tree = { tag: "ul", children: [row("row-1"), row("row-2")] }
 *
 * const button = Locator.get(tree, Locator.inside(Locator.testId("row-2"), Locator.text("Save")))
 * console.log(button === tree.children[1].children[0]) // true
 *
 * const piped = Locator.text("Save").pipe(Locator.inside(Locator.testId("row-2")))
 * console.log(Locator.get(tree, piped) === button) // true
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */

import type { Pipeable } from "../../Pipeable.ts"
import { pipeArguments } from "../../Pipeable.ts"
import { matcher, own } from "../internal/attrs.ts"

/**
 * The structural tree every locator runs over.
 *
 * **Details**
 *
 * `props` holds the typed values set with `.prop`, such as a field's
 * `value` and `checked`, which aren't attributes. A scene's view value and a
 * `TestHost` tree both have them, and a vocabulary's readers, such as
 * `HtmlLocator.value`, read them.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Node {
  readonly tag?: string | undefined
  readonly attrs?: Readonly<Record<string, string | undefined>> | undefined
  readonly props?: Readonly<Record<string, unknown>> | undefined
  readonly text?: string | undefined
  readonly children?: ReadonlyArray<Node> | undefined
}

/**
 * Finds elements under a root, in document order.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Locator extends Pipeable {
  readonly description: string
  readonly all: <N extends Node>(root: N) => ReadonlyArray<N>
}

/**
 * The text of a node and everything under it.
 *
 * @stability unstable
 * @category getters
 * @since 4.2.0
 */
export const textOf = (node: Node): string => {
  let text = ""
  preorder(node, (node) => {
    if (node.text === undefined || node.tag !== undefined) return true
    text += node.text
    return false
  })
  return text
}

/**
 * Every element under `root`, `root` included, in document order.
 *
 * @stability unstable
 * @category getters
 * @since 4.2.0
 */
export const elements = <N extends Node>(root: N): ReadonlyArray<N> => {
  const out: Array<N> = []
  preorder(root, (node) => {
    if (node.tag !== undefined) out.push(node as N)
    return true
  })
  return out
}

/**
 * Visits nodes in document order without recursion. Returning false from
 * `visit` skips that node's children.
 */
const preorder = (root: Node, visit: (node: Node) => boolean): void => {
  const pending: Array<Node> = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    if (!visit(node)) continue
    const children = node.children
    if (children === undefined) continue
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index]
      if (child !== undefined) pending.push(child)
    }
  }
}

/**
 * The elements directly under `node`. A node with children but no tag, such
 * as the content a story shows under a child's slots, is seen through.
 */
const childElements = (node: Node): ReadonlyArray<Node> => {
  const out: Array<Node> = []
  preorder(node, (child) => {
    if (child === node || child.tag === undefined) return true
    out.push(child)
    return false
  })
  return out
}

const LocatorProto = {
  pipe() {
    return pipeArguments(this, arguments)
  }
}

/**
 * A locator from its description and the function that finds its elements
 * under a root, in document order.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const make = (
  description: string,
  all: <N extends Node>(root: N) => ReadonlyArray<N>
): Locator => {
  const locator = Object.create(LocatorProto)
  locator.description = description
  locator.all = all
  return locator
}

const where = (description: string, keep: (node: Node) => boolean): Locator =>
  make(description, (root) => elements(root).filter(keep))

/**
 * The innermost elements whose text contains `text`, or equals it with
 * `{ exact: true }`.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const text = (
  text: string,
  options?: { readonly exact?: boolean | undefined }
): Locator => {
  const matches = (node: Node) =>
    options?.exact === true
      ? textOf(node).trim() === text
      : textOf(node).includes(text)
  return where(
    `text ${JSON.stringify(text)}`,
    (node) => matches(node) && !childElements(node).some(matches)
  )
}

/**
 * Elements with the attribute `name`, equal to or matching `value` when one
 * is given.
 *
 * **Details**
 *
 * A string matches the whole value, so `attr("class", "row")` skips
 * `class="row selected"`; use `className` for that. A prefix is `/^prefix/`.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const attr = (name: string, value?: string | RegExp): Locator => {
  if (value === undefined) {
    return where(`[${name}]`, (node) => own(node.attrs, name) !== undefined)
  }
  const test = matcher(value)
  return where(
    `[${name}=${typeof value === "string" ? JSON.stringify(value) : value}]`,
    (node) => {
      const actual = own(node.attrs, name)
      return actual !== undefined && test(actual)
    }
  )
}

/**
 * Elements whose `class` has the token `name`, split on ASCII whitespace as
 * in CSS.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const className = (name: string): Locator =>
  where(
    `.${name}`,
    (node) =>
      name !== "" &&
      own(node.attrs, "class")?.split(/[\t\n\f\r ]/).includes(name) === true
  )

/**
 * Elements whose `data-testid` attribute, or React Native `testID` prop,
 * equals `id`.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const testId = (id: string): Locator =>
  where(
    `testId ${JSON.stringify(id)}`,
    (node) => own(node.attrs, "data-testid") === id || node.props?.testID === id
  )

/**
 * Elements with the tag `tag`.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const tag = (tag: string): Locator => where(`<${tag}>`, (node) => node.tag === tag)

/**
 * Matches of `locator` that are descendants of elements matched by `container`.
 * The container comes first in both forms: `button.pipe(Locator.inside(form))`
 * is `Locator.inside(form, button)`.
 *
 * @stability unstable
 * @category locators
 * @since 4.2.0
 */
export const inside: {
  (container: Locator): (locator: Locator) => Locator
  (container: Locator, locator: Locator): Locator
} = (container: Locator, locator?: Locator): any =>
  locator === undefined
    ? (locator: Locator) => inside(container, locator)
    : make(`${locator.description} inside ${container.description}`, (root) => {
      const found = new Set<any>()
      for (const outer of container.all(root)) {
        for (const node of locator.all(outer)) {
          if (node !== outer) found.add(node)
        }
      }
      return elements(root).filter((node) => found.has(node))
    })

/**
 * Elements every locator finds. `self.pipe(Locator.and(that))` is
 * `Locator.and(self, that)`.
 *
 * @stability unstable
 * @category combinators
 * @since 4.2.0
 */
export const and: {
  (that: Locator): (self: Locator) => Locator
  (self: Locator, that: Locator, ...rest: ReadonlyArray<Locator>): Locator
} = (first: Locator, ...rest: ReadonlyArray<Locator>): any =>
  rest.length === 0 ? (self: Locator) => and(self, first) : make(
    [first, ...rest].map((locator) => locator.description).join(" and "),
    (root) => {
      const found = rest.map((locator) => new Set<Node>(locator.all(root)))
      return first.all(root).filter((node) => found.every((set) => set.has(node)))
    }
  )

/**
 * Elements under the root, the root included, that `locator` doesn't find.
 *
 * **Details**
 *
 * `not(text("Save"))` also finds the ancestors of the innermost match, since
 * `text` finds only that one.
 *
 * @stability unstable
 * @category combinators
 * @since 4.2.0
 */
export const not = (locator: Locator): Locator =>
  make(`not ${locator.description}`, (root) => {
    const found = new Set<Node>(locator.all(root))
    return elements(root).filter((node) => !found.has(node))
  })

/**
 * Every match, in document order.
 *
 * @stability unstable
 * @category queries
 * @since 4.2.0
 */
export const all = <N extends Node>(
  root: N,
  locator: Locator
): ReadonlyArray<N> => locator.all(root)

/**
 * The one match, or `undefined`. Throws when there are several.
 *
 * @stability unstable
 * @category queries
 * @since 4.2.0
 */
export const query = <N extends Node>(
  root: N,
  locator: Locator
): N | undefined => {
  const found = locator.all(root)
  if (found.length > 1) {
    throw new Error(
      `Locator: ${found.length} elements match ${locator.description}`
    )
  }
  return found[0]
}

/**
 * The one match. Throws when there's none or several.
 *
 * @stability unstable
 * @category queries
 * @since 4.2.0
 */
export const get = <N extends Node>(root: N, locator: Locator): N => {
  const found = query(root, locator)
  if (found === undefined) {
    throw new Error(`Locator: nothing matches ${locator.description}`)
  }
  return found
}

/**
 * A node that can receive events, as `TestHost`'s nodes can.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Firable extends Node {
  readonly fire: (event: string, payload: unknown) => void
}

/**
 * Sends `event` with `payload` to `node`. The innermost element with a
 * handler for it, `node` or an ancestor, gets it.
 *
 * **Details**
 *
 * Payloads are plain data shaped by the vocabulary, such as `{ value }` for
 * `input`. A scene's view value has no host, so scene tests use the
 * `fire` and `click` steps of `Scene.Steps` instead.
 *
 * @stability unstable
 * @category events
 * @since 4.2.0
 */
export const fire = (
  node: Firable,
  event: string,
  payload: unknown = {}
): void => node.fire(event, payload)
