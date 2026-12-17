// oxlint-disable effecttsgo/node-builtin-import -- Owns the loopback HTTP server used by artifact and packaged-app checks.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export async function serveFixtureArtifacts(port = 0) {
  const root = await NodeFSP.realpath(
    NodeURL.fileURLToPath(new URL("../dist/federation/node", import.meta.url)),
  );
  await NodeFSP.access(NodePath.join(root, "mf-manifest.json"));
  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://fixture").pathname);
      const file = await NodeFSP.realpath(NodePath.resolve(root, `.${pathname}`));
      const relative = NodePath.relative(root, file);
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
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
