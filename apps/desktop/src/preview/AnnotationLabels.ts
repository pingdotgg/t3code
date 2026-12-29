import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

export function annotationLabels() {
  return {
    tools: {
      select: [m(msg("Select")), m(msg("Select elements (V)"))],
      marquee: [m(msg("Region")), m(msg("Draw a region or marquee-select elements (M)"))],
      draw: [m(msg({ context: "drawing tool, freehand pen" })`Draw`), m(msg("Draw freehand (D)"))],
      arrow: [m(msg("Arrow")), m(msg("Draw an arrow (A)"))],
      rectangle: [
        m(msg({ context: "drawing tool, outlined box" })`Rectangle`),
        m(msg("Draw a rectangle (R)")),
      ],
      text: [m(msg("Text")), m(msg("Add a text label (T)"))],
      erase: [
        m(msg({ context: "drawing tool, removes a stroke" })`Erase`),
        m(msg("Erase a stroke or remove an annotation target (E)")),
      ],
    },
    textLabel: m(msg("Text label")),
    undo: m(msg("Undo")),
    redo: m(msg("Redo")),
    drawingTool: m(msg("Drawing tool")),
    strokeColor: m(msg("Stroke color")),
    colors: [
      m(msg("Theme color")),
      m(msg({ context: "stroke color" })`Red`),
      m(msg({ context: "stroke color" })`Orange`),
      m(msg({ context: "stroke color" })`Green`),
      m(msg({ context: "stroke color" })`White`),
      m(msg({ context: "stroke color" })`Black`),
    ],
  } as const;
}

export type AnnotationLabels = ReturnType<typeof annotationLabels>;
