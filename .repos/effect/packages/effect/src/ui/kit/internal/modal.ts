import * as HtmlSubscription from "../../html/HtmlSubscription.ts"
import { composedParent, isElement, isHTMLElement, perDocument, saved } from "./dom.ts"

// A dialog drawn in place, with `topLayer: false`, is never modal.
export const modalOf = (props: {
  readonly modal?: boolean | "trap-focus" | undefined
  readonly topLayer?: boolean | undefined
}): boolean | "trap-focus" => props.topLayer === false ? false : props.modal ?? true

// `keep` layers stay usable above a hiding layer, as with a non-modal
// dialog opened above a modal dialog.
export type LayerMode = "keep" | "hide" | "inert"

interface Layer {
  readonly inside: Element
  readonly also: ReadonlyArray<Element>
  readonly order: number
  readonly mode: LayerMode
}

interface Marking {
  readonly undo: () => void
  readonly blocks: (target: Node) => boolean
}

interface Stack {
  readonly layers: Array<Layer>
  // The top layer, the top inert layer and the kept layers above them.
  marked: ReadonlyArray<Layer | undefined>
  marking: Marking | undefined
  locks: number
  unlock: (() => void) | undefined
}

const stackOf = perDocument((): Stack => ({
  layers: [],
  marked: [undefined, undefined],
  marking: undefined,
  locks: 0,
  unlock: undefined
}))

const within = (outer: Node, node: Node | null): boolean => {
  for (; node !== null; node = composedParent(node)) {
    if (node === outer) return true
  }
  return false
}

// Live regions, and the DevTools inspector, which raises itself above modals.
// `timer` and `marquee` are left out, as their implicit `aria-live` is off.
const exposed = "[aria-live],[role=\"alert\"],[role=\"status\"],[role=\"log\"],output,[data-effect-ui-devtools]"

// A trap-focus layer above an inert layer hides the underlying popup with
// `aria-hidden`, so it still receives presses. The page outside stays inert.
const hide = (
  { also, inside }: Layer,
  inert: Element | undefined,
  kept: ReadonlyArray<Element>
): Marking => {
  const body = inside.ownerDocument.body
  if (body === null) return { undo: () => {}, blocks: () => false }
  const inertFor = (child: Element) => inert !== undefined && !within(inert, child)
  // The kit's marks, with the value each attribute had before.
  const marks = new Map<Element, readonly [string, string | null]>()
  const unmark = (
    element: Element,
    [name, before]: readonly [string, string | null]
  ) => {
    marks.delete(element)
    if (before === null) element.removeAttribute(name)
    else element.setAttribute(name, before)
  }
  let keep = new Set<Node>()
  let stops = new Set<Node>()
  let shadows: Array<ShadowRoot> = []
  const observer = new MutationObserver((records) => sync(records))
  const mark = () => {
    // Walking body does not enter shadow roots, so walk each ancestor root too.
    const roots: Array<ParentNode> = [body]
    keep = new Set()
    stops = new Set()
    shadows = []
    const stop = (element: Element) => {
      for (
        let node: Node | null = element;
        node !== null && !keep.has(node);
        node = composedParent(node)
      ) {
        keep.add(node)
        if (node.nodeType === 11) {
          roots.push(node as ShadowRoot)
          shadows.push(node as ShadowRoot)
        }
      }
      stops.add(element)
    }
    ;[inside, ...also, ...kept].forEach(stop)
    roots.forEach((root) => root.querySelectorAll(exposed).forEach(stop))
    const next = new Map<Element, string>()
    const walk = (parent: ParentNode) => {
      // A walked host's light children show through its slots, so they take
      // the marks of where they are slotted, in the flat tree.
      const host = shadows.some((shadow) => shadow.host === parent)
      for (const child of Array.from(parent.children)) {
        if (child.localName === "script") continue
        if (!keep.has(child)) {
          if (host) continue
          // `inert` applies to HTML elements only, so the others are hidden,
          // and `blocks` covers their focus.
          next.set(
            child,
            inertFor(child) && isHTMLElement(child) ? "inert" : "aria-hidden"
          )
        } else if (!stops.has(child)) walk(child)
      }
    }
    roots.forEach(walk)
    for (const [element, mark] of marks) {
      if (next.get(element) !== mark[0]) unmark(element, mark)
    }
    for (const [element, name] of next) {
      if (marks.has(element) || element.hasAttribute("inert")) continue
      const before = element.getAttribute(name)
      if (before !== null && before !== "false") continue
      element.setAttribute(name, name === "inert" ? "" : "true")
      marks.set(element, [name, before])
    }
    roots.forEach((root) =>
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributeFilter: ["role", "aria-live"]
      })
    )
  }
  // Only a change beside a kept path, a marked element moving, a live region
  // arriving, or an element gaining or losing a live role can change the marks.
  const sync = (records: ReadonlyArray<MutationRecord>) => {
    if (
      records.some(({ addedNodes, target, type }) =>
        type === "attributes"
          ? (target as Element).matches(exposed) !== stops.has(target) :
          keep.has(target) && !stops.has(target) ||
          Array.from(addedNodes).some((node) =>
            isElement(node) &&
            (marks.has(node) || node.matches(exposed) ||
              node.querySelector(exposed) !== null)
          )
      )
    ) mark()
  }
  // The flat tree's parent: a walked host's light child is in its slot.
  const flatParent = (node: Node): Node | null => {
    const parent = composedParent(node)
    const shadow = node.parentNode === parent
      ? shadows.find((shadow) => shadow.host === parent)
      : undefined
    if (shadow === undefined) return parent
    for (const slot of Array.from(shadow.querySelectorAll("slot"))) {
      if (slot.assignedNodes().includes(node as ChildNode)) return slot
    }
    return parent
  }
  mark()
  return {
    undo: () => {
      observer.disconnect()
      marks.forEach((mark, element) => unmark(element, mark))
    },
    blocks: (target) => {
      sync(observer.takeRecords())
      // Keep walking past the first kept ancestor: an enclosing live region
      // may allow focus throughout its subtree.
      let at: Node | null = null
      for (
        let node: Node | null = target, child = target;
        node !== null;
        child = node, node = flatParent(node)
      ) {
        if (stops.has(node)) return false
        if (keep.has(node)) at ??= child
      }
      // Focus on `body` is no focus at all.
      return at !== body && isElement(at) && inertFor(at)
    }
  }
}

const topOf = (layers: ReadonlyArray<Layer>): Layer | undefined =>
  layers.reduce<Layer | undefined>(
    (top, layer) =>
      top === undefined || within(top.inside, layer.inside) ||
        (!within(layer.inside, top.inside) && layer.order >= top.order)
        ? layer
        : top,
    undefined
  )

const refresh = (stack: Stack) => {
  const hiding = stack.layers.filter((layer) => layer.mode !== "keep")
  const top = topOf(hiding)
  const marked = [
    top,
    topOf(hiding.filter((layer) => layer.mode === "inert")),
    ...stack.layers.filter((layer) => layer.mode === "keep" && top !== undefined && layer.order > top.order)
  ]
  if (
    marked.length === stack.marked.length &&
    marked.every((layer, i) => layer === stack.marked[i])
  ) return
  stack.marking?.undo()
  stack.marked = marked
  const [, inert, ...kept] = marked
  stack.marking = top === undefined
    ? undefined
    : hide(top, inert?.inside, kept.map((layer) => layer!.inside))
}

let lastOrder = 0

export const nextLayerOrder = (): number => ++lastOrder

export const hideOthers = (
  inside: Element,
  order: number,
  also: ReadonlyArray<Element>,
  mode: LayerMode = "hide"
): () => void => {
  const stack = stackOf(inside.ownerDocument)
  const entry = { inside, also, order, mode }
  stack.layers.push(entry)
  refresh(stack)
  const unhold = mode === "keep"
    ? undefined
    : HtmlSubscription.holdModal(inside)
  return () => {
    stack.layers.splice(stack.layers.indexOf(entry), 1)
    refresh(stack)
    unhold?.()
  }
}

// Whether focus on `target` escapes the inert page behind `inside`: on an
// SVG element, an element added this task, or an ancestor of `inside` that
// can't be inert without disabling the dialog too.
export const blocked = (inside: Element, target: Node): boolean => {
  const stack = stackOf(inside.ownerDocument)
  return stack.marked[1]?.inside === inside &&
    stack.marking?.blocks(target) === true
}

const overflows = (style: CSSStyleDeclaration): boolean =>
  /auto|scroll|overlay|hidden|clip/.test(
    style.overflow + style.overflowY + style.overflowX
  ) &&
  style.display !== "inline" && style.display !== "contents"

const lock = (document: Document): (() => void) | undefined => {
  const view = document.defaultView
  const html = document.documentElement
  const body = document.body
  if (view === null || body === null) return undefined
  const htmlStyle = view.getComputedStyle(html)
  const scroller = overflows(htmlStyle) ? html : body
  if (/hidden|clip/.test(view.getComputedStyle(scroller).overflowY)) {
    return undefined
  }
  const gutter = htmlStyle.scrollbarGutter.includes("both-edges")
    ? "stable both-edges"
    : "stable"
  const scrollbar = view.innerWidth - html.clientWidth > 0
  const width = scrollbar ? scroller.offsetWidth : 0
  const held = [
    saved(html, ["scrollbarGutter"]),
    saved(scroller, ["overflowX", "overflowY"])
  ]
  const undo = () => held.forEach((restore) => restore())
  if (scrollbar) html.style.scrollbarGutter = gutter
  scroller.style.overflowX = "hidden"
  scroller.style.overflowY = "hidden"
  if (!scrollbar || scroller.offsetWidth === width) return undo
  undo()
  // Without a stable gutter the scrollbar went and the page shifted, so
  // `<html>` keeps its scrollbar and `<body>`, cut to the viewport, holds the
  // page at its scroll position.
  const bodyStyle = view.getComputedStyle(body)
  const top = html.scrollTop
  const left = html.scrollLeft
  const scrollbarWidth = Math.max(0, view.innerWidth - body.clientWidth)
  const scrollbarHeight = Math.max(0, view.innerHeight - body.clientHeight)
  const marginY = parseFloat(bodyStyle.marginTop) +
    parseFloat(bodyStyle.marginBottom)
  const marginX = parseFloat(bodyStyle.marginLeft) +
    parseFloat(bodyStyle.marginRight)
  const scrollsY = html.scrollHeight > html.clientHeight ||
    /scroll/.test(htmlStyle.overflowY + bodyStyle.overflowY)
  const scrollsX = html.scrollWidth > html.clientWidth ||
    /scroll/.test(htmlStyle.overflowX + bodyStyle.overflowX)
  const restore = [
    saved(html, ["overflowX", "overflowY", "scrollbarGutter"]),
    saved(body, [
      "position",
      "height",
      "width",
      "boxSizing",
      "overflowX",
      "overflowY"
    ])
  ]
  html.style.scrollbarGutter = gutter
  html.style.overflowY = scrollsY ? "scroll" : "hidden"
  html.style.overflowX = scrollsX ? "scroll" : "hidden"
  body.style.position = "relative"
  body.style.height = `calc(100dvh - ${marginY + scrollbarHeight}px)`
  body.style.width = `calc(100vw - ${marginX + scrollbarWidth}px)`
  body.style.boxSizing = "border-box"
  body.style.overflowX = "hidden"
  body.style.overflowY = "hidden"
  body.scrollTop = top
  body.scrollLeft = left
  return () => {
    restore.forEach((undo) => undo())
    html.scrollTop = top
    html.scrollLeft = left
  }
}

export const holdScroll = (node: HTMLElement, touch: boolean): () => void => {
  const html = node.ownerDocument.documentElement
  const wide = !touch ||
    (html.clientWidth > 0 && node.offsetWidth >= html.clientWidth - 20)
  return wide ? lockScroll(node.ownerDocument) : () => {}
}

// With `hide`, screen readers see only `node`, those elements, live regions
// and newer `keep` layers.
export const holdLayer = (
  node: HTMLElement,
  order: number,
  options: {
    readonly scroll: boolean
    readonly touch: boolean
    readonly hide: ReadonlyArray<Element> | undefined
    readonly mode?: LayerMode | undefined
  }
): () => void => {
  const unlock = options.scroll ? holdScroll(node, options.touch) : undefined
  const shown = options.hide === undefined
    ? undefined
    : hideOthers(node, order, options.hide, options.mode)
  return () => {
    unlock?.()
    shown?.()
  }
}

export const lockScroll = (document: Document): () => void => {
  const stack = stackOf(document)
  if (stack.locks++ === 0) stack.unlock = lock(document)
  return () => {
    if (--stack.locks > 0) return
    stack.unlock?.()
    stack.unlock = undefined
  }
}
