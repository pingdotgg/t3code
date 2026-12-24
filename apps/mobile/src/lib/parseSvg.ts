import { parse, type JsxAST, type Middleware, type XmlAST } from "react-native-svg";

const ARC_COMMAND = /(a)([^a-df-z]*)/gi;
const NUMBER = String.raw`[-+]?(?:\d+\.\d*|\d+(?![\d.])|\.\d+)(?:e[-+]?\d+)?(?!\d)`;
const SEPARATOR = String.raw`[\s,]*`;
const ARC_ARGUMENTS = new RegExp(
  `(${SEPARATOR}${NUMBER}${SEPARATOR}${NUMBER}${SEPARATOR})(${NUMBER})(${SEPARATOR}[01]${SEPARATOR}[01]${SEPARATOR}${NUMBER}${SEPARATOR}${NUMBER})`,
  "giy",
);
const MARKER_PROPS = ["marker", "markerStart", "markerMid", "markerEnd"];

/**
 * `parse` for SVGs from users. On Android, react-native-svg crashes the app when it draws a
 * marker on a circular arc without rotation: only that arc skips the Bézier points the marker
 * code reads (software-mansion/react-native-svg#1459). A rotation too small to move the arc
 * makes it take the Bézier path like every other arc.
 */
export function parseSvg(xml: string, middleware?: Middleware): JsxAST | null {
  if (!xml.includes("marker")) return parse(xml, middleware);
  return parse(xml, (root) => {
    const document = middleware ? middleware(root) : root;
    rotateMarkedArcs(document, false);
    return document;
  });
}

function rotateMarkedArcs(element: XmlAST, insideMarked: boolean) {
  const { props } = element;
  // A group draws its marker on the paths inside it.
  const marked = insideMarked || hasMarker(props) || hasMarker(props.style);
  if (marked && typeof props.d === "string") {
    props.d = props.d.replace(
      ARC_COMMAND,
      (_command, letter: string, args: string) =>
        letter +
        args.replace(ARC_ARGUMENTS, (arc, radii: string, rotation: string, end: string) =>
          Number(rotation) === 0 ? `${radii} 1e-9${end}` : arc,
        ),
    );
  }
  for (const child of element.children) {
    if (typeof child !== "string") rotateMarkedArcs(child, marked);
  }
}

function hasMarker(props: unknown): boolean {
  return typeof props === "object" && props !== null && MARKER_PROPS.some((name) => name in props);
}
