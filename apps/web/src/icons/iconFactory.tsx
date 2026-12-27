// Builds Lucide-compatible components from 16px drawings. Both kinds accept Lucide's props and
// classes in Lucide's units, so a component written against "lucide-react" keeps its look.
import type { LucideProps } from "lucide-react";
import { createElement, forwardRef, type ReactNode } from "react";

export type IconNodes = ReadonlyArray<
  readonly [tag: string, attributes: Readonly<Record<string, string>>, children?: IconNodes]
>;

const renderNodes = (nodes: IconNodes): ReactNode =>
  nodes.map(([tag, attributes, children], index) =>
    createElement(
      tag,
      // The nodes never change, so their position identifies them.
      { ...attributes, key: index },
      children ? renderNodes(children) : undefined,
    ),
  );

// Lucide's grid and default stroke, and the line this 16px grid draws for that stroke. index.css
// draws real Lucide icons at the same weight.
const LUCIDE_GRID = 24;
const LUCIDE_STROKE = 2;
const GRID = 16;
const LINE_WIDTH = 1.25;

// Solid drawings take their color from the text color, so a stroke color class becomes the text
// class of the same name. Tailwind only generates classes it finds in source, so every tint a
// solid icon can take is spelled out here.
const SOLID_ICON_TINTS: ReadonlySet<string> = new Set([
  "text-border",
  "text-border/60",
  "text-destructive",
  "text-destructive-foreground",
  "text-foreground",
  "text-icon-muted",
  "text-info",
  "text-info-foreground",
  "text-muted-foreground",
  "text-muted-foreground/45",
  "text-muted-foreground/60",
  "text-primary",
  "text-primary-foreground",
  "text-success",
  "text-success-foreground",
  "text-tertiary-foreground",
  "text-warning",
  "text-warning-foreground",
]);

const STROKE_CLASS = /(?<=^|\s)stroke-(\S+)/g;
const STROKE_WIDTH_VALUE = /^(?:\d+(?:\.\d+)?|\[\d*\.?\d+(?:px)?\])$/;
const warnedTints = new Set<string>();

/**
 * Takes Tailwind `stroke-*` classes out of an icon's class list. A width (`stroke-2`,
 * `stroke-[1.5]`) is in Lucide's units and becomes the stroke width; a color stays for line
 * icons and becomes a text color for solid ones; `stroke-current` and `stroke-none` add nothing.
 */
function readStrokeClasses(className: string, kind: "line" | "solid") {
  let strokeWidth: number | undefined;
  const rest = className.replace(STROKE_CLASS, (whole, value: string) => {
    if (STROKE_WIDTH_VALUE.test(value)) {
      strokeWidth = Number.parseFloat(value.replace(/^\[/, ""));
      return "";
    }
    if (value === "current" || value === "none") return kind === "line" ? whole : "";
    if (kind === "line") return whole;
    const tint = `text-${value}`;
    if (!SOLID_ICON_TINTS.has(tint)) {
      if (import.meta.env.DEV && !warnedTints.has(tint)) {
        warnedTints.add(tint);
        console.warn(
          `Add "${tint}" to SOLID_ICON_TINTS in icons/iconFactory.tsx so "${whole}" colors solid icons.`,
        );
      }
      return "";
    }
    return tint;
  });
  return { className: rest.replace(/\s+/g, " ").trim(), strokeWidth };
}

/** The stroke width in Lucide's units, scaled like Lucide's `absoluteStrokeWidth` when asked. */
const lucideStrokeWidth = (
  strokeWidth: LucideProps["strokeWidth"],
  absolute: boolean | undefined,
  size: LucideProps["size"],
) => {
  const width = Number(strokeWidth);
  const pixels = Number(size);
  // A CSS size such as "1em" has no pixel count to scale by.
  return absolute && pixels > 0 ? (width * LUCIDE_GRID) / pixels : width;
};

const hiddenUnlessNamed = (props: Omit<LucideProps, "ref">) =>
  props["aria-label"] || props["aria-labelledby"] || props.role ? undefined : true;

export function solidIcon(
  name: string,
  nodes: IconNodes,
  options: { readonly rotate?: number; readonly filled?: IconNodes } = {},
) {
  const outlined = renderNodes(nodes);
  const filled = options.filled ? renderNodes(options.filled) : outlined;
  return forwardRef<SVGSVGElement, LucideProps>(function SolidIcon(
    {
      size = LUCIDE_GRID,
      color = "currentColor",
      strokeWidth = LUCIDE_STROKE,
      absoluteStrokeWidth,
      className = "",
      fill,
      children,
      ...props
    },
    ref,
  ) {
    const stroke = readStrokeClasses(className, "solid");
    const width = lucideStrokeWidth(stroke.strokeWidth ?? strokeWidth, absoluteStrokeWidth, size);
    const extraWidth = (width / LUCIDE_STROKE - 1) * LINE_WIDTH;
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox={`0 0 ${GRID} ${GRID}`}
        fill="none"
        overflow="visible"
        color={color}
        className={`lucide ${name} ${stroke.className}`}
        aria-hidden={hiddenUnlessNamed(props)}
        {...props}
      >
        <g
          // A bolder line than Lucide's default thickens the drawing; otherwise it has no stroke,
          // whatever the svg inherits.
          stroke={extraWidth > 0 ? "currentColor" : "none"}
          strokeWidth={extraWidth > 0 ? extraWidth : undefined}
          transform={
            options.rotate ? `rotate(${options.rotate} ${GRID / 2} ${GRID / 2})` : undefined
          }
        >
          {fill === "currentColor" || /(?:^|\s)fill-current(?:\s|$)/.test(className)
            ? filled
            : outlined}
        </g>
        {children}
      </svg>
    );
  });
}

export function lineIcon(name: string, nodes: IconNodes) {
  const drawing = renderNodes(nodes);
  return forwardRef<SVGSVGElement, LucideProps>(function LineIcon(
    {
      size = LUCIDE_GRID,
      color = "currentColor",
      strokeWidth = LUCIDE_STROKE,
      absoluteStrokeWidth,
      className = "",
      style,
      children,
      ...props
    },
    ref,
  ) {
    const stroke = readStrokeClasses(className, "line");
    const width = lucideStrokeWidth(stroke.strokeWidth ?? strokeWidth, absoluteStrokeWidth, size);
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox={`0 0 ${GRID} ${GRID}`}
        fill="none"
        stroke={color}
        // Inline, because the app and themes set Lucide's stroke width for its 24px grid in CSS.
        style={{ strokeWidth: (width / LUCIDE_STROKE) * LINE_WIDTH, ...style }}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`lucide ${name} ${stroke.className}`}
        aria-hidden={hiddenUnlessNamed(props)}
        {...props}
      >
        {drawing}
        {children}
      </svg>
    );
  });
}
