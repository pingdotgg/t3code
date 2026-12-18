// oxlint-disable effecttsgo/node-builtin-import -- electron-builder afterPack hook: a plain async function with no Effect runtime
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

interface AfterPackContext {
  readonly appOutDir: string;
  readonly packager: { readonly appInfo: { readonly productFilename: string } };
}

const prepareServerCompileCache: (context: AfterPackContext) => Promise<void> =
  NodeModule.createRequire(import.meta.url)("./prepare-server-compile-cache.cjs");

// A fixed mtime keeps an unchanged loose asset's ZIP entry byte-identical across builds,
// so the Mac updater can reuse it instead of downloading it again.
const assetModifiedTime = Date.UTC(2000, 0, 1, 12) / 1000;

export default async function afterPack(context: AfterPackContext): Promise<void> {
  const assets = NodePath.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets",
  );
  const expected = NodePath.join(
    await NodeFSP.realpath(context.appOutDir),
    NodePath.relative(context.appOutDir, assets),
  );
  const actual = await NodeFSP.realpath(assets).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (actual !== undefined) {
    // Never follow a staged link out of the build tree.
    if (actual !== expected) throw new Error("Unexpected symlink in unpacked client assets");
    for (const entry of await NodeFSP.readdir(actual, { withFileTypes: true })) {
      if (entry.isFile()) {
        await NodeFSP.lutimes(
          NodePath.join(actual, entry.name),
          assetModifiedTime,
          assetModifiedTime,
        );
      }
    }
  }
  await prepareServerCompileCache(context);
}
