import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Mount the built docs under /docs in the marketing output.
const marketingDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const docsDist = NodePath.join(marketingDir, "..", "docs", "dist");
const target = NodePath.join(marketingDir, "dist", "docs");

if (!NodeFS.existsSync(NodePath.join(docsDist, "index.html"))) {
  throw new Error(`Expected a built docs site in ${docsDist}. Run the @l3tools/docs build first.`);
}
NodeFS.rmSync(target, { recursive: true, force: true });
NodeFS.cpSync(docsDist, target, { recursive: true });
