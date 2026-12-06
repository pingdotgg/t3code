// The wording (fork/rebrand.ts) on files that are run as they are, not bundled, in a copy that is built: the desktop
// app's packaging script (scripts/build-desktop-artifact.ts) names its id, product, schemes, homepage and the texts macOS
// asks with; its afterPack becomes the fork's (fork/mac/after-pack.cjs). Upstream's files stay upstream's in the
// repository, so they merge. A git checkout is refused: this rewrites files. usage: node fork/reword.mjs <file>...
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { rebrand } from "./rebrand.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");

/** Besides the words, each must be in its file once, or nothing is written. */
export const EDITS = [
  {
    file: "scripts/build-desktop-artifact.ts",
    from: '"scripts/prepare-server-compile-cache.cjs"',
    to: '"fork/mac/after-pack.cjs"',
  },
];

/** A file (its path from the repository's root) as the copy's build runs it: the wording, then its edits. */
export function reworded(text, file) {
  let out = rebrand(text, NodePath.join(ROOT, file));
  for (const edit of EDITS.filter((one) => one.file === file)) {
    const parts = out.split(edit.from);
    if (parts.length !== 2)
      throw new Error(
        `${file}: ${JSON.stringify(edit.from)} is there ${parts.length - 1} times, not once`,
      );
    out = parts.join(edit.to);
  }
  return out;
}

if (import.meta.main) {
  if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
    console.error(
      "reword.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
    );
    process.exit(1);
  }
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error("usage: reword.mjs <file>...");
  // Each file as it will be, before one is written: an edit that doesn't meet its file stops with the copy as it was.
  const made = files.map((file) => {
    const at = NodePath.resolve(ROOT, file);
    const before = NodeFS.readFileSync(at, "utf8");
    return { file, at, before, after: reworded(before, NodePath.relative(ROOT, at)) };
  });
  for (const { file, at, before, after } of made) {
    NodeFS.writeFileSync(at, after);
    console.log(`${file}: ${before === after ? "unchanged" : "reworded"}`);
  }
}
