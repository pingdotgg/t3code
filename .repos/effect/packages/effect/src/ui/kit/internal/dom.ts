export const isElement = (node: unknown): node is Element => (node as Node | null)?.nodeType === 1

export const composedParent = (node: Node): Node | null => node.parentNode ?? (node as Partial<ShadowRoot>).host ?? null

export const rootOf = (node: Element): Document | ShadowRoot =>
  node.isConnected
    ? node.getRootNode() as Document | ShadowRoot
    : node.ownerDocument

// In a shadow root, focus outside it leaves its `activeElement` null.
export const focusedOf = (node: Element): Element | null =>
  rootOf(node).activeElement ?? node.ownerDocument.activeElement

// Listens in `node`'s tree and every tree above it, since outside a shadow
// root its events target the host. Each dispatch reaches `handler` once,
// with the target seen by the innermost tree.
export const listenTrees = <K extends keyof DocumentEventMap>(
  node: Element,
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
  options: AddEventListenerOptions
): void => {
  const first = rootOf(node)
  if (first.nodeType === 9) {
    first.addEventListener(type, handler as EventListener, options)
    return
  }
  const roots: Array<Document | ShadowRoot> = []
  for (let root = first;; root = rootOf((root as ShadowRoot).host)) {
    roots.push(root)
    if (root.nodeType === 9) break
  }
  const capture = options.capture === true
  // The mark prevents duplicate handling by outer trees and closed-host
  // fallbacks. Reset it at document capture so redispatch works in either
  // phase. A nested dispatch preserves the outer event's mark.
  const handled = new WeakSet<Event>()
  roots[roots.length - 1]!.addEventListener(type, (event) => {
    handled.delete(event)
  }, { ...options, capture: true })
  const handle = (event: Event) => {
    if (event.composed) handled.add(event)
    handler(event as DocumentEventMap[K])
  }
  roots.forEach((root, i) => {
    const below = roots[i - 1] as ShadowRoot | undefined
    const above = new Set<Node>(roots.slice(i + 1))
    // Outside a closed root, both host and interior targets appear as the host.
    // Let the inner tree handle interior events first; the mark makes this
    // fallback skip them. Events aimed at the host never enter the inner tree.
    if (capture && below?.mode === "closed") {
      below.host.addEventListener(type, (event) => {
        if (event.target === below.host && !handled.has(event)) handle(event)
      }, { ...options, capture: false })
    }
    root.addEventListener(type, (event) => {
      const target = event.target as Node
      const targetRoot = target.getRootNode()
      // A slotted target is handled by the outer tree it belongs to.
      if (above.has(targetRoot)) return
      if (
        capture
          // Capture runs outside in, so leave events to the tree below. A
          // closed root is missing from the path, so its host stands in.
          ? below !== undefined && (target === below.host
            ? below.mode === "closed" || event.composedPath().includes(below)
            // happy-dom doesn't retarget.
            : targetRoot !== root && event.composedPath().includes(below))
          : handled.has(event)
      ) return
      handle(event)
    }, options)
  })
}

// Slotted content belongs to another tree, so `root.contains` can miss it.
export const showsIn = (root: Element, target: Node | null): boolean =>
  target !== null && (root.contains(target) ||
    Array.from(root.querySelectorAll("slot")).some((slot) =>
      slot.assignedElements({ flatten: true }).some((element) => element.contains(target))
    ))

export const isHTMLElement = (node: unknown): node is HTMLElement => {
  const ctor = (node as Node | null)?.ownerDocument?.defaultView?.HTMLElement ??
    globalThis.HTMLElement
  return ctor !== undefined && node instanceof ctor
}

// The element an event's target is, or the element a text node is in.
export const elementOf = (target: EventTarget | null): Element | null =>
  isElement(target) ? target : (target as Node | null)?.parentElement ?? null

// Includes `node` and elements inside open shadow roots.
export const pathTo = (event: Event, node: Node): Array<Element> => {
  const path = event.composedPath()
  return path.slice(0, path.indexOf(node) + 1).filter(isElement)
}

export const onPath = (event: Event, node: Node, selector: string): boolean =>
  pathTo(event, node).some((element) => element.matches(selector))

export const perDocument = <A>(
  make: (document: Document) => A
): (document: Document) => A => {
  const made = new WeakMap<Document, A>()
  return (document) => {
    let value = made.get(document)
    if (value === undefined) made.set(document, value = make(document))
    return value
  }
}

export const focusVisible = (element: Element): boolean => {
  try {
    return element.matches(":focus-visible")
  } catch {
    return true
  }
}

// Chromium can retain keyboard focus rings after a pointer press that does not
// move focus. Use the interaction method when known; otherwise preserve the
// absence of a ring on the focused element and leave other cases to the browser.
export const ringFor = (
  method: string | null,
  from: Element | null
): boolean | undefined => {
  if (method !== null) return method === "keyboard"
  from = deepest(from)
  return from !== null && from.matches(":focus") && !focusVisible(from)
    ? false
    : undefined
}

const nonTextInput = /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/

// Let the browser show text-field focus rings even after pointer interaction.
export const safeRing = (
  element: HTMLElement,
  visible: boolean | undefined
): boolean | undefined =>
  visible === false && (
      element.localName === "textarea" || element.isContentEditable ||
      element.localName === "input" &&
        !nonTextInput.test((element as HTMLInputElement).type)
    )
    ? undefined
    : visible

export const focusWith = (
  element: HTMLElement,
  focusVisible: boolean | undefined
): void => element.focus({ preventScroll: true, focusVisible } as FocusOptions)

export const focusableSelector =
  "a[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable]:not([contenteditable=\"false\"])"

export const deepest = (active: Element | null): Element | null => {
  while (active?.shadowRoot?.activeElement != null) {
    active = active.shadowRoot.activeElement
  }
  return active
}

export const activeOf = (root: Document | ShadowRoot): Element | null => deepest(root.activeElement)

export const radioGroup = (element: HTMLElement): Array<HTMLInputElement> => {
  const radio = element as HTMLInputElement
  if (
    radio.localName !== "input" || radio.type !== "radio" || radio.name === ""
  ) return []
  // The whole tree: a form's radios can sit outside it and name it with `form`.
  return Array.from(
    (radio.getRootNode() as ParentNode).querySelectorAll<HTMLInputElement>(
      "input[type=\"radio\"]"
    )
  )
    .filter((other) => other.name === radio.name && other.form === radio.form)
}

export const onRange = (event: Event): boolean =>
  event.composedPath().some((target) =>
    isHTMLElement(target) && target.localName === "input" &&
    (target as HTMLInputElement).type === "range"
  )

const tabbableSelector = [
  "a[href]",
  "area[href]",
  "button",
  "input:not([type=\"hidden\"])",
  "select",
  "textarea",
  "iframe",
  "summary",
  "details",
  "audio[controls]",
  "video[controls]",
  "[tabindex]",
  "[contenteditable]"
].join(",")

// An unchecked radio Tab skips: one in a named group that has a checked
// radio, or that isn't the group's first.
const radioOut = (element: HTMLElement): boolean => {
  const radio = element as HTMLInputElement
  if (
    radio.localName !== "input" || radio.type !== "radio" ||
    radio.name === "" || radio.checked
  ) {
    return false
  }
  const group = radioGroup(radio)
  return group.some((other) => other.checked) || group[0] !== radio
}

// Chromium reports layout boxes for content hidden by closed `<details>`,
// even though Tab skips that content.
const collapsed = "details:not([open]) > :not(summary:first-of-type)"

export const focusable = (element: HTMLElement): boolean =>
  element.isConnected && element.getClientRects().length > 0 &&
  element.closest(collapsed) === null &&
  !element.matches(":disabled") && element.closest("[inert]") === null &&
  element.ownerDocument.defaultView?.getComputedStyle(element).visibility !==
    "hidden"

// Chromium reports `tabIndex` -1 for an editing host and for a `<details>`
// without a summary, but Tab still stops on both.
const tabOrder = (element: HTMLElement): number => {
  if (element.hasAttribute("tabindex")) return element.tabIndex
  const host = element.localName === "details"
    ? element.querySelector(":scope > summary") === null
    : element.isContentEditable &&
      !(element.parentElement?.isContentEditable ?? false)
  return host ? 0 : element.tabIndex
}

const tabbable = (element: HTMLElement): boolean => tabOrder(element) >= 0 && focusable(element) && !radioOut(element)

export const tabbablesIn = (root: Element): Array<HTMLElement> =>
  Array.from(root.querySelectorAll<HTMLElement>(tabbableSelector))
    .filter(tabbable)

// The Tab stops in `root`, in Tab order: positive `tabindex` first.
export const tabStopsIn = (root: Element): Array<HTMLElement> => {
  const found = tabbablesIn(root)
  return [
    ...found.filter((element) => tabOrder(element) > 0)
      .sort((a, b) => tabOrder(a) - tabOrder(b)),
    ...found.filter((element) => tabOrder(element) === 0)
  ]
}

// Moves focus itself, as the browser's next stop after a positive
// `tabindex` can be outside `root`.
export const trapTab = (event: KeyboardEvent, root: HTMLElement): void => {
  event.preventDefault()
  const items = tabStopsIn(root)
  if (items.length === 0) return
  const focused = activeOf(root.ownerDocument)
  const at = items.findIndex((element) => element === focused)
  const step = event.shiftKey ? -1 : 1
  let next: number
  if (at !== -1) next = at + step
  else if (focused === null || focused === root || !root.contains(focused)) {
    next = event.shiftKey ? -1 : 0
  } else {
    // Focus is on a non-stop inside `root`, such as the list.
    const after = items.findIndex((element) =>
      (focused.compareDocumentPosition(element) &
        Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    )
    next = after === -1
      ? (event.shiftKey ? -1 : 0)
      : event.shiftKey
      ? after - 1
      : after
  }
  items.at(next % items.length)?.focus({ preventScroll: true })
}

export const byAttribute = (
  root: Document | ShadowRoot,
  name: string,
  value: string
): HTMLElement | null =>
  root.querySelector<HTMLElement>(
    "[" + name + "=\"" + CSS.escape(value) + "\"]"
  )

// Opening during document capture lets this listener cancel the same press
// before its default action takes focus out of the popup. The timestamp check
// leaves later presses alone until the listener is removed.
export const keepFocus = (trigger: HTMLElement | null): void => {
  if (trigger === null) return
  const openedAt = performance.now()
  const onMouseDown = (event: Event) => {
    if (event.timeStamp <= openedAt) event.preventDefault()
  }
  trigger.addEventListener("mousedown", onMouseDown, { once: true })
  setTimeout(() => trigger.removeEventListener("mousedown", onMouseDown))
}

export const focusFinal = (
  root: Document | ShadowRoot,
  popupId: string,
  fallback: HTMLElement | null,
  lost: boolean,
  method: string | null
): void => {
  const marked = byAttribute(root, "data-final-focus", popupId)
  const back = marked ?? fallback
  if (back !== null && (marked !== null || lost)) {
    const from = activeOf(root)
    focusWith(back, safeRing(back, ringFor(method, from)))
    // A modal dialog opened in the same render already made the page inert.
    if (from !== null && from !== back && activeOf(root) === from) {
      for (const collector of collectors) {
        if (collector.from === from) collector.backs.push(back)
      }
    }
  }
}

const collectors = new Set<{
  readonly from: Element
  readonly backs: Array<HTMLElement>
}>()

export interface BlockedReturns {
  readonly backs: ReadonlyArray<HTMLElement>
  readonly stop: () => void
}

/**
 * Collects popup focus targets blocked by an opening modal dialog making the
 * page inert. The dialog uses these targets when it closes. Call `stop` to
 * stop collecting; the collected targets remain available in `backs`.
 */
export const collectBlockedReturns = (from: Element): BlockedReturns => {
  const collector = { from, backs: [] }
  collectors.add(collector)
  return { backs: collector.backs, stop: () => collectors.delete(collector) }
}

type StyleName = Exclude<
  {
    [K in keyof CSSStyleDeclaration]: CSSStyleDeclaration[K] extends string ? K
      : never
  }[keyof CSSStyleDeclaration],
  number
>

export const saved = (
  element: HTMLElement,
  names: ReadonlyArray<StyleName>
): () => void => {
  const values = names.map((name) => element.style[name])
  return () => names.forEach((name, i) => (element.style[name] = values[i]!))
}

export const override = (
  element: HTMLElement,
  styles: Readonly<Record<string, string>>,
  priority = ""
): () => void => {
  const style = element.style
  const before = Object.keys(styles).map((name) =>
    [
      name,
      style.getPropertyValue(name),
      style.getPropertyPriority(name)
    ] as const
  )
  for (const [name, value] of Object.entries(styles)) {
    style.setProperty(name, value, priority)
  }
  return () => {
    for (const [name, value, priority] of before) {
      if (value === "") style.removeProperty(name)
      else style.setProperty(name, value, priority)
    }
  }
}

export const followPointer = (
  node: HTMLElement,
  pointer: number,
  onMove: (event: PointerEvent) => void,
  onEnd: (event: Event) => void
): () => void => {
  try {
    node.setPointerCapture?.(pointer)
  } catch {
    // The pointer is already gone, as after a synthetic event.
  }
  const listening = new AbortController()
  const options = { signal: listening.signal }
  const own = (f: (event: PointerEvent) => void) => (event: PointerEvent) => {
    if (event.pointerId === pointer) f(event)
  }
  const document = node.ownerDocument
  document.addEventListener(
    "pointermove",
    own((event) => {
      onMove(event)
      if (event.buttons === 0) onEnd(event)
    }),
    options
  )
  document.addEventListener("pointerup", own(onEnd), options)
  document.addEventListener("pointercancel", own(onEnd), options)
  node.addEventListener("lostpointercapture", own(onEnd), options)
  document.defaultView?.addEventListener("blur", onEnd, options)
  return () => {
    listening.abort()
    if (node.hasPointerCapture?.(pointer) === true) {
      node.releasePointerCapture(pointer)
    }
  }
}

// An iframe keeps its WindowProxy across navigation, but not its registrations.
const registeredProperties = new WeakMap<Document, Set<string>>()

export const registerProperties = (
  view: Window | null,
  names: ReadonlyArray<string>,
  definition: Omit<PropertyDefinition, "name">
): void => {
  if (view === null) return
  const css = (view as Window & { readonly CSS?: typeof CSS }).CSS
  if (css === undefined || !("registerProperty" in css)) return
  let registered = registeredProperties.get(view.document)
  if (registered === undefined) {
    registeredProperties.set(view.document, registered = new Set())
  }
  for (const name of names) {
    if (registered.has(name)) continue
    registered.add(name)
    try {
      css.registerProperty({ name, ...definition })
    } catch {}
  }
}
