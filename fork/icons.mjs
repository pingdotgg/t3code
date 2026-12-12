// Draws every icon the fork ships from the owner's glass I-beam (fork/brand/brand.mjs), over upstream's, in a copy that
// is built (fork/ultra/build.sh, fork/mini-build.sh): upstream's files stay upstream's in the repository, so they merge.
// With them, what else names T3 in the web's public files: the manifest's name, and the .well-known files that let T3's phone
// apps claim this server's links. A git checkout is refused: this rewrites files. Run: node fork/icons.mjs
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { RADIUS, drawIcon, png } from "./brand/brand.mjs";
import { DISPLAY_NAME } from "./ids.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
  console.error(
    "icons.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
  );
  process.exit(1);
}
/** An icon's PNG: the glass I on the tile, or at 48 px and below the I-beam's silhouette (brand.mjs). */
const draw = (size, shape) => png(size, drawIcon(size, { shape }));
function ico(sizes, shape) {
  const images = sizes.map((size) => draw(size, shape));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i;
    head[at] = size % 256;
    head[at + 1] = size % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(images[i].length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}

const ROUND = { inset: 0, radius: 0.22 },
  MAC = { inset: 0.0977, radius: RADIUS },
  FULL = { inset: 0, radius: 0 };
const write = (file, data) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(ROOT, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(ROOT, file), data);
};

const web = {
  "favicon-16x16.png": draw(16, ROUND),
  "favicon-32x32.png": draw(32, ROUND),
  "apple-touch-icon.png": draw(180, FULL),
  "icon-192x192.png": draw(192, ROUND),
  "icon-512x512.png": draw(512, ROUND),
  "icon-maskable-512x512.png": draw(512, FULL),
  "favicon.ico": ico([16, 32, 48], ROUND),
};
for (const [name, data] of Object.entries(web)) write(`apps/web/public/${name}`, data);

// The three channels upstream brands separately all carry the one mark, in the files its scripts look for.
const ios = draw(1024, FULL),
  mac = draw(1024, MAC),
  any = draw(1024, ROUND),
  win = ico([16, 32, 48, 64, 128, 256], ROUND);
for (const [dir, stem, webStem] of [
  ["prod", "black", "t3-black-web"],
  ["dev", "blueprint", "blueprint-web"],
  ["nightly", "nightly", "nightly-web"],
]) {
  write(`assets/${dir}/${stem}-ios-1024.png`, ios);
  write(`assets/${dir}/${stem}-macos-1024.png`, mac);
  write(`assets/${dir}/${stem}-universal-1024.png`, any);
  write(`assets/${dir}/${dir === "prod" ? "t3-black" : stem}-windows.ico`, win);
  write(`assets/${dir}/${webStem}-favicon.ico`, web["favicon.ico"]);
  write(`assets/${dir}/${webStem}-favicon-16x16.png`, web["favicon-16x16.png"]);
  write(`assets/${dir}/${webStem}-favicon-32x32.png`, web["favicon-32x32.png"]);
  write(`assets/${dir}/${webStem}-apple-touch-180.png`, web["apple-touch-icon.png"]);
  write(`assets/${dir}/${webStem}-icon-192x192.png`, web["icon-192x192.png"]);
  write(`assets/${dir}/${webStem}-icon-512x512.png`, web["icon-512x512.png"]);
}
write(
  "assets/prod/logo.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="14 14 72 72"><polygon points="22,14 78,14 78,30 59,30 59,70 78,70 78,86 22,86 22,70 41,70 41,30 22,30"/></svg>\n`,
);
// The Mac's icon (Icon Composer's project, which macOS 26 draws), one for each channel: its glass I drawn afresh here,
// as every other icon is, so the build's is the source's.
const markLayer = png(1024, drawIcon(1024, { ground: "none", mark: "glass" }));
for (const dir of ["prod", "dev", "nightly"]) {
  const project = NodePath.join(ROOT, "assets", dir, "app-icon.icon");
  NodeFS.rmSync(project, { recursive: true, force: true });
  NodeFS.cpSync(NodePath.join(ROOT, "fork", "mac", "app-icon.icon"), project, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(project, "Assets", "mark.png"), markLayer);
}
write(
  "apps/web/public/manifest.webmanifest",
  `${JSON.stringify(
    {
      id: "/",
      name: DISPLAY_NAME,
      short_name: DISPLAY_NAME,
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0a0a0b",
      theme_color: "#0a0a0b",
      icons: [
        { src: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
        { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
        { src: "/icon-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        {
          src: "/icon-maskable-512x512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    },
    null,
    2,
  )}\n`,
);
NodeFS.rmSync(NodePath.join(ROOT, "apps/web/public/.well-known"), { recursive: true, force: true });
console.log("icons written");
