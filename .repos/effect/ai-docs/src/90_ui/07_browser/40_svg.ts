/**
 * @title Icons and charts with SVG
 *
 * SVG builders on `h` for an icon and a labelled progress ring.
 */
import { Schema } from "effect"
import { Html } from "effect/ui/html"

// A view function takes `h` first, so any component's view can call it.
// `currentColor` gives the icon the color of the text around it.
const PinIcon = <M>(h: Html.H<M>) =>
  h.svg.class("icon").attrs({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    // Decorative: the button's text already says what it does.
    "aria-hidden": "true"
  }).children(h.path.attr("d", "M12 17v5M9 3h6l-1 7 3 3H7l3-3z"))

// Attribute names are checked per tag and are case-sensitive, so `viewbox`
// doesn't compile. Values are strings. SVG's `<text>` is `h.svgText`,
// because `h.text` makes a text node.
const GoalRing = <M>(h: Html.H<M>, words: number, goal: number) => {
  const r = 16
  const length = 2 * Math.PI * r
  const shown = goal === 0 ? 0 : Math.min(words / goal, 1)
  const circle = { cx: "20", cy: "20", r: String(r), fill: "none" }
  // `role="img"` with a label reads the chart as one image.
  return h.svg.attrs({
    viewBox: "0 0 40 40",
    role: "img",
    "aria-label": `${words} of ${goal} words`
  }).children(
    h.circle.attrs({ ...circle, stroke: "lightgray", "stroke-width": "4" }),
    h.circle.attrs({
      ...circle,
      stroke: "currentColor",
      "stroke-width": "4",
      "stroke-dasharray": `${length * shown} ${length}`,
      transform: "rotate(-90 20 20)"
    }),
    h.svgText.attrs({ x: "20", y: "24", "text-anchor": "middle" })
      .children(String(words))
  )
}

export const NoteStatus = Html.component({
  name: "NoteStatus",
  props: Schema.Struct({ body: Schema.String, goal: Schema.Number }),
  model: Schema.Struct({ pinned: Schema.Boolean }),
  message: Schema.Literal("ClickedPin")
}).make({
  init: () => ({ pinned: false }),
  update: ($) => $.evolve({ pinned: (pinned) => !pinned }),
  view: (h, model) =>
    h.div(
      GoalRing(
        h,
        h.props.body.split(/\s+/).filter(Boolean).length,
        h.props.goal
      ),
      h.button.attr("aria-pressed", `${model.pinned}`)
        .on("click", "ClickedPin")
        .children(PinIcon(h), "Pin")
    )
})
