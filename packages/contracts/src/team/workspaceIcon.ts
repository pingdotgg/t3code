import * as Schema from "effect/Schema";
import { SaxesParser } from "saxes";
import { ProjectIconOverride } from "../project.ts";

export const WORKSPACE_IMAGE_MAX_BYTES = 256 * 1024;
const dataUrlPattern = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/]+={0,2})$/;

function decodeWorkspaceImage(dataUrl: string) {
  if (dataUrl.length > Math.ceil(WORKSPACE_IMAGE_MAX_BYTES / 3) * 4 + 32) return null;
  const match = dataUrlPattern.exec(dataUrl);
  if (!match || match[2]!.length % 4 !== 0) return null;
  const bytes = atob(match[2]!);
  if (bytes.length > WORKSPACE_IMAGE_MAX_BYTES) return null;
  const mime = match[1]!;
  if (mime === "image/png" && !bytes.startsWith("\x89PNG\r\n\x1a\n")) return null;
  if (mime === "image/jpeg" && !bytes.startsWith("\xff\xd8\xff")) return null;
  if (mime === "image/webp" && !(bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP")) {
    return null;
  }
  return { mime, bytes };
}

const svgElements = new Set(
  "svg g defs symbol use path rect circle ellipse line polyline polygon text tspan title desc clipPath mask linearGradient radialGradient stop pattern".split(
    " ",
  ),
);
const svgAttributes = new Set(
  "id viewBox preserveAspectRatio width height x y x1 y1 x2 y2 cx cy r rx ry fx fy fr d points transform opacity fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-miterlimit clip-rule clip-path mask gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity patternUnits patternTransform patternContentUnits text-anchor dominant-baseline font-size font-weight font-family letter-spacing dx dy rotate href xlink:href".split(
    " ",
  ),
);
const svgNamespace = "http://www.w3.org/2000/svg";
const localReference = /^#[\w.-]+$/;
const localPaint = /^url\(#[\w.-]+\)$/;
const colorAttributes = new Set(["fill", "stroke", "stop-color"]);
const numericColor = /^(?:rgba?|hsla?)\([\d\s.,%/+-]+\)$/i;
const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function sanitizeStaticSvg(source: string): string | null {
  const parser = new SaxesParser({ xmlns: true });
  const kept: string[] = [];
  const stack: Array<string | null> = [];
  let valid = true;
  parser.on("error", () => {
    valid = false;
  });
  parser.on("doctype", () => {
    valid = false;
  });
  parser.on("opentag", (tag) => {
    const root = stack.length === 0;
    if (root && tag.local !== "svg") valid = false;
    const allowed =
      (root || stack.at(-1) !== null) &&
      (tag.uri === svgNamespace || tag.uri === "") &&
      svgElements.has(tag.local);
    stack.push(allowed ? tag.local : null);
    if (!allowed) return;
    const attributes: string[] = root ? [`xmlns="${svgNamespace}"`] : [];
    for (const attribute of Object.values(tag.attributes)) {
      if (!svgAttributes.has(attribute.name)) continue;
      const { name, value } = attribute;
      if (name === "href" || name === "xlink:href") {
        if (name === "xlink:href" && tag.attributes.href !== undefined) continue;
        if (localReference.test(value)) attributes.push(`href="${value}"`);
      } else if (
        !/[()\\]/.test(value) ||
        localPaint.test(value) ||
        (colorAttributes.has(name) && numericColor.test(value)) ||
        ((name === "transform" || name === "gradientTransform" || name === "patternTransform") &&
          /^[\w\s.,()+-]+$/.test(value))
      ) {
        attributes.push(`${name}="${escapeXml(value)}"`);
      }
    }
    kept.push(`<${tag.local}${attributes.length ? " " + attributes.join(" ") : ""}>`);
  });
  const appendText = (value: string) => {
    if (stack.length && stack.at(-1) !== null) kept.push(escapeXml(value));
  };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", () => {
    const tag = stack.pop();
    if (tag) kept.push(`</${tag}>`);
  });
  parser.write(source).close();
  return valid && kept.length > 0 ? kept.join("") : null;
}

export function sanitizeWorkspaceImage(dataUrl: string): string | null {
  try {
    const image = decodeWorkspaceImage(dataUrl);
    if (image === null) return null;
    if (image.mime !== "image/svg+xml") return dataUrl;
    const svg = sanitizeStaticSvg(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(image.bytes, (byte) => byte.charCodeAt(0)),
      ),
    );
    if (svg === null) return null;
    const encoded = new TextEncoder().encode(svg);
    if (encoded.length > WORKSPACE_IMAGE_MAX_BYTES) return null;
    const bytes = Array.from(encoded, (byte) => String.fromCharCode(byte)).join("");
    return `data:image/svg+xml;base64,${btoa(bytes)}`;
  } catch {
    return null;
  }
}

export const WorkspaceIcon = Schema.Union([
  ProjectIconOverride,
  Schema.Struct({
    kind: Schema.Literal("image"),
    dataUrl: Schema.String.check(
      Schema.makeFilter(
        (dataUrl) =>
          sanitizeWorkspaceImage(dataUrl) !== null ||
          "Use a PNG, JPEG, WebP, or static SVG image up to 256 KB.",
      ),
    ),
  }),
]);
export type WorkspaceIcon = typeof WorkspaceIcon.Type;
