// Inputs used only by the optional provider audit.
import { spawnSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { gitEnv } from "./sealed-env.mjs";

export const repoRoot = NodePath.resolve(import.meta.dirname, "..");

let verifiedRoot;

function verifyCheckout(root) {
  const git = (...args) => spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: { ...gitEnv(), GIT_NO_LAZY_FETCH: "1" },
  });
  const origin = git("config", "--local", "--get", "remote.origin.url").stdout?.trim().toLowerCase();
  const upstreamOrigin = origin?.replace(/\/$/, "").replace(/\.git$/, "");
  if (![
    "https://github.com/pingdotgg/t3code",
    "ssh://git@github.com/pingdotgg/t3code",
    "git@github.com:pingdotgg/t3code",
  ].includes(upstreamOrigin)) {
    throw new Error("Use a checkout of pingdotgg/t3code with the official repository as origin.");
  }
  if (git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main").status !== 0) {
    throw new Error("HEAD is outside the fetched upstream main history. Fetch origin/main and select an upstream commit.");
  }
  if (git("diff", "--quiet", "--no-ext-diff", "HEAD", "--").status !== 0) {
    throw new Error("The upstream checkout has tracked changes. Use a clean checkout for comparisons.");
  }
}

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
  // audit.sh verifies once before starting adapters that write temporary upstream test files.
  if (root !== verifiedRoot && root !== process.env.CONN_T3_AUDIT_VERIFIED_ROOT) {
    verifyCheckout(root);
    verifiedRoot = root;
  }
  return root;
}

export const inT3 = (...parts) => NodePath.join(t3Root(), ...parts);
export const importT3 = (relative) => import(NodeURL.pathToFileURL(inT3(relative)).href);

export function t3PackageImporter(fromPackage) {
  const require = NodeModule.createRequire(inT3(fromPackage, "package.json"));
  return (specifier) => import(NodeURL.pathToFileURL(require.resolve(specifier)).href);
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url)) === NodeFS.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href;
  }
}

if (isEntryPoint()) {
  try {
    console.log(t3Root());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
