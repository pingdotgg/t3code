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
  readonly inlined?: Styles;
}) {
  const shape = element("rect", undefined);
  const root = element("svg", input.rootAuthored, [element("style", undefined, [input.css ?? ""])]);
  root.children.push(shape);
  const isColor = (value: string) => /^(?:#[\da-f]{3,8}|red|black)$/i.test(value);
  withSvgStylesheet((document) => {
    document.props.style = { ...input.rootAuthored, ...input.rootInlined };
    shape.props.style = { ...input.inlined };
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

it("leaves other declarations as written", () => {
  const inlined = { opacity: "0", font: "40px sans-serif", animation: "second 4s infinite" };
  expect(settle({ inlined }).shape).toEqual(inlined);
});

it("takes only what the root draws with from the stylesheet", () => {
  expect(
    settle({
      rootAuthored: { maxWidth: "100%" },
      rootInlined: {
        color: "#eee",
        fontFamily: "sans-serif",
        fill: "red",
        margin: "0 auto",
        position: "absolute",
        display: "none",
      },
    }).root,
  ).toEqual({ maxWidth: "100%", color: "#eee", fontFamily: "sans-serif", fill: "red" });
});
