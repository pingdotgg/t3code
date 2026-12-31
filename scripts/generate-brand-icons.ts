// oxlint-disable effecttsgo/node-builtin-import -- a one-off asset generator with no Effect runtime
// Draws every app icon from the mark in assets/brand/icon/dum-e-app-icon.svg. Run it on macOS with
// `vp run icons:brand` and commit the result.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const REPO_ROOT = NodePath.join(import.meta.dirname, "..");
const PINE = "#0B3B36";
const WHITE = "#FFFFFF";
const YOLK = "#FFD23F";
const MIST = "#E4EFEA";

// oxlint-disable-next-line dume/no-global-process-runtime -- a standalone script with no Effect runtime.
if (process.platform !== "darwin") {
  throw new Error("Brand icons are drawn with `sips`, which only macOS has. Run this on a Mac.");
}

const [bodyPath, capPath] = [
  ...NodeFS.readFileSync(
    NodePath.join(REPO_ROOT, "assets/brand/icon/dum-e-app-icon.svg"),
    "utf8",
  ).matchAll(/<path [^>]*><\/path>/g),
].map(([path]) => path);
if (bodyPath === undefined || capPath === undefined) {
  throw new Error("The brand app icon no longer has a body path and a cap path.");
}
const recolor = (path: string, color: string) => path.replace(/fill="#\w+"/, `fill="${color}"`);

interface IconColors {
  readonly tile: string;
  readonly body: string;
  readonly cap: string;
}

/** `inset` is the transparent margin and `radius` the corner radius, as fractions of the icon and tile. */
function iconSvg(
  size: number,
  { tile, body, cap }: IconColors,
  { inset = 0, radius = 0.22 }: { readonly inset?: number; readonly radius?: number },
): string {
  // The kit's own tile, in the mark's coordinates.
  const side = 276.5;
  const canvas = side / (1 - 2 * inset);
  const margin = canvas * inset;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${-74.2 - margin} ${-52.2 - margin} ${canvas} ${canvas}"><rect x="-74.2" y="-52.2" width="${side}" height="${side}" rx="${side * radius}" fill="${tile}"/>${recolor(bodyPath!, body)}${recolor(capPath!, cap)}</svg>`;
}

const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dume-brand-icons-"));
process.on("exit", () => NodeFS.rmSync(workDir, { recursive: true, force: true }));

function drawIcon(
  size: number,
  colors: IconColors,
  shape: { readonly inset?: number; readonly radius?: number } = {},
): Buffer {
  const source = NodePath.join(workDir, "icon.svg");
  const target = NodePath.join(workDir, "icon.png");
  NodeFS.writeFileSync(source, iconSvg(size, colors, shape));
  NodeChildProcess.execFileSync(
    "sips",
    ["-s", "format", "png", "-z", `${size}`, `${size}`, source, "--out", target],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return NodeFS.readFileSync(target);
}

const write = (relativePath: string, contents: Buffer) =>
  NodeFS.writeFileSync(NodePath.join(REPO_ROOT, relativePath), contents);

const ico = (colors: IconColors, sizes: ReadonlyArray<number>) =>
  encodePngIco(sizes.map((size) => ({ size, contents: drawIcon(size, colors) })));

const paths = BRAND_ASSET_PATHS;
const CHANNELS = [
  {
    colors: { tile: MIST, body: PINE, cap: PINE },
    mac: paths.developmentDesktopIconPng,
    universal: paths.developmentUniversalIconPng,
    windows: paths.developmentWindowsIconIco,
    favicon: paths.developmentWebFaviconIco,
    web: {
      16: paths.developmentWebFavicon16Png,
      32: paths.developmentWebFavicon32Png,
      192: paths.developmentWebIcon192Png,
      512: paths.developmentWebIcon512Png,
    },
    appleTouch: paths.developmentWebAppleTouchIconPng,
  },
  {
    colors: { tile: YOLK, body: PINE, cap: PINE },
    mac: paths.nightlyMacIconPng,
    universal: paths.nightlyLinuxIconPng,
    windows: paths.nightlyWindowsIconIco,
    favicon: paths.nightlyWebFaviconIco,
    web: {
      16: paths.nightlyWebFavicon16Png,
      32: paths.nightlyWebFavicon32Png,
      192: paths.nightlyWebIcon192Png,
      512: paths.nightlyWebIcon512Png,
    },
    appleTouch: paths.nightlyWebAppleTouchIconPng,
  },
  {
    colors: { tile: PINE, body: WHITE, cap: YOLK },
    mac: paths.productionMacIconPng,
    universal: paths.productionLinuxIconPng,
    windows: paths.productionWindowsIconIco,
    favicon: paths.productionWebFaviconIco,
    web: {
      16: paths.productionWebFavicon16Png,
      32: paths.productionWebFavicon32Png,
      192: paths.productionWebIcon192Png,
      512: paths.productionWebIcon512Png,
    },
    appleTouch: paths.productionWebAppleTouchIconPng,
  },
] as const;

for (const channel of CHANNELS) {
  // macOS icons leave a margin: an 824x824 body in 1024x1024.
  write(channel.mac, drawIcon(1024, channel.colors, { inset: 100 / 1024 }));
  write(channel.universal, drawIcon(1024, channel.colors));
  write(channel.windows, ico(channel.colors, WINDOWS_ICON_SIZES));
  write(channel.favicon, ico(channel.colors, [16, 32, 48]));
  for (const [size, target] of Object.entries(channel.web)) {
    write(target, drawIcon(Number(size), channel.colors));
  }
  // iOS rounds home screen icons itself and shows transparency as black.
  write(channel.appleTouch, drawIcon(180, channel.colors, { radius: 0 }));
}

// The layered macOS icon: `icon.json` holds the Pine tile and macOS cuts the shape, so each part is
// drawn alone on the full tile.
for (const [name, path] of [
  ["1-body", recolor(bodyPath, WHITE)],
  ["2-cap", recolor(capPath, YOLK)],
] as const) {
  write(
    `${paths.productionMacIconComposer}/Assets/${name}.svg`,
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-74.2 -52.2 276.5 276.5">${path}</svg>\n`,
    ),
  );
}

for (const { sourceRelativePath, targetRelativePath } of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
  NodeFS.copyFileSync(
    NodePath.join(REPO_ROOT, sourceRelativePath),
    NodePath.join(REPO_ROOT, targetRelativePath),
  );
}
