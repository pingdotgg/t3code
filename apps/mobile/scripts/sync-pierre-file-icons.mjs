import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { getBuiltInSpriteSheet } from "@pierre/trees";
import { T3_FILE_ICON_SPRITE } from "@t3tools/shared/fileTreeIcons";

const scriptDirectory = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const appDirectory = NodePath.resolve(scriptDirectory, "..");
const outputDirectory = NodePath.join(appDirectory, "assets/file-icons");
const generatedModulePath = NodePath.join(appDirectory, "src/lib/markdownFileIcons.generated.ts");

const colors = {
  astro: "#a631be",
  babel: "#d5a910",
  bash: "#199f43",
  biome: "#1a85d4",
  bootstrap: "#693acf",
  browserslist: "#d5a910",
  bun: "#594c5b",
  c: "#1a85d4",
  claude: "#d47628",
  cpp: "#1a85d4",
  csharp: "#a631be",
  css: "#693acf",
  database: "#a631be",
  default: "#84848a",
  docker: "#1a85d4",
  elixir: "#a631be",
  eslint: "#693acf",
  font: "#84848a",
  git: "#ff8c5b",
  go: "#1ca1c7",
  graphql: "#d32a61",
  html: "#d47628",
  image: "#d32a61",
  javascript: "#d5a910",
  javascript_test: "#d52c36",
  json: "#d47628",
  kotlin: "#d32a61",
  markdown: "#199f43",
  mcp: "#17a5af",
  nextjs: "#84848a",
  npm: "#d52c36",
  objc: "#d5512f",
  oxc: "#1ca1c7",
  pnpm: "#d47628",
  postcss: "#d52c36",
  prettier: "#17a5af",
  python: "#1a85d4",
  react: "#1ca1c7",
  rolldown: "#d5512f",
  ruby: "#d52c36",
  rust: "#d47628",
  sass: "#d32a61",
  slides: "#d47628",
  spreadsheet: "#199f43",
  stylelint: "#84848a",
  svelte: "#d52c36",
  svg: "#d47628",
  svgo: "#199f43",
  swift: "#d47628",
  table: "#17a5af",
  tailwind: "#1ca1c7",
  terraform: "#693acf",
  text: "#84848a",
  typescript: "#1a85d4",
  typescript_test: "#d52c36",
  video: "#a631be",
  vite: "#a631be",
  vitest: "#199f43",
  vscode: "#1a85d4",
  vue: "#199f43",
  wasm: "#693acf",
  webpack: "#1a85d4",
  word: "#1a85d4",
  yml: "#d52c36",
  zig: "#d47628",
  zip: "#d47628",
};

const customIcons = {
  agents: "t3-file-icon-agents",
  csharp: "t3-file-icon-csharp",
  elixir: "t3-file-icon-elixir",
  javascript_test: "t3-file-icon-javascript-test",
  kotlin: "t3-file-icon-kotlin",
  objc: "t3-file-icon-objc",
  pnpm: "t3-file-icon-pnpm",
  rolldown: "t3-file-icon-rolldown",
  slides: "t3-file-icon-slides",
  spreadsheet: "t3-file-icon-spreadsheet",
  typescript_test: "t3-file-icon-typescript-test",
  video: "t3-file-icon-video",
  vitest: "t3-file-icon-vitest",
  word: "t3-file-icon-word",
};

function symbolFromSprite(sprite, id) {
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = sprite.match(
    new RegExp(`<symbol id="${escapedId}"([^>]*)>([\\s\\S]*?)<\\/symbol>`),
  );
  if (!match) throw new Error(`Missing Pierre icon symbol: ${id}`);
  return {
    // The document icons are stroked with CSS (`var()`, `light-dark()`) that only browsers read.
    body: match[2].replace(/style="stroke: [^"]*"/g, 'stroke="currentColor"'),
    viewBox: match[1].match(/viewBox="([^"]+)"/)?.[1] ?? "0 0 16 16",
  };
}

function renderIcon(token, symbol, color) {
  const svgPath = NodePath.join(outputDirectory, `.pierre-${token}.svg`);
  const pngPath = NodePath.join(outputDirectory, `pierre_${token}.png`);
  NodeFS.writeFileSync(
    svgPath,
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="${symbol.viewBox}" style="color:${color}">${symbol.body}</svg>`,
  );
  NodeChildProcess.execFileSync("sips", ["-s", "format", "png", svgPath, "--out", pngPath], {
    stdio: "ignore",
  });
  NodeFS.rmSync(svgPath);
}

NodeFS.rmSync(outputDirectory, { recursive: true, force: true });
NodeFS.mkdirSync(outputDirectory, { recursive: true });

const builtInSprite = getBuiltInSpriteSheet("complete");
const builtInTokens = [...builtInSprite.matchAll(/<symbol id="file-tree-builtin-([^"]+)"/g)]
  .map((match) => match[1])
  .sort();

for (const token of builtInTokens) {
  renderIcon(
    token,
    symbolFromSprite(builtInSprite, `file-tree-builtin-${token}`),
    colors[token] ?? colors.default,
  );
}
for (const [token, symbolId] of Object.entries(customIcons)) {
  renderIcon(
    token,
    symbolFromSprite(T3_FILE_ICON_SPRITE, symbolId),
    colors[token] ?? colors.default,
  );
}

const tokens = [...new Set([...builtInTokens, ...Object.keys(customIcons)])].sort();
const generatedSource = `import type { ImageSourcePropType } from "react-native";\n\nexport const MARKDOWN_FILE_ICON_SOURCES = {\n${tokens
  .map((token) => `  ${token}: require("../../assets/file-icons/pierre_${token}.png"),`)
  .join("\n")}\n} as const satisfies Readonly<Record<string, ImageSourcePropType>>;\n`;
NodeFS.writeFileSync(generatedModulePath, generatedSource);
