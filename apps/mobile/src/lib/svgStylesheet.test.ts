import type { XmlAST } from "react-native-svg";
import { expect, it } from "vite-plus/test";

import { withSvgStylesheet } from "./svgStylesheet";

type Styles = Record<string, string>;

function element(
  tag: string,
  style: Styles | undefined,
  children: ReadonlyArray<XmlAST | string> = [],
): XmlAST {
  return {
    tag,
    parent: null,
    children: [...children],
    props: style ? { style } : {},
    Tag: () => null,
  };
}

/** Stands in for react-native-svg's `inlineStyles`: copies `inlined` onto the element as written. */
function settle(input: {
  readonly css?: string;
  readonly rootAuthored?: Styles;
  readonly rootInlined?: Styles;
  readonly authored?: Styles;
  readonly inlined?: Styles;
}) {
  const shape = element("rect", input.authored);
  const root = element("svg", input.rootAuthored, [element("style", undefined, [input.css ?? ""])]);
  root.children.push(shape);
  const isColor = (value: string) => /^(?:#[\da-f]{3,8}|red|black)$/i.test(value);
  withSvgStylesheet((document) => {
    document.props.style = { ...input.rootAuthored, ...input.rootInlined };
    shape.props.style = { ...input.authored, ...input.inlined };
    return document;
  }, isColor)(root);
  return { root: root.props.style, shape: shape.props.style };
}

it("resolves custom properties in inlined declarations", () => {
  expect(
    settle({
      css: ":root{--fg:#111} :root{--fg:#eee} :root{--line: var(--fg)} .s{fill:var(--fg)}",
      inlined: { fill: "var(--fg)", stroke: "var( --line )", strokeWidth: "var(--w, 2)" },
    }).shape,
  ).toEqual({ fill: "#eee", stroke: "#eee", strokeWidth: "2" });
});

it("uses a nested fallback when the property is not declared", () => {
  expect(settle({ inlined: { fill: "var(--a, var(--b, red))" } }).shape).toEqual({ fill: "red" });
});

it("drops a declaration whose value cannot be resolved, so the default is drawn", () => {
  expect(
    settle({
      css: ":root{--loop: var(--loop); --a: var(--b); --b: var(--a)}",
      inlined: {
        fill: "var(--missing)",
        stroke: "var(--loop)",
        opacity: "var(--a)",
        strokeWidth: `var(--missing, ${"1".repeat(2000)})`,
      },
    }).shape,
  ).toEqual({});
});

it("drops a paint React Native cannot read and keeps the ones the renderer knows", () => {
  expect(
    settle({
      inlined: { fill: "oklch(0.6 0.2 30)", stroke: "inherit", stopColor: "var(--x, nonsense)" },
    }).shape,
  ).toEqual({});
  expect(
    settle({ inlined: { fill: "currentcolor", stroke: "url(#gradient)", color: "none" } }).shape,
  ).toEqual({ fill: "currentColor", stroke: "url(#gradient)", color: "none" });
});

it("leaves an element's own style as written", () => {
  // The inliner rewrites an authored value's spelling and may put a rule over it.
  expect(
    settle({
      authored: { fill: "rgb(100%, 0%, 0%)", fontSize: "medium" },
      inlined: { fill: "rgb(100%,0%,0%)", fontSize: "oklch(1 0 0)", stroke: "oklch(1 0 0)" },
    }).shape,
  ).toEqual({ fill: "rgb(100%, 0%, 0%)", fontSize: "medium" });
});

it("drops values the native renderer throws on, and properties it is not given", () => {
  const unreadable: ReadonlyArray<Styles> = [
    { fontSize: "medium" },
    { fontSize: "1.2rem" },
    { fontSize: "2ex" },
    { fontSize: "12PX" },
    { strokeWidth: "revert" },
    { strokeWidth: "calc(1px + 1px)" },
    { fontWeight: "550" },
    { fontStyle: "revert" },
    { textAnchor: "center" },
    { display: "block" },
    { opacity: "inherit" },
    { letterSpacing: "0.1em", textDecoration: "wavy", transform: "rotate(45deg)" },
    { animation: "second 4s infinite", strokeDasharray: "var(--dash)" },
    { fontFamily: "a".repeat(300) },
  ];
  for (const inlined of unreadable) {
    expect(settle({ inlined }).shape, JSON.stringify(inlined)).toEqual({});
  }
});

it("keeps the declarations the renderer reads", () => {
  const inlined = {
    opacity: "0",
    fillOpacity: "50%",
    font: "40px sans-serif",
    fontFamily: "'Segoe UI', sans-serif",
    fontSize: "1.5em",
    fontStyle: "italic",
    fontWeight: "600",
    strokeWidth: ".5",
    strokeLinecap: "round",
    textAnchor: "middle",
    fillRule: "evenodd",
    display: "none",
  };
  expect(settle({ inlined }).shape).toEqual(inlined);
});

it("does not draw the faded start of an entrance animation that keeps its last frame", () => {
  expect(
    settle({ inlined: { opacity: "0", animation: "f .3s ease-in-out forwards", fill: "red" } })
      .shape,
  ).toEqual({ fill: "red" });
  expect(
    settle({ inlined: { strokeOpacity: "0", animationName: "f", animationFillMode: "both" } })
      .shape,
  ).toEqual({});
});

it("keeps a hidden part hidden when its animation loops or does not keep its last frame", () => {
  const hidden: ReadonlyArray<Styles> = [
    { opacity: "0", animation: "second 4s infinite" },
    { opacity: "0", animation: "f 1s forwards", animationIterationCount: "infinite" },
    { opacity: "0", animation: "fade-forwards 1s" },
    { opacity: "0" },
  ];
  for (const inlined of hidden) {
    expect(settle({ inlined }).shape, JSON.stringify(inlined)).toEqual({ opacity: "0" });
  }
});

it("takes only what the root draws with from the stylesheet", () => {
  expect(
    settle({
      rootAuthored: { maxWidth: "100%" },
      rootInlined: {
        color: "#eee",
        fontFamily: "sans-serif",
        fill: "red",
        opacity: "0.5",
        margin: "0 auto",
        position: "absolute",
        display: "none",
      },
    }).root,
  ).toEqual({ maxWidth: "100%", color: "#eee", fontFamily: "sans-serif", fill: "red" });
});
