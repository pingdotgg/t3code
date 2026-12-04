// Makes upstream's phone config end in the fork's (fork/mobile/config.ts), its Metro config take the fork's wording and
// stand-ins (fork/mobile/metro.cjs), and its Android build link no Expo observation, in a copy that is built; a git checkout
// is refused. Each line it looks for must be there once, or it stops. usage: node fork/mobile/prepare.mjs
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");

export const EDITS = [
  {
    file: "apps/mobile/app.config.ts",
    from: "\nexport default config;\n",
    to: '\nimport { withFork } from "../../fork/mobile/config.ts";\nexport default withFork(config);\n',
  },
  {
    file: "apps/mobile/metro.config.js",
    from: "    withUniwindConfig(config, {",
    to: '    withUniwindConfig(require("../../fork/mobile/metro.cjs").withFork(config), {',
  },
  // expo-image asks for ExpoObserve wherever it is linked, and on Android it throws with no Expo project (the fork has
  // none), before the app is registered. Its JavaScript is a stand-in already (metro.cjs).
  {
    file: "apps/mobile/package.json",
    from: '    "autolinking": {\n',
    to: '    "autolinking": {\n      "android": { "exclude": ["expo-observe"] },\n',
  },
];

export function prepared(text, { file, from, to }) {
  const parts = text.split(from);
  if (parts.length !== 2)
    throw new Error(
      `${file}: ${JSON.stringify(from)} is there ${parts.length - 1} times, not once`,
    );
  return parts.join(to);
}

/**
 * Each file the edits change, as they leave it, made from `read` before anything is written: a line that isn't there
 * throws with no file changed, so a copy is never left half prepared (the build skips this once app.config.ts is done).
 */
export function preparedFiles(read) {
  const files = new Map();
  for (const edit of EDITS)
    files.set(edit.file, prepared(files.get(edit.file) ?? read(edit.file), edit));
  return files;
}

if (import.meta.main) {
  if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
    console.error(
      "prepare.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
    );
    process.exit(1);
  }
  const files = preparedFiles((file) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8"));
  for (const [file, text] of files) {
    NodeFS.writeFileSync(NodePath.join(ROOT, file), text);
    console.log(`${file}: the fork's`);
  }
}
