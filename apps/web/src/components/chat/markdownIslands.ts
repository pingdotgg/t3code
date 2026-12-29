import type { Element, ElementContent, Properties, Root, RootContent } from "hast";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import {
  createElement,
  Fragment as ReactFragment,
  type ComponentType,
  type ReactNode,
} from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

export interface MarkdownIslandOptions {
  readonly components: Partial<Components>;
  /** Elements that need their React component; everything else renders as static HTML. */
  readonly isIsland: (node: Element) => boolean;
  /**
   * Elements whose React component renders its children unchanged, so static subtrees inside
   * them can still serialize as HTML instead of mounting React fibers for every descendant.
   */
  readonly isContainerIsland?: (node: Element) => boolean;
  /** What a static element's component would have added, or the node itself when nothing. */
  readonly staticElement: (node: Element) => Element;
  /** Separates static HTML that `staticElement` renders differently, such as a heading offset. */
  readonly variant: string;
  /** Everything `isIsland` reads besides the node; equal values mean the same islands. */
  readonly islandInputs: ReadonlyArray<unknown>;
}

const VOID_ELEMENTS = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);
// Mirrors hast-util-to-jsx-runtime: whitespace text nodes directly under table structure tags
// trigger React DOM nesting warnings if passed as React children, and valid cell `align` values
// become inline `text-align` styles so author stylesheets cannot override column alignment.
const TABLE_STRUCTURE_ELEMENTS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);
// Keeping table sections as structural React elements lets each static <tr> keep its own DOM node
// while rows stream in, preserving browser text selection and avoiding full-tbody DOM teardown.
const TABLE_SECTION_ELEMENTS = new Set(["thead", "tbody", "tfoot"]);
const TABLE_CELL_ELEMENTS = new Set(["td", "th"]);
const TABLE_CELL_ALIGN_VALUES = new Set(["left", "right", "center", "justify", "start", "end"]);
const HTML_WHITESPACE_PATTERN = /^[ \t\n\f\r]*$/;

function renderChildren(
  node: Element,
  options: MarkdownIslandOptions,
  plan: Plan,
): Array<ReactNode> {
  const skipWhitespace = TABLE_STRUCTURE_ELEMENTS.has(node.tagName);
  const rendered: Array<ReactNode> = [];
  for (let index = 0; index < node.children.length; index++) {
    const child = node.children[index]!;
    if (skipWhitespace && child.type === "text" && HTML_WHITESPACE_PATTERN.test(child.value)) {
      continue;
    }
    rendered.push(renderContent(child, index, options, plan));
  }
  return rendered;
}

const jsxOptions = (components: Partial<Components>) =>
  ({
    Fragment,
    components,
    ignoreInvalidStyle: true,
    jsx,
    jsxs,
    passKeys: true,
    passNode: true,
  }) as const;

// Static HTML depends only on the cached, immutable tree and the variant.
const innerHtmlCache = new WeakMap<Element, { variant: string; html: string }>();

function transformStatic(
  node: ElementContent,
  staticElement: MarkdownIslandOptions["staticElement"],
): ElementContent {
  if (node.type !== "element") return node;
  const element = staticElement(node);
  let children: ElementContent[] | undefined;
  for (let index = 0; index < element.children.length; index++) {
    const child = element.children[index]!;
    const next = transformStatic(child, staticElement);
    if (next !== child) {
      children ??= element.children.slice();
      children[index] = next;
    }
  }
  return children ? { ...element, children } : element;
}

function innerHtml(node: Element, options: MarkdownIslandOptions): string {
  const cached = innerHtmlCache.get(node);
  if (cached?.variant === options.variant) return cached.html;
  const skipWhitespace = TABLE_STRUCTURE_ELEMENTS.has(node.tagName);
  let html = "";
  for (const child of node.children) {
    if (skipWhitespace && child.type === "text" && HTML_WHITESPACE_PATTERN.test(child.value)) {
      continue;
    }
    html += serialize(transformStatic(child, options.staticElement));
  }
  innerHtmlCache.set(node, { variant: options.variant, html });
  return html;
}

interface AttributeInfo {
  readonly name: string;
  readonly boolean: boolean;
  readonly separator: string;
}

const attributeInfo = new Map<string, AttributeInfo>();

// SVG names its attributes differently (`fontSize` is `font-size`), so its lookups key apart.
function infoFor(property: string, inSvg: boolean): AttributeInfo {
  const key = inSvg ? `svg:${property}` : property;
  let info = attributeInfo.get(key);
  if (!info) {
    const found = find(inSvg ? svgSchema : htmlSchema, property);
    info = {
      name: found.attribute,
      boolean: found.boolean || found.overloadedBoolean,
      separator: found.commaSeparated ? ", " : " ",
    };
    attributeInfo.set(key, info);
  }
  return info;
}

const escapeText = (value: string) =>
  value.includes("&") || value.includes("<") || value.includes(">")
    ? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : value;
const escapeAttribute = (value: string) =>
  value.includes("&") || value.includes('"')
    ? value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    : value;

/** HTML for the elements and text this pipeline builds; the DOM matches hast-util-to-html's. */
function serialize(node: ElementContent, inSvg = false): string {
  if (node.type === "text") return escapeText(node.value);
  if (node.type !== "element") return "";
  const svg = inSvg || node.tagName === "svg";
  let html = `<${node.tagName}`;
  const { properties } = node;
  const isTableCell = !svg && TABLE_CELL_ELEMENTS.has(node.tagName);
  const rawAlign =
    isTableCell && typeof properties.align === "string"
      ? properties.align.trim().toLowerCase()
      : null;
  const cellAlign = rawAlign !== null && TABLE_CELL_ALIGN_VALUES.has(rawAlign) ? rawAlign : null;
  let hasStyle = false;
  for (const key in properties) {
    if (isTableCell && key === "align") continue;
    const value = properties[key];
    if (value === null || value === undefined || value === false || Number.isNaN(value)) continue;
    const info = infoFor(key, svg);
    if (info.boolean && value) {
      html += ` ${info.name}`;
      continue;
    }
    let text = Array.isArray(value)
      ? value.join(info.separator)
      : value === true
        ? ""
        : String(value);
    if (cellAlign !== null && info.name === "style") {
      hasStyle = true;
      text =
        text === ""
          ? `text-align:${cellAlign}`
          : text.endsWith(";")
            ? `${text}text-align:${cellAlign}`
            : `${text};text-align:${cellAlign}`;
    }
    html += ` ${info.name}="${escapeAttribute(text)}"`;
  }
  if (cellAlign !== null && !hasStyle) {
    html += ` style="text-align:${cellAlign}"`;
  }
  html += ">";
  if (VOID_ELEMENTS.has(node.tagName)) return html;
  const skipWhitespace = TABLE_STRUCTURE_ELEMENTS.has(node.tagName);
  for (const child of node.children) {
    if (skipWhitespace && child.type === "text" && HTML_WHITESPACE_PATTERN.test(child.value)) {
      continue;
    }
    html += serialize(child, svg);
  }
  return `${html}</${node.tagName}>`;
}

/** React props for an element, converted as hast-util-to-jsx-runtime converts them. */
function shallowProps(node: Element, components: Partial<Components>): Record<string, unknown> {
  const element = toJsxRuntime(
    { ...node, children: [] },
    { ...jsxOptions(components), components: {}, passNode: false },
  ) as { props: Record<string, unknown> };
  const { children: _children, ...props } = element.props;
  return props;
}

interface Plan {
  readonly islands: Set<Element>;
  /** Container islands whose React component wraps pruned children. */
  readonly containerIslands: Set<Element>;
  /** Elements with an island somewhere below them. */
  readonly ancestors: Set<Element>;
}

type IslandKind = "none" | "island" | "container";

// A streamed reply's next tree shares the nodes that did not change, so their React elements and
// island checks carry over instead of being rebuilt on each update.
const elementCache = new WeakMap<
  Element,
  {
    readonly key: number;
    readonly components: Partial<Components>;
    readonly variant: string;
    readonly hasContainerIsland: boolean;
    readonly inputs: ReadonlyArray<unknown>;
    readonly node: ReactNode;
  }
>();
const islandCache = new WeakMap<
  Element,
  {
    readonly inputs: ReadonlyArray<unknown>;
    readonly hasContainerIsland: boolean;
    readonly kind: IslandKind;
  }
>();

function islandKind(node: Element, options: MarkdownIslandOptions): IslandKind {
  const hasContainerIsland = options.isContainerIsland !== undefined;
  const cached = islandCache.get(node);
  if (
    cached &&
    cached.hasContainerIsland === hasContainerIsland &&
    sameInputs(cached.inputs, options.islandInputs)
  ) {
    return cached.kind;
  }
  const kind: IslandKind =
    options.isContainerIsland?.(node) === true
      ? "container"
      : options.isIsland(node)
        ? "island"
        : "none";
  islandCache.set(node, { inputs: options.islandInputs, hasContainerIsland, kind });
  return kind;
}

function renderContent(
  node: RootContent,
  key: number,
  options: MarkdownIslandOptions,
  plan: Plan,
): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const hasContainerIsland = options.isContainerIsland !== undefined;
  const cached = elementCache.get(node);
  if (
    cached?.key === key &&
    cached.components === options.components &&
    cached.variant === options.variant &&
    cached.hasContainerIsland === hasContainerIsland &&
    sameInputs(cached.inputs, options.islandInputs)
  ) {
    return cached.node;
  }
  const rendered = renderElement(node, key, options, plan);
  elementCache.set(node, {
    key,
    components: options.components,
    variant: options.variant,
    hasContainerIsland,
    inputs: options.islandInputs,
    node: rendered,
  });
  return rendered;
}

function renderElement(
  node: Element,
  key: number,
  options: MarkdownIslandOptions,
  plan: Plan,
): ReactNode {
  if (plan.containerIslands.has(node)) {
    const Component = (options.components as Record<string, unknown>)[node.tagName];
    if (typeof Component === "function" || (typeof Component === "object" && Component !== null)) {
      const props: Record<string, unknown> = {
        ...shallowProps(node, options.components),
        node,
        key,
      };
      return createElement(
        Component as ComponentType<Record<string, unknown>>,
        props,
        ...renderChildren(node, options, plan),
      );
    }
  }
  if (plan.islands.has(node)) {
    return createElement(
      ReactFragment,
      { key },
      toJsxRuntime(node, jsxOptions(options.components)),
    );
  }
  const element = options.staticElement(node);
  const props: Record<string, unknown> = { ...shallowProps(element, options.components), key };
  if (plan.ancestors.has(node)) {
    return createElement(element.tagName, props, ...renderChildren(element, options, plan));
  }
  if (element.children.length > 0 && !VOID_ELEMENTS.has(element.tagName)) {
    props.dangerouslySetInnerHTML = { __html: innerHtml(node, options) };
  }
  return createElement(element.tagName, props);
}

/**
 * Renders a hast tree with React only on the path to elements that need a component: subtrees
 * without one become static HTML, which the browser builds without React reconciling each node.
 */
export function renderHastWithIslands(tree: Root, options: MarkdownIslandOptions): ReactNode {
  const hasContainerIsland = options.isContainerIsland !== undefined;
  const cached = renderedTrees.get(tree);
  if (
    cached?.components === options.components &&
    cached.variant === options.variant &&
    cached.hasContainerIsland === hasContainerIsland &&
    sameInputs(cached.islandInputs, options.islandInputs)
  ) {
    return cached.node;
  }
  // The same elements again let React skip the block; islands still follow their context.
  let signature = options.variant;
  const plan: Plan = { islands: new Set(), containerIslands: new Set(), ancestors: new Set() };
  const visit = (node: Root | Element): boolean => {
    let below = false;
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const kind = islandKind(child, options);
      signature += kind === "container" ? "2" : kind === "island" ? "1" : "0";
      if (kind === "container") {
        plan.containerIslands.add(child);
        if (visit(child)) {
          plan.ancestors.add(child);
        }
        below = true;
        continue;
      }
      if (kind === "island") {
        plan.islands.add(child);
        below = true;
        continue;
      }
      if (
        visit(child) ||
        (node.type === "element" &&
          plan.containerIslands.has(node) &&
          node.tagName === "table" &&
          TABLE_SECTION_ELEMENTS.has(child.tagName))
      ) {
        plan.ancestors.add(child);
        below = true;
      }
    }
    return below;
  };
  visit(tree);
  const node =
    cached?.signature === signature && cached.components === options.components
      ? cached.node
      : tree.children.map((child, index) => renderContent(child, index, options, plan));
  renderedTrees.set(tree, {
    signature,
    components: options.components,
    variant: options.variant,
    hasContainerIsland,
    islandInputs: options.islandInputs,
    node,
  });
  return node;
}

function sameInputs(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

const renderedTrees = new WeakMap<
  Root,
  {
    signature: string;
    components: Partial<Components>;
    variant: string;
    hasContainerIsland: boolean;
    islandInputs: ReadonlyArray<unknown>;
    node: ReactNode;
  }
>();

export function withProperties(node: Element, properties: Properties): Element {
  return { ...node, properties: { ...node.properties, ...properties } };
}
