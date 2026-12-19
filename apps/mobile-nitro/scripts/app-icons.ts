#!/usr/bin/env node
// Nitro can't draw SVG at runtime. Bundle mobile's glyphs and file icons with vp run app-icons.
import * as NodeModule from "node:module";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { T3_FILE_ICON_SPRITE } from "@t3tools/shared/fileTreeIcons";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import { Command } from "effect/cli";

// apps/mobile/src/components/ui/AppSymbol.tsx's CUSTOM_ICONS, plus the glyph names this app
// already used for them.
const TABLER_GLYPHS: Record<string, string> = {
  "file.diff": "IconFileDiff",
  "arrow.triangle.pull": "IconGitPullRequest",
  "arrow.triangle.merge": "IconGitMerge",
  "arrow.triangle.branch": "IconGitBranch",
  "arrow.branch": "IconGitBranch",
  "git.pull-request.closed": "IconGitPullRequestClosed",
  "git.pull-request.draft": "IconGitPullRequestDraft",
  "git.commit": "IconGitCommit",
  "git.issue": "IconCircleDot",
  robot: "IconRobot",
  "user.exclamation": "IconUserExclamation",
};

type SvgNode = readonly [string, Record<string, string>];

function tablerIcon(
  component: string,
  source: string,
): {
  readonly kind: "outline" | "filled";
  readonly nodes: ReadonlyArray<SvgNode>;
} {
  const match = source.match(
    /createReactNativeComponent(?:\.default)?\("(outline|filled)", [^[]*(\[.*\])\);/,
  );
  if (match === null) throw new Error(`Could not read the nodes of ${component}`);
  return { kind: match[1] as "outline" | "filled", nodes: JSON.parse(match[2]!) };
}

const element = ([tag, { key: _key, ...attributes }]: SvgNode) =>
  `<${tag} ${Object.entries(attributes)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ")}/>`;

// Drawn as a tinted mask, so black stands for the tint.
const strokeSvg = (nodes: ReadonlyArray<SvgNode>, strokeWidth: number) =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" ' +
  `stroke="#000000" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">` +
  nodes.map(element).join("") +
  "</svg>\n";

const filledSvg = (nodes: ReadonlyArray<SvgNode>) =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="#000000" stroke="none">' +
  nodes.map(element).join("") +
  "</svg>\n";

// apps/mobile/src/features/threads/BrowserAppIcon.tsx.
const BROWSER_APP: ReadonlyArray<SvgNode> = [
  [
    "path",
    { d: "M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4" },
  ],
  ["circle", { cx: "7.4", cy: "7.2", r: "0.75", fill: "#000000", stroke: "none" }],
  ["path", { d: "M11.2 7.2h4.3" }],
  ["path", { d: "m12.4 11.4 7.5 2.6-3.4 1.6-1.5 3.6z", fill: "#000000", stroke: "none" }],
];

/** An object literal from apps/mobile's Pierre icon script, so its colors stay the one source. */
function scriptObject(source: string, name: string): Record<string, string> {
  const literal = source.match(new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n\\});`))?.[1];
  if (literal === undefined) throw new Error(`Could not read ${name} from sync-pierre-file-icons`);
  return new Function(`return ${literal};`)();
}

function spriteSymbol(sprite: string, id: string) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = sprite.match(new RegExp(`<symbol id="${escaped}"([^>]*)>([\\s\\S]*?)<\\/symbol>`));
  if (match === null) throw new Error(`Missing Pierre icon symbol: ${id}`);
  return { body: match[2]!, viewBox: match[1]!.match(/viewBox="([^"]+)"/)?.[1] ?? "0 0 16 16" };
}

// The colors are fixed, as apps/mobile's rendered PNGs are, so `currentColor` takes the token's.
function fileSvg(symbol: { body: string; viewBox: string }, color: string): string {
  const [, , width, height] = symbol.viewBox.split(" ");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${symbol.viewBox}" width="${width}" height="${height}">` +
    symbol.body
      .replace(/currentcolor/gi, color)
      .replace(/\s+/g, " ")
      .trim() +
    "</svg>\n"
  );
}

const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const generateAppIcons = Effect.fn("generateAppIcons")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mobile = path.join(import.meta.dirname, "../../mobile");
  const requireFromMobile = NodeModule.createRequire(path.join(mobile, "package.json"));
  const pierreScript = yield* fs.readFileString(
    path.join(mobile, "scripts/sync-pierre-file-icons.mjs"),
  );
  const colors = scriptObject(pierreScript, "colors");
  const customIcons = scriptObject(pierreScript, "customIcons");
  const treesUrl = yield* path.toFileUrl(
    path.join(mobile, "node_modules/@pierre/trees/dist/index.js"),
  );
  const trees: { getBuiltInSpriteSheet: (set: string) => string } = yield* Effect.promise(
    () => import(treesUrl.href),
  );
  const builtInSprite = trees.getBuiltInSpriteSheet("complete");

  const directory = path.join(import.meta.dirname, "../src/ui/icons");
  // Environment machine glyphs drawn as on web, from the artwork scripts/pierre-symbols.ts uses.
  const machines = [];
  for (const [name, icon] of Object.entries({
    "machine.linux": "IconLinux",
    "machine.mini-pc": "IconMiniPc",
  })) {
    const svg = yield* fs.readFileString(
      path.join(directory, "pierre-custom", icon, "outline-24px.svg"),
    );
    machines.push({
      name,
      icon,
      svg: svg
        .replace("<svg ", '<svg width="24" height="24" ')
        .replaceAll("currentColor", "#000000"),
    });
  }
  const files = path.join(directory, "files");
  yield* fs.remove(files, { recursive: true, force: true });
  for (const file of yield* fs.readDirectory(directory)) {
    if (/^(tabler|machine)-.*\.svg$/.test(file)) {
      yield* fs.remove(path.join(directory, file));
    }
  }
  yield* fs.makeDirectory(files, { recursive: true });

  const glyphImports: string[] = [];
  const glyphEntries: string[] = [];
  const writeGlyph = Effect.fn("writeGlyph")(function* (name: string, file: string, svg: string) {
    const identifier = `glyph_${file.replace(/[^A-Za-z0-9]/g, "_")}`;
    if (!glyphImports.some((line) => line.includes(` ${identifier} `))) {
      yield* fs.writeFileString(path.join(directory, `${file}.svg`), svg);
      glyphImports.push(`import ${identifier} from "./${file}.svg";`);
    }
    glyphEntries.push(`  ${quote(name)}: ${identifier},`);
  });
  for (const [name, component] of Object.entries(TABLER_GLYPHS).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const file = component
      .replace(/^Icon/, "")
      .replace(/(?<=[a-z])(?=[A-Z])/g, "-")
      .toLowerCase();
    const source = yield* fs.readFileString(
      requireFromMobile.resolve(`@tabler/icons-react-native/${component}`),
    );
    const icon = tablerIcon(component, source);
    yield* writeGlyph(
      name,
      `tabler-${file}`,
      icon.kind === "filled" ? filledSvg(icon.nodes) : strokeSvg(icon.nodes, 2),
    );
  }
  yield* writeGlyph("browser.app", "browser-app", strokeSvg(BROWSER_APP, 1.9));
  for (const glyph of machines) {
    yield* writeGlyph(
      glyph.name,
      `machine-${glyph.icon.replace(/^Icon/, "").toLowerCase()}`,
      glyph.svg,
    );
  }

  // Android draws SF Symbols with Pierre icons instead: scripts/pierre-symbols.ts.

  // Nitro UI's bundler files each imported image in the asset catalog under a hash of its bytes
  // (nitro-ui-bundler readImageAsset); native views that draw icons themselves load them by it.
  const digest = yield* Digest.Digest;
  const assetName = (bytes: Uint8Array) =>
    digest.digestHex(Digest.sha256, bytes).pipe(Effect.map((hash) => `nitro_image_${hash}`));
  const fileAssetEntries: string[] = [];
  const fileImports: string[] = [];
  const fileEntries: string[] = [];
  const builtInTokens = [...builtInSprite.matchAll(/<symbol id="file-tree-builtin-([^"]+)"/g)].map(
    (match) => match[1]!,
  );
  const tokens = [...new Set([...builtInTokens, ...Object.keys(customIcons)])].toSorted();
  for (const token of tokens) {
    const symbol =
      customIcons[token] !== undefined
        ? spriteSymbol(T3_FILE_ICON_SPRITE, customIcons[token])
        : spriteSymbol(builtInSprite, `file-tree-builtin-${token}`);
    const svg = fileSvg(symbol, colors[token] ?? colors.default!);
    yield* fs.writeFileString(path.join(files, `${token}.svg`), svg);
    const asset = yield* assetName(Buffer.from(`svg${svg}`));
    fileAssetEntries.push(`  ${token}: ${quote(asset)},`);
    fileImports.push(`import file_${token} from "./files/${token}.svg";`);
    fileEntries.push(`  ${token}: file_${token},`);
  }

  const bitmapAssetName = Effect.fn("bitmapAssetName")(function* (file: string) {
    const chunks: Uint8Array[] = [Buffer.from("png")];
    const stem = file.replace(/\.png$/u, "");
    for (const scale of [1, 2, 3]) {
      for (const candidate of [`${stem}@${scale}x.png`, ...(scale === 1 ? [file] : [])]) {
        if (!(yield* fs.exists(candidate))) continue;
        const data = yield* fs.readFile(candidate);
        chunks.push(Buffer.from(`${scale}:${data.length}:`), data);
      }
    }
    return yield* assetName(Buffer.concat(chunks));
  });

  // apps/mobile's composer chip icons (contextChipIcons.generated.ts), imported in place.
  const chipDirectory = path.join(mobile, "assets/context-chip-icons");
  const chipFiles = (yield* fs.readDirectory(chipDirectory))
    .filter((file) => file.endsWith(".png") && !/@[23]x\.png$/u.test(file))
    .toSorted();
  const chipImports = chipFiles.map(
    (file) =>
      `import chip_${file.replace(/\.png$/u, "").replace(/[^A-Za-z0-9]/g, "_")} from "../../../../mobile/assets/context-chip-icons/${file}";`,
  );
  const chipEntries = [];
  for (const file of chipFiles) {
    const name = file.replace(/\.png$/u, "");
    const asset = yield* bitmapAssetName(path.join(chipDirectory, file));
    chipEntries.push(
      `  ${quote(name)}: { image: chip_${name.replace(/[^A-Za-z0-9]/g, "_")}, asset: ${quote(asset)} },`,
    );
  }
  yield* fs.writeFileString(
    path.join(directory, "chipIcons.ts"),
    "// Generated by scripts/app-icons.ts.\n" +
      'import type { ImageLoader } from "nitro-ui-renderer/hybrids";\n\n' +
      chipImports.join("\n") +
      "\n\n/** apps/mobile's chip glyphs and provider logos, with the asset name native chips load. */\n" +
      "export const chipIcons: Record<string, { readonly image: ImageLoader; readonly asset: string }> = {\n" +
      chipEntries.join("\n") +
      "\n};\n\n" +
      "/** `fileIcons`' asset names, for native views that draw file icons themselves. */\n" +
      "export const fileIconAssets: Record<string, string> = {\n" +
      fileAssetEntries.join("\n") +
      "\n};\n",
  );

  yield* fs.writeFileString(
    path.join(directory, "index.ts"),
    "// Generated by scripts/app-icons.ts.\n" +
      'import type { ImageLoader } from "nitro-ui-renderer/hybrids";\n\n' +
      [...glyphImports, ...fileImports].join("\n") +
      "\n\n/** Monochrome glyphs by the SF Symbol-style names apps/mobile gives them; drawn as a tinted mask. */\n" +
      "export const glyphIcons: Record<string, ImageLoader> = {\n" +
      glyphEntries.join("\n") +
      "\n};\n\n" +
      "/** Pierre file icons in their own colors, by `resolveMarkdownFileIcon` token. */\n" +
      "export const fileIcons: Record<string, ImageLoader> = {\n" +
      fileEntries.join("\n") +
      "\n};\n",
  );
  yield* Console.log(
    `Wrote ${glyphImports.length} glyphs and ${tokens.length} file icons to ${directory}`,
  );
});

if (import.meta.main) {
  const command = Command.make("app-icons", {}, () => generateAppIcons());
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
