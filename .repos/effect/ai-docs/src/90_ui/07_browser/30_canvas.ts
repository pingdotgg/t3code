/**
 * @title Drawing on a canvas
 *
 * Draw the Model with `Canvas.view`, handle pointer drags and animate with
 * `onAnimationFrame`.
 */
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Canvas, Html, HtmlSubscription } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"

const WIDTH = 320
const HEIGHT = 200
// The replay draws one stroke per this many ms.
const MS_PER_STROKE = 50

// Shapes and points are Schemas, so the Model can hold them.
const Stroke = Schema.Array(Canvas.Point)
type Stroke = typeof Stroke.Type

const SketchMessage = UiSchema.TaggedEnum({
  PressedPad: { point: Canvas.Point },
  MovedPointer: { point: Canvas.Point },
  ReleasedPointer: {},
  ClickedReplay: {},
  TickedFrame: { delta: Schema.Number }
})

// The scene is plain data built from the Model on every render. The shape
// constructors skip validation, so this is cheap, and the canvas repaints
// only when the scene differs from the last one.
export const sceneOf = (strokes: ReadonlyArray<Stroke>): ReadonlyArray<Canvas.Shape> => [
  Canvas.Rect({ x: 0, y: 0, width: WIDTH, height: HEIGHT, fill: "#fffdf5" }),
  ...strokes.map((stroke) =>
    Canvas.Path({
      commands: stroke.map((point, i) => i === 0 ? Canvas.PathCommand.MoveTo(point) : Canvas.PathCommand.LineTo(point)),
      stroke: "#1f2937",
      lineWidth: 2,
      lineCap: "round"
    })
  )
]

export const Sketch = Html.component({
  name: "Sketch",
  model: Schema.Struct({
    strokes: Schema.Array(Stroke),
    drawing: Schema.Boolean,
    // ms into the replay, or null when not replaying.
    replay: Schema.NullOr(Schema.Number)
  }),
  message: SketchMessage
}).make({
  init: () => ({ strokes: [], drawing: false, replay: null }),
  update: {
    PressedPad: ($, { point }) => $.evolve({ strokes: [...$.model.strokes, [point]], drawing: true }),
    MovedPointer: ($, { point }) =>
      $.evolve({
        strokes: (strokes) => strokes.map((s, i) => i === strokes.length - 1 ? [...s, point] : s)
      }),
    ReleasedPointer: ($) => $.evolve({ drawing: false }),
    ClickedReplay: ($) => $.evolve({ replay: 0 }),
    // A hidden tab gets no frames, and the first one after it comes back
    // covers the whole time away, so cap the delta that drives motion.
    TickedFrame: ($, { delta }) => {
      const replay = ($.model.replay ?? 0) + Math.min(delta, 50)
      return $.evolve({ replay: replay >= $.model.strokes.length * MS_PER_STROKE ? null : replay })
    }
  },
  // Frames come only while a replay runs.
  subscriptions: ({ model }) => [
    model.replay !== null &&
    HtmlSubscription.onAnimationFrame((delta) => SketchMessage.TickedFrame({ delta }))
  ],
  // `Canvas.view` returns the `h.canvas` builder with the element's one
  // mount on it, so attributes and fallback children chain on. Pointer `x`
  // and `y` are in scene units however large the canvas shows. A handler
  // that returns `undefined` sends nothing, so hovering without a press
  // stays out of the message log.
  view: (h, model) =>
    h.div(
      Canvas.view(h, {
        width: WIDTH,
        height: HEIGHT,
        pixelRatio: "auto",
        shapes: sceneOf(
          model.replay === null ? model.strokes : model.strokes.slice(0, Math.floor(model.replay / MS_PER_STROKE))
        ),
        onPointerDown: ({ x, y }) => SketchMessage.PressedPad({ point: { x, y } }),
        onPointerMove: ({ x, y }) =>
          model.drawing
            ? SketchMessage.MovedPointer({ point: { x, y } })
            : undefined,
        onPointerUp: SketchMessage.ReleasedPointer()
      }).style({ width: "100%" }).attr("aria-label", "Sketch")
        .children("Your browser can't show the sketch."),
      h.button.on("click", SketchMessage.ClickedReplay())
        .disabled(model.strokes.length === 0 || model.replay !== null)
        .children("Replay")
    )
})

// The painted scene is the `Canvas.Paint` mount's args, so `expectMount`
// asserts on what is drawn. `mounted` sends a pointer event as the canvas
// would, and `frame(delta)` fires an animation frame. A `Play` provides
// `TestAnimationFrames.layer` and calls `TestAnimationFrames.fire(delta)`.
const paint = (shapes: ReadonlyArray<Canvas.Shape>) =>
  Canvas.Paint({
    width: WIDTH,
    height: HEIGHT,
    pixelRatio: "auto",
    listen: ["pointerdown", "pointermove", "pointerup"],
    shapes
  })

const pointer = {
  button: 0,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  pointerId: 1,
  pointerType: "mouse" as const
}

const start = { x: 10, y: 10 }
const end = { x: 50, y: 40 }
const line: Stroke = [start, end]

export const sketchedAndReplayed = Effect.gen(function*() {
  const s = yield* HtmlScene.make(Sketch, {})
  s.expectMount(paint(sceneOf([])))
    .mounted(Canvas.Paint, { ...pointer, event: "pointerdown", ...start })
    .mounted(Canvas.Paint, { ...pointer, event: "pointermove", ...end })
    .mounted(Canvas.Paint, { ...pointer, event: "pointerup", ...end })
    .expectMount(paint(sceneOf([line])))
    .click("Replay")
    .frame(20)
    .expectMount(paint(sceneOf([])))
    .frame(5000)
    .expectMount(paint(sceneOf([line])))
})
