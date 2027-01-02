import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees";
import {
  DOCUMENT_ICON_COLORS,
  T3_FILE_ICON_SPRITE,
  T3_PIERRE_ICONS,
} from "@t3tools/shared/fileTreeIcons";
import { INLINE_CODE_POSITION_PATTERN } from "@t3tools/shared/markdownLinks";
import { fileBasename } from "@t3tools/shared/path";

// Pierre's coloured file-type icons (as apps/web's tree draws them) as an inline style, so any
// view, code-block header included, can paint one onto a span.

// Token colours from apps/web's PierreEntryIcon, as light-dark pairs.
const ICON_COLORS: Readonly<Record<string, readonly [string, string]>> = {
  astro: ["#a631be", "#d568ea"],
  bash: ["#199f43", "#5ecc71"],
  c: ["#1a85d4", "#69b1ff"],
  cpp: ["#1a85d4", "#69b1ff"],
  css: ["#693acf", "#9d6afb"],
  database: ["#a631be", "#d568ea"],
  default: ["#84848a", "#adadb1"],
  docker: ["#1a85d4", "#69b1ff"],
  git: ["#ff8c5b", "#d5512f"],
  go: ["#1ca1c7", "#68cdf2"],
  graphql: ["#d32a61", "#ff678d"],
  html: ["#d47628", "#ffa359"],
  image: ["#d32a61", "#ff678d"],
  javascript: ["#d5a910", "#ffd452"],
  json: ["#d47628", "#ffa359"],
  markdown: ["#199f43", "#5ecc71"],
  npm: ["#d52c36", "#ff6762"],
  python: ["#1a85d4", "#69b1ff"],
  react: ["#1ca1c7", "#68cdf2"],
  ruby: ["#d52c36", "#ff6762"],
  rust: ["#d47628", "#ffa359"],
  sass: ["#d32a61", "#ff678d"],
  svelte: ["#d52c36", "#ff6762"],
  svg: ["#d47628", "#ffa359"],
  swift: ["#d47628", "#ffa359"],
  table: ["#17a5af", "#64d1db"],
  tailwind: ["#1ca1c7", "#68cdf2"],
  text: ["#84848a", "#adadb1"],
  typescript: ["#1a85d4", "#69b1ff"],
  vite: ["#a631be", "#d568ea"],
  vue: ["#199f43", "#5ecc71"],
  wasm: ["#693acf", "#9d6afb"],
  yml: ["#d52c36", "#ff6762"],
  zig: ["#d47628", "#ffa359"],
  zip: ["#d47628", "#ffa359"],
};

// apps/web's resolver: Pierre's set plus T3 Code's own document, test and language icons.
let resolver: ReturnType<typeof createFileTreeIconResolver> | null = null;
let symbolMasks: Map<string, string> | null = null;

function getResolver() {
  return (resolver ??= createFileTreeIconResolver(T3_PIERRE_ICONS));
}

/** Each sprite symbol as a standalone SVG image, parsed once from Pierre's sheet and T3 Code's. */
function symbolMask(name: string): string | undefined {
  if (symbolMasks === null) {
    symbolMasks = new Map();
    const sheet = `${getBuiltInSpriteSheet("complete")}${T3_FILE_ICON_SPRITE}`;
    for (const match of sheet.matchAll(
      /<symbol id="([^"]+)" viewBox="([^"]+)"[^>]*>([\s\S]*?)<\/symbol>/g,
    )) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${match[2]}" color="black">${match[3]}</svg>`;
      symbolMasks.set(match[1]!, `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
    }
  }
  return symbolMasks.get(name);
}

/**
 * The inline style that paints `path`'s file-type icon at `size`px in its token colour, or null
 * when Pierre has no icon for it. Put it on an `inline-block shrink-0` span.
 */
export const fileTypeIconStyle = (path: string, size = 14): string | null => {
  // Pierre splits paths only on `/`, so a Windows path would lose its filename-specific icon.
  // A line position (`:12`, `#L12`) is not part of the name, as apps/web's resolveFileIcon.
  const icon = getResolver().resolveIcon(
    "file-tree-icon-file",
    fileBasename(path).replace(INLINE_CODE_POSITION_PATTERN, ""),
  );
  const mask = symbolMask(icon.name);
  if (mask === undefined) return null;
  const documentColor = DOCUMENT_ICON_COLORS[icon.name];
  // T3 Code's own icons draw in their own colours, which a mask would flatten.
  if (documentColor === undefined && icon.name.startsWith("t3-file-icon-")) {
    return `width:${size}px;height:${size}px;background-image:${mask};background-repeat:no-repeat;background-size:contain;background-position:center`;
  }
  const [light, dark] = ICON_COLORS[icon.token ?? "default"] ?? ICON_COLORS.default!;
  const color = documentColor ?? `light-dark(${light},${dark})`;
  return `width:${size}px;height:${size}px;background-color:${color};mask-image:${mask};-webkit-mask-image:${mask};mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-size:contain;-webkit-mask-size:contain;mask-position:center;-webkit-mask-position:center`;
};
