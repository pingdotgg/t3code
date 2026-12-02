// @effect-diagnostics nodeBuiltinImport:off -- On-disk fixtures for no-follow verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const backendNodePath = "runtime/node";
export const backendEntryPath = "node-sidecar/apps/server/dist/bin.mjs";

export async function makeBackendIntegrityFixture() {
  const tmp = await NodeFSP.mkdtempDisposable(NodePath.join(NodeOS.tmpdir(), "backend-integrity-"));
  try {
    const resourcesPath = NodePath.join(tmp.path, "Contents", "Resources");
    const appPath = NodePath.join(resourcesPath, "app.asar");
    const manifestPath = NodePath.join(appPath, "apps/desktop/dist-electron/backend-manifest.json");
    const resolve = (path: string) => NodePath.join(resourcesPath, path);
    const files = [backendNodePath, backendEntryPath, "node-sidecar/module.mjs"];
    const write = async (path: string, content: string) => {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFSP.writeFile(path, content);
    };
    const entries = Object.fromEntries(
      files.map((file) => [file, NodeCrypto.createHash("sha256").update(file).digest("hex")]),
    );
    const manifest = { version: 1, entries };
    await Promise.all([
      ...files.map((file) => write(resolve(file), file)),
      write(manifestPath, JSON.stringify(manifest)),
    ]);
    return { appPath, resourcesPath, manifestPath, manifest, resolve, tmp };
  } catch (error) {
    await tmp.remove();
    throw error;
  }
}
