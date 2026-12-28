/**
 * The OpenTUI host for `effect/ui`: mounts a component tree onto an OpenTUI
 * `CliRenderer` (or test renderer), manages controlled input/select/focus
 * state, bridges global terminal events, and owns the renderer's lifecycle.
 *
 * @stability experimental
 * @since 4.2.0
 */
import * as OT from "@opentui/core"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as AsyncResult from "effect/reactivity/AsyncResult"
import type * as Scope from "effect/Scope"
import type * as Component from "effect/ui/Component"
import * as Renderer from "effect/ui/Renderer"
import type * as View from "effect/ui/View"
import * as OpenTui from "./OpenTui.ts"
import * as OpenTuiSubscription from "./OpenTuiSubscription.ts"

/**
 * Constructor type for custom OpenTUI renderables registered through
 * `renderables` on {@link makeHost} or {@link layer}.
 *
 * **Details**
 *
 * The constructor gets the element's props and `id`, for options it only
 * takes at construction. Each prop is then set as usual, except read-only
 * ones. Props OpenTUI resets on removal, such as `border`, are left out of
 * the constructor options, so removing one restores the renderable's default.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export type RenderableConstructor = new(
  ctx: OT.RenderContext,
  options: any
) => OT.BaseRenderable

/**
 * Options accepted by {@link makeHost}.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface MakeHostOptions {
  readonly renderables?:
    | Readonly<Record<string, RenderableConstructor>>
    | undefined
  readonly onTitle?: ((title: string) => void) | undefined
  /**
   * Creates the clipboard service on the first clipboard Command. It is
   * disposed when `renderer` is destroyed. Defaults to OpenTUI's
   * `createClipboard` over the host clipboard and OSC 52.
   */
  readonly clipboard?:
    | ((renderer: OT.CliRenderer) => OT.ClipboardService)
    | undefined
}

/**
 * Configuration accepted by {@link layer}, {@link mount}, {@link mountEffect},
 * and {@link run}.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface LayerConfig extends OT.CliRendererConfig, Pick<MakeHostOptions, "renderables" | "clipboard"> {}

/**
 * Passes when a root component renders OpenTUI elements or is host-neutral,
 * and otherwise names the host its vocabulary requires.
 *
 * @stability experimental
 * @category utility types
 * @since 4.2.0
 */
export type OpenTuiRoot<V> = [Renderer.HostOf<V>] extends [OpenTui.Host] ? unknown
  : {
    readonly "OpenTuiHost.mount shows OpenTUI elements. This root's vocabulary needs": Renderer.HostOf<V>
  }

/**
 * Options accepted by {@link mount}, {@link mountEffect}, and {@link run}.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface MountOptions<
  V extends View.Elements,
  RF = never,
  Events = unknown
> {
  /** Receives the root's events in emission order, as for `Renderer.mount`. */
  readonly onEmit?: ((event: Events) => void) | undefined
  readonly fallback?:
    | ((
      failure: AsyncResult.Failure<never, unknown>,
      h: View.WithTags<never, {}, V>
    ) => View.Content<never, RF>)
    | undefined
  readonly query?: Renderer.QueryOptions | undefined
  readonly head?: boolean | undefined
  readonly renderer?: LayerConfig | undefined
}

const builtInCatalogue: Readonly<Record<string, RenderableConstructor>> = {
  box: OT.BoxRenderable,
  scrollbox: OT.ScrollBoxRenderable,
  lineNumber: OT.LineNumberRenderable,
  text: OT.TextRenderable,
  input: OT.InputRenderable,
  textarea: OT.TextareaRenderable,
  select: OT.SelectRenderable,
  tabSelect: OT.TabSelectRenderable,
  slider: OT.SliderRenderable,
  code: OT.CodeRenderable,
  diff: OT.DiffRenderable,
  markdown: OT.MarkdownRenderable,
  asciiFont: OT.ASCIIFontRenderable
}

const textTagAttributes: Readonly<Record<string, number>> = {
  span: OT.TextAttributes.NONE,
  b: OT.TextAttributes.BOLD,
  i: OT.TextAttributes.ITALIC,
  u: OT.TextAttributes.UNDERLINE,
  a: OT.TextAttributes.NONE
}

const controlledProps: ReadonlySet<string> = new Set([
  "value",
  "selectedIndex",
  "focused"
])

const readOnly = (target: object, name: string): boolean => {
  for (
    let at: object | null = target;
    at !== null;
    at = Object.getPrototypeOf(at)
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(at, name)
    if (descriptor !== undefined) {
      return descriptor.set === undefined && descriptor.writable !== true
    }
  }
  return false
}

const resettableProps: ReadonlySet<string> = new Set([
  "border",
  "borderStyle",
  "shouldFill",
  "visible",
  "opacity",
  "wrapMode",
  "textAlign",
  "truncate",
  "showDescription",
  "showSelectionIndicator",
  "showScrollIndicator",
  "showScrollArrows",
  "showUnderline",
  "tabWidth",
  "wrapSelection",
  "orientation",
  "viewPortSize",
  "conceal",
  "concealCode",
  "drawUnstyledText",
  "streaming",
  "syncScroll",
  "view",
  "showLineNumbers",
  "lineNumberOffset",
  "content",
  "diff",
  "text",
  "font",
  "selectable",
  "stickyScroll",
  "scrollX",
  "scrollY",
  "titleAlignment",
  "bottomTitleAlignment",
  "attributes"
])

const textDecoder = new TextDecoder()

class Slot {
  readonly text: OT.TextNodeRenderable
  layout: OT.BoxRenderable | undefined = undefined
  parent: HostNode | undefined = undefined
  constructor(text: OT.TextNodeRenderable) {
    this.text = text
  }
}

type HostNode = OT.BaseRenderable | Slot

type Selectable = OT.SelectRenderable | OT.TabSelectRenderable

type Controlled = OT.TextareaRenderable | Selectable | OT.SliderRenderable

const isSelectable = (node: OT.BaseRenderable): node is Selectable =>
  node instanceof OT.SelectRenderable || node instanceof OT.TabSelectRenderable

const isControlled = (
  node: OT.BaseRenderable,
  name: string
): node is Controlled =>
  name === "value"
    ? node instanceof OT.TextareaRenderable ||
      node instanceof OT.SliderRenderable
    : name === "selectedIndex" && isSelectable(node)

const syntaxStyles = new WeakMap<OT.CliRenderer, OT.SyntaxStyle>()

const defaultSyntaxStyle = (renderer: OT.CliRenderer): OT.SyntaxStyle => {
  let style = syntaxStyles.get(renderer)
  if (style === undefined) {
    style = OT.SyntaxStyle.create(renderer.nativeScene)
    syntaxStyles.set(renderer, style)
  }
  return style
}

const destroyRenderable = (node: OT.BaseRenderable | undefined): void => {
  if (node === undefined) return
  if (node instanceof OT.Renderable && node.isDestroyed) return
  node.destroyRecursively()
}

const destroyHostNode = (node: OT.BaseRenderable | Slot): void => {
  if (node instanceof Slot) {
    destroyRenderable(node.layout)
    destroyRenderable(node.text)
    return
  }
  destroyRenderable(node)
}

const isTextParent = (node: HostNode): boolean => node instanceof OT.TextRenderable || OT.isTextNodeRenderable(node)

const realParent = (node: OT.BaseRenderable): OT.BaseRenderable | undefined => {
  const parent = node.parent ?? undefined
  if (parent instanceof OT.RootTextNodeRenderable) return parent.textParent
  return parent
}

const detach = (child: OT.BaseRenderable): void => {
  const parent = realParent(child)
  // `LineNumberRenderable.remove` throws for a live target.
  if (parent instanceof OT.LineNumberRenderable) parent.clearTarget()
  else parent?.remove(child)
}

const isWithin = (
  node: OT.BaseRenderable,
  ancestor: OT.BaseRenderable
): boolean => {
  for (
    let at: OT.BaseRenderable | undefined = node;
    at !== undefined;
    at = realParent(at)
  ) {
    if (at === ancestor) return true
  }
  return false
}

// Whether the renderer draws `node`: it's under `root`, and neither it nor
// a renderable above it is hidden.
const shown = (node: HostNode | undefined, root: OT.BaseRenderable): boolean => {
  for (
    let at = node instanceof Slot ? node.parent : node;
    at instanceof OT.BaseRenderable;
    at = realParent(at)
  ) {
    if (!at.visible) return false
    if (at === root) return true
  }
  return false
}

const childrenOf = (
  node: OT.BaseRenderable
): ReadonlyArray<OT.BaseRenderable> =>
  node instanceof OT.TextRenderable
    ? node.getTextChildren()
    : node.getChildren()

const mapOf = (
  maps: WeakMap<OT.BaseRenderable, Map<string, unknown>>,
  node: OT.BaseRenderable
): Map<string, unknown> => {
  let map = maps.get(node)
  if (map === undefined) {
    map = new Map()
    maps.set(node, map)
  }
  return map
}

const keyPayloadOf = (
  key: OT.KeyEvent,
  renderer: OT.CliRenderer
): OpenTui.KeyPayload => ({
  key: key.name,
  sequence: key.sequence,
  ctrl: key.ctrl,
  shift: key.shift,
  meta: key.meta,
  option: key.option,
  repeat: key.repeated === true || key.eventType === "repeat",
  eventType: key.eventType,
  editable: renderer.currentFocusedEditor !== null
})

const mousePayloadOf = (event: OT.MouseEvent): OpenTui.MousePayload => ({
  x: event.x,
  y: event.y,
  button: event.button,
  shift: event.modifiers.shift,
  alt: event.modifiers.alt,
  ctrl: event.modifiers.ctrl,
  ...(event.scroll !== undefined
    ? {
      scroll: {
        direction: event.scroll.direction,
        delta: event.scroll.delta
      }
    }
    : {})
})

const pastePayloadOf = (event: OT.PasteEvent): OpenTui.PastePayload => ({
  text: textDecoder.decode(event.bytes)
})

type PayloadOf = (event: any, renderer: OT.CliRenderer) => object

const cancellableEvents: Readonly<
  Record<string, readonly [property: string, payloadOf: PayloadOf]>
> = {
  mousedown: ["onMouseDown", mousePayloadOf],
  mouseup: ["onMouseUp", mousePayloadOf],
  mousemove: ["onMouseMove", mousePayloadOf],
  mouseover: ["onMouseOver", mousePayloadOf],
  mouseout: ["onMouseOut", mousePayloadOf],
  mousescroll: ["onMouseScroll", mousePayloadOf],
  keydown: ["onKeyDown", keyPayloadOf],
  paste: ["onPaste", pastePayloadOf]
}

interface EventEntry {
  handlers: Readonly<Record<string, View.Handler<unknown, any>>>
  options: Readonly<Record<string, View.EventOptions>>
  dispatch: Renderer.Dispatch
  readonly wired: Set<string>
}

const defaultClipboard = (renderer: OT.CliRenderer): OT.ClipboardService =>
  OT.createClipboard({
    host: OT.createHostClipboard(),
    terminal: OT.createRendererClipboardAdapter(renderer)
  })

const makeHostService = (
  renderer: OT.CliRenderer,
  options?: MakeHostOptions | undefined
): Context.Service.Shape<typeof OpenTui.Host> => {
  let clipboard: OT.ClipboardService | undefined
  return {
    focus: (node) => {
      // Not one that's hidden or detached.
      if (!node.isDestroyed && shown(node, renderer.root)) node.focus()
    },
    blur: (node) => {
      if (!node.isDestroyed) node.blur()
    },
    scrollTo: (node, position) => {
      if (!node.isDestroyed) node.scrollTo(position as any)
    },
    scrollBy: (node, delta) => {
      if (!node.isDestroyed) node.scrollBy(delta as any)
    },
    measure: (node) => ({
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height
    }),
    quit: () => {
      if (!renderer.isDestroyed) renderer.destroy()
    },
    clipboardService: () => {
      if (renderer.isDestroyed) throw new Error("Renderer is destroyed")
      if (clipboard === undefined) {
        const created = (options?.clipboard ?? defaultClipboard)(renderer)
        clipboard = created
        renderer.once(OT.CliRenderEvents.DESTROY, () => {
          created.dispose().catch(() => {})
        })
      }
      return clipboard
    }
  }
}

const makeGlobalEvents = (
  renderer: OT.CliRenderer
): OpenTuiSubscription.GlobalEvents => ({
  listen: (event, listener) => {
    if (event === "resize") {
      const handler = (width: number, height: number) => {
        listener(
          { width, height, defaultPrevented: false } as any,
          () => {}
        )
      }
      renderer.on(OT.CliRenderEvents.RESIZE, handler)
      return () => {
        renderer.off(OT.CliRenderEvents.RESIZE, handler)
      }
    }
    const keyEvent: "keypress" | "keyrelease" | "paste" = event
    const payloadOf: PayloadOf = keyEvent === "paste"
      ? pastePayloadOf
      : keyPayloadOf
    const handler = (input: OT.KeyEvent | OT.PasteEvent) => {
      const payload = {
        ...payloadOf(input, renderer),
        defaultPrevented: input.defaultPrevented
      }
      listener(payload as any, () => input.preventDefault())
    }
    renderer.keyInput.on(keyEvent, handler)
    return () => {
      renderer.keyInput.off(keyEvent, handler)
    }
  }
})

/**
 * Builds a `Renderer.Host` over an OpenTUI `CliRenderer`.
 *
 * @stability experimental
 * @category constructors
 * @since 4.2.0
 */
export const makeHost = (
  renderer: OT.CliRenderer,
  options?: MakeHostOptions | undefined
): Renderer.Host<HostNode> => {
  const renderables = options?.renderables
  // OpenTUI's RenderContext omits `| undefined` under exactOptionalPropertyTypes.
  const renderCtx = renderer as unknown as OT.RenderContext
  let nextId = 0
  let lastTitle: string | undefined

  const slots = new WeakMap<OT.BaseRenderable, Slot>()
  const events = new WeakMap<OT.BaseRenderable, EventEntry>()
  const wanted = new WeakMap<Controlled, string | number>()
  const initialProps = new WeakMap<OT.BaseRenderable, Map<string, unknown>>()
  const lastProps = new WeakMap<OT.BaseRenderable, Map<string, unknown>>()
  const lineNumberVisibility = new WeakMap<OT.LineNumberRenderable, boolean>()
  const controlledWired = new WeakSet<OT.BaseRenderable>()
  let suppressing = false

  const detached = new Set<HostNode>()
  const pendingFocus = new Map<OT.Renderable, boolean>()
  // OpenTUI leaves focus, and its key and paste handlers, on a hidden
  // renderable's descendant. Hiding one (`visible: false`) parks its focused
  // descendant: blurs it, and showing it again refocuses it, unless a commit
  // while hidden set its `.focused` since.
  const parkedFocus = new WeakMap<OT.BaseRenderable, OT.Renderable>()
  const park = (node: OT.BaseRenderable): void => {
    const focused = renderer.currentFocusedRenderable
    if (focused !== null && isWithin(focused, node)) {
      parkedFocus.set(node, focused)
      focused.blur()
    }
  }
  const unpark = (node: OT.BaseRenderable): void => {
    const refocus = parkedFocus.get(node)
    if (refocus !== undefined) {
      parkedFocus.delete(node)
      pendingFocus.set(refocus, true)
    }
  }
  const pendingRevert = new Set<Controlled>()
  let revertScheduled = false

  const real = (node: HostNode, parent?: HostNode): OT.BaseRenderable => {
    if (!(node instanceof Slot)) return node as OT.BaseRenderable
    if (parent === undefined) return node.layout ?? node.text
    if (isTextParent(parent)) return node.text
    if (node.layout === undefined) {
      node.layout = new OT.BoxRenderable(renderCtx, {
        id: `slot-${nextId++}`,
        visible: false,
        width: 0,
        height: 0
      })
      slots.set(node.layout, node)
    }
    return node.layout
  }

  const wrap = (renderable: OT.BaseRenderable): HostNode => slots.get(renderable) ?? renderable

  const write = (node: Controlled, value: string | number): boolean => {
    const current = node instanceof OT.TextareaRenderable
      ? node.plainText
      : node instanceof OT.SliderRenderable
      ? node.value
      : node.getSelectedIndex()
    if (current === value) return false
    suppressing = true
    try {
      if (node instanceof OT.TextareaRenderable) {
        const text = value as string
        const cursor = node.cursorOffset
        if (node instanceof OT.InputRenderable) node.value = text
        else node.setText(text)
        node.cursorOffset = cursor >= (current as string).length
          ? text.length
          : Math.min(cursor, text.length)
      } else if (node instanceof OT.SliderRenderable) {
        node.value = value as number
      } else {
        node.setSelectedIndex(value as number)
      }
    } finally {
      suppressing = false
    }
    return true
  }

  const revertNode = (node: Controlled): boolean => {
    const value = wanted.get(node)
    return value !== undefined && !node.isDestroyed && write(node, value)
  }

  const flushReverts = (): void => {
    revertScheduled = false
    let changed = false
    for (const node of pendingRevert) {
      if (revertNode(node)) changed = true
    }
    pendingRevert.clear()
    if (changed && !renderer.isDestroyed) renderer.requestRender()
  }

  const scheduleRevert = (node: Controlled): void => {
    pendingRevert.add(node)
    if (!revertScheduled) {
      revertScheduled = true
      queueMicrotask(flushReverts)
    }
  }

  const fire = (
    node: OT.BaseRenderable,
    name: string,
    payload: unknown,
    onMessage?: ((options: View.EventOptions) => void) | undefined
  ): boolean => {
    const entry = events.get(node)
    if (entry === undefined) return false
    const handler = entry.handlers[name]
    if (handler === undefined) return false
    return entry.dispatch(name, handler, payload, onMessage)
  }

  const afterEdit = (node: Controlled, handled: boolean): void => {
    if (!wanted.has(node)) return
    if (handled) scheduleRevert(node)
    else if (revertNode(node) && !renderer.isDestroyed) renderer.requestRender()
  }

  const ensureControlledListener = (node: OT.BaseRenderable): void => {
    if (controlledWired.has(node)) return
    controlledWired.add(node)
    if (node instanceof OT.InputRenderable) {
      node.on(OT.InputRenderableEvents.INPUT, (value: string) => {
        if (suppressing) return
        afterEdit(node, fire(node, "input", { value: value ?? node.value }))
      })
    } else if (node instanceof OT.TextareaRenderable) {
      node.onContentChange = () => {
        if (suppressing) return
        afterEdit(node, fire(node, "input", { value: node.plainText }))
      }
    } else if (isSelectable(node)) {
      node.on(
        OT.SelectRenderableEvents.SELECTION_CHANGED,
        (index: number, option: OT.SelectOption | null) => {
          if (suppressing) return
          afterEdit(
            node,
            fire(node, "selectionChanged", { index, option: option ?? null })
          )
        }
      )
    } else if (node instanceof OT.SliderRenderable) {
      node.on("change", () => {
        if (suppressing) return
        afterEdit(node, fire(node, "change", { value: node.value }))
      })
    }
  }

  const cancellableListener = (
    entry: EventEntry,
    name: string,
    payloadOf: PayloadOf
  ) =>
  (event: OT.MouseEvent | OT.KeyEvent | OT.PasteEvent): void => {
    const handler = entry.handlers[name]
    if (handler === undefined) return
    // Renderer.Host contract: only the innermost element with a handler receives an event.
    event.stopPropagation()
    if (entry.options[name]?.preventDefault === "always") {
      event.preventDefault()
    }
    entry.dispatch(
      name,
      handler,
      payloadOf(event, renderer),
      (options) => options.preventDefault === true && event.preventDefault()
    )
  }

  return {
    createElement(tag, props) {
      if (tag === "br") {
        return OT.TextNodeRenderable.fromString("\n", { id: `br-${nextId++}` })
      }
      if (tag in textTagAttributes) {
        return new OT.TextNodeRenderable({
          id: `${tag}-${nextId++}`,
          attributes: textTagAttributes[tag]!
        })
      }
      const Custom = renderables?.[tag]
      const Ctor = Custom ?? builtInCatalogue[tag]
      if (Ctor === undefined) {
        throw new Error(`Unknown OpenTUI tag: <${tag}>`)
      }
      const options: Record<string, unknown> = {}
      if (Ctor === OT.SliderRenderable) {
        options.orientation = "horizontal"
      } else if (Ctor === OT.CodeRenderable || Ctor === OT.MarkdownRenderable) {
        options.syntaxStyle = defaultSyntaxStyle(renderer)
      }
      if (Custom !== undefined) {
        // Left to `setProp`, so removing one restores the default.
        for (const name in props) {
          if (!resettableProps.has(name)) options[name] = props[name]
        }
      }
      options.id = `${tag}-${nextId++}`
      return new Ctor(renderCtx, options)
    },

    createText(text) {
      const node = OT.TextNodeRenderable.fromString(text, {
        id: `t-${nextId++}`
      })
      const slot = new Slot(node)
      slots.set(node, slot)
      return slot
    },

    setText(node, text) {
      if (node instanceof Slot) {
        node.text.children = [text]
      }
    },

    setAttr(node, name, value) {
      if (node instanceof Slot) return
      ;(node as unknown as Record<string, unknown>)[name] = value
    },

    setProp(node, name, value) {
      if (node instanceof Slot) return
      if (name === "focused") {
        if (node instanceof OT.Renderable) {
          pendingFocus.set(node, Boolean(value))
        }
        return
      }
      if (name === "visible") {
        if (value === false) park(node)
        else unpark(node)
      }
      if (
        name === "showLineNumbers" && node instanceof OT.LineNumberRenderable
      ) {
        // The gutter is rebuilt for each child, so `insertBefore` reapplies this.
        const show = value === undefined ? true : Boolean(value)
        lineNumberVisibility.set(node, show)
        node.showLineNumbers = show
        return
      }
      if (isControlled(node, name)) {
        ensureControlledListener(node)
        if (value === undefined) {
          wanted.delete(node)
        } else {
          const coerced = node instanceof OT.TextareaRenderable
            ? String(value)
            : Number(value)
          wanted.set(node, coerced)
          write(node, coerced)
        }
        return
      }
      if (typeof value === "object" && value !== null) {
        const last = mapOf(lastProps, node)
        if (Equal.equals(last.get(name), value)) return
        last.set(name, value)
      } else {
        lastProps.get(node)?.delete(name)
      }
      const target = node as unknown as Record<string, unknown>
      let next = value
      if (resettableProps.has(name)) {
        const initial = mapOf(initialProps, node)
        if (!initial.has(name)) initial.set(name, target[name])
        if (value === undefined) {
          next = initial.get(name)
        } else if (name === "attributes" && OT.isTextNodeRenderable(node)) {
          next = (initial.get(name) as number) |
            (typeof value === "number" ? value : 0)
        }
      }
      if (
        (name === "options" && isSelectable(node)) ||
        ((name === "min" || name === "max") &&
          node instanceof OT.SliderRenderable)
      ) {
        // These setters clamp the current value, so reassert the controlled one.
        suppressing = true
        try {
          target[name] = next
        } finally {
          suppressing = false
        }
        revertNode(node)
      } else {
        try {
          target[name] = next
        } catch (error) {
          // Such as an option taken only at construction.
          if (!readOnly(target, name)) throw error
        }
      }
    },

    insertBefore(parent, node, ref) {
      detached.delete(node)
      const child = real(node, parent)
      // A move to another parent. OpenTUI moves a renderable still attached
      // elsewhere, keeping its focus, but a slot moving between a text and a
      // layout parent changes renderable, and a line-number gutter's target
      // has to be cleared.
      const from = node instanceof Slot && node.parent !== undefined
        ? real(node, node.parent)
        : child
      const previous = realParent(from)
      if (
        previous !== undefined &&
        (from !== child || previous instanceof OT.LineNumberRenderable)
      ) {
        detach(from)
      }
      if (node instanceof Slot) node.parent = parent
      const target = parent as OT.BaseRenderable
      if (target instanceof OT.LineNumberRenderable) {
        if (child instanceof OT.Renderable) {
          target.add(child)
          const show = lineNumberVisibility.get(target)
          if (show !== undefined) target.showLineNumbers = show
        }
      } else if (ref === undefined) {
        target.add(child)
      } else {
        target.insertBefore(child, real(ref, parent))
      }
    },

    remove(node) {
      detach(real(node))
      if (node instanceof Slot) node.parent = undefined
      detached.add(node)
    },

    parentOf(node) {
      if (node instanceof Slot) return node.parent
      return realParent(node)
    },

    nextOf(node) {
      const child = real(node)
      const parent = realParent(child)
      if (parent === undefined) return undefined
      const siblings = childrenOf(parent)
      const index = siblings.indexOf(child)
      if (index < 0) return undefined
      const next = siblings[index + 1]
      return next === undefined ? undefined : wrap(next)
    },

    setEvents(node, handlers, dispatch, eventOptions) {
      if (node instanceof Slot) return
      let entry = events.get(node)
      if (entry === undefined) {
        entry = {
          handlers,
          options: eventOptions,
          dispatch,
          wired: new Set()
        }
        events.set(node, entry)
      } else {
        entry.handlers = handlers
        entry.options = eventOptions
        entry.dispatch = dispatch
      }
      for (const name in handlers) {
        if (entry.wired.has(name)) continue
        entry.wired.add(name)
        const cancellable = cancellableEvents[name]
        if (cancellable !== undefined) {
          ;(node as unknown as Record<string, unknown>)[cancellable[0]] = cancellableListener(
            entry,
            name,
            cancellable[1]
          )
        } else if (name === "focus") {
          node.on(OT.RenderableEvents.FOCUSED, () => {
            fire(node, "focus", {})
          })
        } else if (name === "blur") {
          node.on(OT.RenderableEvents.BLURRED, () => {
            fire(node, "blur", {})
          })
        } else if (
          name === "input" ||
          name === "selectionChanged" ||
          (name === "change" && node instanceof OT.SliderRenderable)
        ) {
          ensureControlledListener(node)
        } else if (name === "change" || name === "enter") {
          node.on(name, (value?: string) => {
            if (suppressing) return
            fire(node, name, {
              value: value ??
                (node instanceof OT.InputRenderable ? node.value : "")
            })
          })
        } else if (name === "submit" && node instanceof OT.TextareaRenderable) {
          node.onSubmit = () => {
            fire(node, "submit", { value: node.plainText })
          }
        } else if (name === "itemSelected") {
          node.on(
            OT.SelectRenderableEvents.ITEM_SELECTED,
            (index: number, option: OT.SelectOption | null) => {
              fire(node, "itemSelected", { index, option: option ?? null })
            }
          )
        }
      }
    },

    elements: [OpenTui.name],
    controlled: controlledProps,
    runsMounts: true,

    visible: (node) => shown(node, renderer.root),

    commit() {
      for (const node of detached) {
        const child = real(node)
        if (realParent(child) === undefined) destroyHostNode(node)
      }
      detached.clear()
      const live: Array<OT.Renderable> = []
      for (const [node, focused] of pendingFocus) {
        if (node.isDestroyed) continue
        // Parked on the nearest hidden renderable.
        let hidden: OT.BaseRenderable | undefined = node.visible ? undefined : node
        let top: OT.BaseRenderable = node
        for (let up = realParent(top); up !== undefined; up = realParent(top)) {
          top = up
          if (hidden === undefined && !up.visible) hidden = up
        }
        if (hidden !== undefined) {
          if (focused) parkedFocus.set(hidden, node)
          else if (parkedFocus.get(hidden) === node) parkedFocus.delete(hidden)
        } else if (top === renderer.root) {
          if (!focused && node.focused) node.blur()
          else if (focused) live.push(node)
        }
      }
      for (const node of live) if (!node.focused) node.focus()
      pendingFocus.clear()
      if (!renderer.isDestroyed) renderer.requestRender()
    },

    head(head) {
      const title = (head as { readonly title?: string | undefined } | undefined)
        ?.title
      if (title !== undefined && title !== lastTitle) {
        lastTitle = title
        if (options?.onTitle !== undefined) options.onTitle(title)
        else if (!renderer.isDestroyed) renderer.setTerminalTitle(title)
      }
    }
  }
}

const makeContext = (
  renderer: OT.CliRenderer,
  options?: MakeHostOptions | undefined
): Context.Context<Renderer.Renderer | OpenTui.Host> =>
  Context.make(Renderer.Renderer, { host: makeHost(renderer, options) }).pipe(
    Context.add(OpenTui.Host, makeHostService(renderer, options)),
    Context.add(OpenTuiSubscription.GlobalEvents, makeGlobalEvents(renderer))
  )

const acquireRenderer = (
  config: OT.CliRendererConfig
): Effect.Effect<OT.CliRenderer, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(() => OT.createCliRenderer(config)),
    (renderer) =>
      Effect.promise(async () => {
        if (!renderer.isDestroyed) renderer.destroy()
        await renderer.closed
      })
  )

/**
 * Provides `Renderer.Renderer`, `OpenTui.Host`, and
 * `OpenTuiSubscription.GlobalEvents` for an existing `CliRenderer`.
 *
 * @stability experimental
 * @category layers
 * @since 4.2.0
 */
export const layerFromRenderer = (
  renderer: OT.CliRenderer,
  options?: MakeHostOptions | undefined
): Layer.Layer<Renderer.Renderer | OpenTui.Host> => Layer.succeedContext(makeContext(renderer, options))

/**
 * Creates and owns a `CliRenderer` for the life of the Layer, providing
 * `Renderer.Renderer`, `OpenTui.Host`, and `OpenTuiSubscription.GlobalEvents`.
 *
 * @stability experimental
 * @category layers
 * @since 4.2.0
 */
export const layer = (
  config?: LayerConfig | undefined
): Layer.Layer<Renderer.Renderer | OpenTui.Host> => {
  const { renderables, clipboard, ...rendererConfig } = config ?? {}
  return Layer.effectContext(
    Effect.map(
      acquireRenderer(rendererConfig),
      (renderer) => makeContext(renderer, { renderables, clipboard })
    )
  )
}

/**
 * Mounts an OpenTUI component tree onto a `CliRenderer` owned for the life of
 * the current Scope, returning its `Renderer.Root`.
 *
 * @stability experimental
 * @category constructors
 * @since 4.2.0
 */
export const mountEffect = <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  R,
  V extends View.Elements,
  RF = never,
  RP = never
>(
  component:
    & Component.Members<Name, Props, Model, Msg, Events, R, V, any>
    & OpenTuiRoot<V>,
  props: Component.PropsInput<Props, never, RP>,
  options?: MountOptions<V, RF, Events> | undefined
): Effect.Effect<
  Renderer.Root<Model, Msg, Props>,
  never,
  Exclude<R | RF | RP, OpenTui.Host> | Scope.Scope
> =>
  Effect.gen(function*() {
    const { renderables, clipboard, ...rendererConfig } = options?.renderer ??
      {}
    const renderer = yield* acquireRenderer(rendererConfig)
    return yield* Effect.provideContext(
      Renderer.mount(component as any, props as any, renderer.root, options),
      makeContext(renderer, { renderables, clipboard })
    )
  }) as any

/**
 * A Layer that creates a `CliRenderer` and mounts `component` for as long as
 * the Layer is alive.
 *
 * @stability experimental
 * @category layers
 * @since 4.2.0
 */
export const mount = <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  R,
  V extends View.Elements,
  RF = never,
  RP = never
>(
  component:
    & Component.Members<Name, Props, Model, Msg, Events, R, V, any>
    & OpenTuiRoot<V>,
  props: Component.PropsInput<Props, never, RP>,
  options?: MountOptions<V, RF, Events> | undefined
): Layer.Layer<never, never, Exclude<R | RF | RP, OpenTui.Host>> =>
  Layer.effectDiscard(mountEffect(component, props, options)) as any

/**
 * Runs an OpenTUI application until the terminal renderer is destroyed (via
 * Ctrl+C, an exit signal, or `OpenTuiCommand.quit()`), then closes its Scope.
 *
 * @stability experimental
 * @category constructors
 * @since 4.2.0
 */
export const run = <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  R,
  V extends View.Elements,
  RF = never,
  RP = never
>(
  component:
    & Component.Members<Name, Props, Model, Msg, Events, R, V, any>
    & OpenTuiRoot<V>,
  props: Component.PropsInput<Props, never, RP>,
  options?: MountOptions<V, RF, Events> | undefined
): Effect.Effect<void, never, Exclude<R | RF | RP, OpenTui.Host>> =>
  Effect.scoped(
    Effect.gen(function*() {
      const done = yield* Deferred.make<void>()
      yield* mountEffect(component, props, {
        ...options,
        renderer: {
          ...options?.renderer,
          onDestroy: () => {
            options?.renderer?.onDestroy?.()
            Deferred.doneUnsafe(done, Exit.void)
          }
        }
      })
      yield* Deferred.await(done)
    })
  ) as any
