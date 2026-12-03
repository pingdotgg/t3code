// The wording (fork/rebrand.ts) on files that are run as they are, not bundled, in a copy that is built: the desktop app's
// packaging script (scripts/build-desktop-artifact.ts) names its id, product, schemes, homepage and the texts macOS asks
// with. Upstream's files stay upstream's in the repository, so they merge. A git checkout is refused: this rewrites files.
// usage: node fork/reword.mjs <file>...
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { rebrand } from "./rebrand.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
  console.error(
    "reword.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
  );
  process.exit(1);
}
const files = process.argv.slice(2);
if (files.length === 0) throw new Error("usage: reword.mjs <file>...");
for (const file of files) {
  const at = NodePath.resolve(ROOT, file);
  const before = NodeFS.readFileSync(at, "utf8");
  const after = rebrand(before, at);
  NodeFS.writeFileSync(at, after);
  console.log(`${file}: ${before === after ? "unchanged" : "reworded"}`);
}
