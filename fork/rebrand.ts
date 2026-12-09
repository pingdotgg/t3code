// Rebrands a checkout as "J4 Code" for fork releases (TRADEMARK.md forbids shipping T3 branding).
//   source: before building (icons, product name, bundle id, wordmark, DMG art)
//   dist:   after `build:desktop:bundle`; translation keys are hashes, so built text can change

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const OLD_NAME = "T3 Code";
const NEW_NAME = "J4 Code";
const NEW_APP_ID = "de.digimondo.j4code";
const T3_MARK_VIEWBOX = 'viewBox="15.5309 37 94.3941 56.96"';
const T3_MARK_PATH_START = "M33.4509 93V47.56";
const J4_MARK_VIEWBOX = 'viewBox="0 0 100 60"';
const J4_MARK_PATH =
  "M10 0H42V60H0V36H12V48H30V12H10Z M54 0H66V24H82V0H94V24H100V36H94V60H82V36H54Z";

const root = NodePath.resolve(import.meta.dirname, "..");
const at = (relativePath: string) => NodePath.join(root, relativePath);

function edit(relativePath: string, apply: (text: string) => string) {
  const before = NodeFS.readFileSync(at(relativePath), "utf8");
  const after = apply(before);
  if (after === before) throw new Error(`rebrand: nothing changed in ${relativePath}`);
  NodeFS.writeFileSync(at(relativePath), after);
}

function replaceOnce(text: string, pattern: RegExp, replacement: string, label: string) {
  if (!pattern.test(text)) throw new Error(`rebrand: ${label} not found`);
  return text.replace(pattern, replacement);
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Swaps the T3 mark's viewBox and path for the J4 mark, wherever upstream embeds it.
function swapMark(text: string) {
  const withViewBox = replaceOnce(
    text,
    new RegExp(escape(T3_MARK_VIEWBOX)),
    J4_MARK_VIEWBOX,
    "T3 mark viewBox",
  );
  return replaceOnce(withViewBox, /d="M33\.4509[^"]*"/, `d="${J4_MARK_PATH}"`, "T3 mark path");
}

function rebrandSource() {
  const icons: Record<string, ReadonlyArray<string>> = {
    "macos-1024.png": ["assets/prod/black-macos-1024.png"],
    "universal-1024.png": ["assets/prod/black-universal-1024.png"],
    "web-favicon.ico": ["assets/prod/t3-black-web-favicon.ico", "apps/web/public/favicon.ico"],
    "web-16.png": [
      "assets/prod/t3-black-web-favicon-16x16.png",
      "apps/web/public/favicon-16x16.png",
    ],
    "web-32.png": [
      "assets/prod/t3-black-web-favicon-32x32.png",
      "apps/web/public/favicon-32x32.png",
    ],
    "web-180.png": [
      "assets/prod/t3-black-web-apple-touch-180.png",
      "apps/web/public/apple-touch-icon.png",
    ],
    "web-192.png": [
      "assets/prod/t3-black-web-icon-192x192.png",
      "apps/web/public/icon-192x192.png",
    ],
    "web-512.png": [
      "assets/prod/t3-black-web-icon-512x512.png",
      "apps/web/public/icon-512x512.png",
    ],
  };
  for (const [source, targets] of Object.entries(icons)) {
    for (const target of targets) NodeFS.copyFileSync(at(`fork/branding/${source}`), at(target));
  }

  edit("apps/desktop/package.json", (text) =>
    replaceOnce(text, /"productName": "[^"]*"/, `"productName": "${NEW_NAME}"`, "productName"),
  );
  edit("scripts/build-desktop-artifact.ts", (text) =>
    replaceOnce(
      text,
      /const DESKTOP_APP_ID = "[^"]*";/,
      `const DESKTOP_APP_ID = "${NEW_APP_ID}";`,
      "DESKTOP_APP_ID",
    ).replaceAll('"T3-Code-', '"J4-Code-'),
  );
  // The Apple Speech helper needs Xcode 26, which no free GitHub macOS runner has. Without it the
  // app reports on-device dictation as unavailable.
  edit("scripts/build-desktop-artifact.ts", (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /(export const stageAppleSpeech = Effect\.fn\("stageAppleSpeech"\)\(function\* \(input: \{[\s\S]*?\}\) \{\n)/,
        '$1  if (input.platform === "mac") return;\n',
        "stageAppleSpeech",
      ),
      /\.\.\.\(platform === "mac" \? MAC_APPLE_SPEECH_EXTRA_RESOURCES : \[\]\),/,
      "",
      "MAC_APPLE_SPEECH_EXTRA_RESOURCES spread",
    ),
  );
  edit("apps/web/src/components/T3Wordmark.tsx", swapMark);
  for (const channel of ["latest", "nightly"]) {
    edit(`apps/desktop/resources/dmg/dmg-background-${channel}.svg`, (text) =>
      swapMark(text).replaceAll(OLD_NAME, NEW_NAME),
    );
  }
}

const TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".json",
  ".webmanifest",
  ".css",
  ".txt",
]);

function rebrandDist() {
  let files = 0;
  let matches = 0;
  const visit = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(entryPath);
      } else if (TEXT_EXTENSIONS.has(NodePath.extname(entry.name))) {
        const text = NodeFS.readFileSync(entryPath, "utf8");
        if (text.includes(T3_MARK_PATH_START)) {
          throw new Error(
            `rebrand: the T3 mark is still in ${entryPath}; teach rebrand.ts to swap it`,
          );
        }
        const count = text.split(OLD_NAME).length - 1;
        if (count === 0) continue;
        NodeFS.writeFileSync(entryPath, text.replaceAll(OLD_NAME, NEW_NAME));
        files += 1;
        matches += count;
      }
    }
  };
  for (const directory of ["apps/server/dist", "apps/desktop/dist-electron"]) visit(at(directory));
  if (matches === 0) throw new Error("rebrand: no product name found in the built bundle");
  console.log(`rebrand: replaced ${matches} occurrences of "${OLD_NAME}" in ${files} files`);
}

const mode = process.argv[2];
if (mode === "source") rebrandSource();
else if (mode === "dist") rebrandDist();
else throw new Error("usage: node fork/rebrand.ts <source|dist>");
