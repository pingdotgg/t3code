// Readies a copy of the repository for a phone build: upstream's apps/mobile/app.config.ts ends in the fork's config
// (fork/mobile/config.ts) and its Metro config takes the fork's wording and stand-ins (fork/mobile/metro.cjs), in that copy
// only, so upstream's files and tests stay upstream's in the repository. A git checkout is refused: this rewrites files.
// Each line it looks for is there once, or it stops: an upstream change to one is a change to look at.
// usage: node fork/mobile/prepare.mjs   (then fork/mobile/testflight.sh's steps, in that copy)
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
];

export function prepared(text, { file, from, to }) {
  const parts = text.split(from);
  if (parts.length !== 2)
    throw new Error(
      `${file}: ${JSON.stringify(from)} is there ${parts.length - 1} times, not once`,
    );
  return parts.join(to);
}

if (import.meta.main) {
  if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
    console.error(
      "prepare.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
    );
    process.exit(1);
  }
  for (const edit of EDITS) {
    const at = NodePath.join(ROOT, edit.file);
    NodeFS.writeFileSync(at, prepared(NodeFS.readFileSync(at, "utf8"), edit));
    console.log(`${edit.file}: the fork's`);
  }
}
