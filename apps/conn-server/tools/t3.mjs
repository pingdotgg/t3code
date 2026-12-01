// Inputs used only by the optional provider audit.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const repoRoot = NodePath.resolve(import.meta.dirname, "..");

export function t3Root() {
  const checkout = process.env.CONN_T3_CHECKOUT;
  if (!checkout) throw new Error("Set CONN_T3_CHECKOUT to the path printed by tools/t3-checkout.sh.");
  const root = NodeFS.realpathSync(checkout);
  const conn = NodePath.resolve(repoRoot, "../..");
  if (root === conn || root.startsWith(conn + NodePath.sep)) {
    throw new Error("Use a separate upstream T3 checkout outside the Conn source tree.");
  }
  if (!NodeFS.existsSync(NodePath.join(root, "packages/contracts/package.json"))) {
    throw new Error(`No upstream T3 contracts at ${root}.`);
  }
  return root;
}

export const inT3 = (...parts) => NodePath.join(t3Root(), ...parts);
export const importT3 = (relative) => import(NodeURL.pathToFileURL(inT3(relative)).href);

export function t3PackageImporter(fromPackage) {
  const require = NodeModule.createRequire(inT3(fromPackage, "package.json"));
  return (specifier) => import(NodeURL.pathToFileURL(require.resolve(specifier)).href);
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    console.log(t3Root());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
