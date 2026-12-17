// oxlint-disable effecttsgo/node-builtin-import -- Run the real dev server middleware with an isolated checkout and signing key.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createRsbuild } from "@rsbuild/core";
import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendProof,
} from "@t3tools/shared/devProxy";
import { expect, it } from "vite-plus/test";

import { desktopFrontendMiddleware } from "../rsbuild/desktopFrontend";
import { resolveHmrSocketUrl } from "../rsbuild/hmrSocketUrl";

it("signs the bundled entry and streamed assets for the same desktop connection", async () => {
  await using temp = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "t3-frontend-"),
  );
  const root = NodePath.join(temp.path, "web");
  await NodeFSP.mkdir(NodePath.join(root, "public"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(root, "src"));
  await NodeFSP.writeFile(NodePath.join(root, "src/index.js"), "export default 1;");
  const asset = NodeCrypto.randomBytes(128 * 1024);
  await NodeFSP.writeFile(NodePath.join(root, "public/asset.bin"), asset);
  const rsbuild = await createRsbuild({
    cwd: root,
    config: {
      logLevel: "silent",
      dev: { hmr: false, liveReload: false },
      output: { filenameHash: false },
      server: {
        host: "127.0.0.1",
        port: 0,
        setup: ({ server }) => {
          server.middlewares.use(
            desktopFrontendMiddleware(root, () => {}, NodePath.join(temp.path, "keys")),
          );
        },
      },
    },
  });
  const server = await rsbuild.startDevServer();
  let connection: Response | undefined;
  try {
    const origin = server.urls[0]!;
    const request = async (path: string) => {
      const challenge = NodeCrypto.randomBytes(16).toString("hex");
      const response = await fetch(new URL(path, origin), {
        headers: { [DESKTOP_FRONTEND_HEADER]: challenge },
      });
      return { response, challenge };
    };
    const watch = await request(DESKTOP_FRONTEND_WATCH_PATH);
    connection = watch.response;
    const instance = connection.headers.get(DESKTOP_FRONTEND_HEADER)!;
    const key = NodeCrypto.createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.from(connection.headers.get(DESKTOP_FRONTEND_KEY)!, "base64url"),
    });
    expect(key.asymmetricKeyType).toBe("ml-dsa-44");
    const verify = (response: Response, proof: Uint8Array) => {
      expect(response.status).toBe(200);
      expect(response.headers.get(DESKTOP_FRONTEND_HEADER)).toBe(instance);
      const signature = Buffer.from(response.headers.get(DESKTOP_FRONTEND_PROOF)!, "base64url");
      expect(NodeCrypto.verify(null, proof, key, signature)).toBe(true);
    };
    verify(connection, frontendProof(watch.challenge, instance));
    const load = async (path: string) => {
      const { response, challenge } = await request(path);
      const body = Buffer.from(await response.arrayBuffer());
      const type = response.headers.get("content-type") ?? "";
      const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
      verify(response, frontendProof(challenge, instance, path, response.status, type, digest));
      return body;
    };
    expect((await load("/asset.bin?v=1")).equals(asset)).toBe(true);
    expect((await load("/static/js/index.js")).toString()).toContain("export default");
  } finally {
    await connection?.body?.cancel();
    await server.server.close();
  }
});

it("points the desktop's HMR socket at the dev server and leaves browsers on their origin", () => {
  const socket = "ws://app/rsbuild-hmr?token=abc";
  expect(resolveHmrSocketUrl(socket, "t3code-dev:", "http://127.0.0.1:5733")).toBe(
    "ws://127.0.0.1:5733/rsbuild-hmr?token=abc",
  );
  expect(resolveHmrSocketUrl(socket, "t3code:", "https://dev.example.ts.net")).toBe(
    "wss://dev.example.ts.net/rsbuild-hmr?token=abc",
  );
  const shared = "wss://dev.example.ts.net/rsbuild-hmr?token=abc";
  expect(resolveHmrSocketUrl(shared, "https:", "http://127.0.0.1:5733")).toBe(shared);
});
