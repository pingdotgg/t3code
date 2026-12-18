// oxlint-disable effecttsgo/node-builtin-import -- Owns the loopback HTTP server used by artifact and packaged-app checks.
import { canonicalizeJson } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import { fixtureRelease } from "../src/release.ts";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export async function serveFixtureArtifacts(port = 0) {
  const root = await NodeFSP.realpath(
    NodeURL.fileURLToPath(new URL("../dist/federation", import.meta.url)),
  );
  await NodeFSP.access(NodePath.join(root, "provider.json"));
  await NodeFSP.access(NodePath.join(root, "node", "mf-manifest.json"));
  await NodeFSP.access(NodePath.join(root, "web", "mf-manifest.json"));
  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      response.setHeader("access-control-allow-origin", "*");
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://fixture").pathname);
      const target = /^\/(node|web)(\/.*)$/.exec(pathname);
      const base =
        pathname === "/provider.json" ? root : NodePath.join(root, target?.[1] ?? "node");
      const file = await NodeFSP.realpath(NodePath.resolve(base, `.${target?.[2] ?? pathname}`));
      const relative = NodePath.relative(base, file);
      if (
        relative === ".." ||
        relative.startsWith(`..${NodePath.sep}`) ||
        NodePath.isAbsolute(relative)
      ) {
        response.writeHead(404).end();
        return;
      }
      const content = await NodeFSP.readFile(file);
      response.writeHead(200, {
        "content-type": file.endsWith(".json") ? "application/json" : "text/javascript",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(request.method === "HEAD" ? undefined : content);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("The fixture artifact server did not bind a TCP port.");
  }
  return {
    entry: `http://127.0.0.1:${address.port}/mf-manifest.json`,
    providerUrl: `http://127.0.0.1:${address.port}/provider.json`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

const sha256 = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export async function stageFixtureDistribution(
  store: string,
  releaseId: "fixture-v1" | "fixture-v2",
) {
  const root = NodePath.join(import.meta.dirname, "../dist/federation");
  const files = [];
  for (const target of ["node", "web"]) {
    for (const name of (await NodeFSP.readdir(NodePath.join(root, target))).sort()) {
      if (name !== "mf-manifest.json" && !name.endsWith(".js")) continue;
      const path = target + "/" + name;
      const bytes = await NodeFSP.readFile(NodePath.join(root, path));
      files.push({ path, size: bytes.length, mode: 0o444, sha256: sha256(bytes) });
    }
  }
  const targets = { node: "node/mf-manifest.json", web: "web/mf-manifest.json" };
  const fixture = fixtureRelease(targets.node, targets.web);
  const identity = { pluginId: fixture.pluginId, releaseId };
  const inventory = canonicalizeJson({
    format: 1,
    ...identity,
    platforms: ["linux", "darwin", "win32"],
    architectures: ["arm64", "x64"],
    targets,
    files,
  });
  const inventorySha256 = sha256(inventory);
  const directory = NodePath.join(store, "installed", inventorySha256);
  for (const target of ["node", "web"]) {
    await NodeFSP.mkdir(NodePath.join(directory, "files", target), { recursive: true });
  }
  for (const { path } of files) {
    await NodeFSP.copyFile(NodePath.join(root, path), NodePath.join(directory, "files", path));
  }
  await NodeFSP.writeFile(NodePath.join(directory, "inventory.json"), inventory);
  const expose = releaseId === "fixture-v1" ? "./provider" : "./provider-v2";
  const webEntry = "/federation/installed/" + inventorySha256 + "/" + targets.web;
  const release = {
    ...fixture,
    releaseId,
    artifacts: {
      node: { entry: targets.node, expose },
      web: { entry: webEntry, expose },
    },
  };
  const descriptorSha256 = sha256(canonicalizeJson(release));
  const lock = canonicalizeJson({
    format: 1,
    plugins: [{ ...identity, descriptorSha256, inventorySha256 }],
  });
  const selection = { format: 1, plugins: [{ enabled: true, release }] };
  const lockSha256 = sha256(lock);
  await NodeFSP.writeFile(NodePath.join(store, "lock.json"), lock);
  await NodeFSP.writeFile(
    NodePath.join(store, "selection.json"),
    canonicalizeJson({
      format: 1,
      lockSha256,
      environment: { T3CODE_PROVIDER_PLUGINS: canonicalizeJson(selection) },
    }),
  );
  return { store, lockSha256, inventorySha256, release };
}
