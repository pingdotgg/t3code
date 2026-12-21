#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A release tool that runs without an Effect runtime.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import serverPackage from "../apps/server/package.json" with { type: "json" };
import { buildAddon, generateAddonKeyPair, signAddonDirectory } from "./lib/addon-build.ts";
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";

/**
 * `node scripts/build-addon.ts --extension-dir <dir> --out <dir> [--id work] [--truhub-version <v>]
 * [--addon-version <v>] [--sign]`, or `keygen`. Run it at the release's commit: the version defaults
 * to APP_VERSION. `--sign` reads TRUHUB_ADDON_PRIVATE_KEY. See docs/internals/19_runtime-addon.md.
 */
const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const PRIVATE_KEY_ENV = "TRUHUB_ADDON_PRIVATE_KEY";

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    "extension-dir": { type: "string" },
    out: { type: "string" },
    id: { type: "string", default: "work" },
    "truhub-version": { type: "string" },
    "addon-version": { type: "string" },
    sign: { type: "boolean", default: false },
  },
});

if (positionals[0] === "keygen") {
  const keys = await generateAddonKeyPair();
  process.stdout.write(
    `${PRIVATE_KEY_ENV}=${keys.privateKey}\nTRUHUB_ADDON_PUBLIC_KEY=${keys.publicKey}\n`,
  );
  process.exit(0);
}

const extensionDir = values["extension-dir"];
const outDir = values.out;
if (extensionDir === undefined || outDir === undefined) {
  process.stderr.write("Usage: build-addon.ts --extension-dir <dir> --out <dir> [--sign]\n");
  process.exit(2);
}
const privateKey = process.env[PRIVATE_KEY_ENV]?.trim() ?? "";
if (values.sign && privateKey === "") {
  process.stderr.write(`--sign needs ${PRIVATE_KEY_ENV}.\n`);
  process.exit(2);
}

const truhubVersion =
  values["truhub-version"]?.trim() ||
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(REPO_ROOT, serverPackage.version);
const manifest = await buildAddon({
  extensionDir: NodePath.resolve(extensionDir),
  outDir: NodePath.resolve(outDir),
  id: values.id,
  truhubVersion,
  ...(values["addon-version"] ? { addonVersion: values["addon-version"] } : {}),
});
if (values.sign) await signAddonDirectory(NodePath.resolve(outDir), privateKey);
process.stdout.write(
  `Built the ${manifest.id} add-on ${manifest.addonVersion} for The Hub ${manifest.truhubVersion}` +
    `${values.sign ? ", signed" : ", unsigned"}, in ${outDir}.\n`,
);
