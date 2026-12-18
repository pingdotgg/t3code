// oxlint-disable effecttsgo/node-builtin-import -- Run real Vite middleware with an isolated checkout and signing key.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  desktopViteClient,
  frontendProof,
} from "@t3tools/shared/devProxy";
import { createServer } from "vite-plus";
import { expect, it, vi } from "vite-plus/test";

import { desktopFrontendPlugin } from "../vite/desktopFrontend";

it.each([
  { bundledDev: false, clientPath: "/@vite/client" },
  { bundledDev: true, clientPath: "/bundledDevClient.mjs" },
])(
  "signs $clientPath and streamed assets for the same desktop connection",
  async ({ bundledDev, clientPath }) => {
    await using temp = await NodeFSP.mkdtempDisposable(
      NodePath.join(NodeOS.tmpdir(), "t3-frontend-"),
    );
    const root = NodePath.join(temp.path, "web");
    await NodeFSP.mkdir(NodePath.join(root, "public"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(root, "index.html"),
      '<script type="module">export default 1</script>',
    );
    const asset = NodeCrypto.randomBytes(128 * 1024);
    await NodeFSP.writeFile(NodePath.join(root, "public/asset.bin"), asset);
    const server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [desktopFrontendPlugin(NodePath.join(temp.path, "keys"))],
      experimental: { bundledDev },
      optimizeDeps: { noDiscovery: true },
      server: { host: "127.0.0.1", port: 0, watch: null },
    });
    let connection: Response | undefined;
    try {
      await server.listen();
      const origin = server.resolvedUrls!.local[0]!;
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
      const client = await load(clientPath);
      const target = new URL(clientPath, "https://dev.example.ts.net");
      const rewritten = desktopViteClient(client.toString(), target);
      expect(rewritten).toContain(`new URL("${target.href}")`);
      expect(rewritten).toContain("const directSocketHost = socketHost;");

      // The desktop client's socket is the relay, driven here the way that socket drives it.
      expect(rewritten).toContain(`new URL("/@t3code/desktop-frontend/hmr", "${target.href}")`);
      const hmr = new URL("/@t3code/desktop-frontend/hmr", origin);
      hmr.search = String(
        new URLSearchParams({
          token: server.config.webSocketToken,
          session: NodeCrypto.randomUUID(),
        }),
      );
      const hot = server.environments.client.hot;
      const left = new Promise((resolve) => hot.on("vite:client:disconnect", resolve));
      // Opens the stream as a window that last saw `seen`, and reads up to the wanted message.
      const read = async (wanted: string, seen?: string) => {
        const abort = new AbortController();
        const response = await fetch(hmr, {
          signal: abort.signal,
          headers: seen === undefined ? {} : { "Last-Event-ID": seen },
        });
        if (!response.ok) return response.status;
        let text = "";
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
          text += chunk;
          const id = text.match(new RegExp(`id: (\\d+)\\ndata: .*${wanted}.*\\n\\n`))?.[1];
          if (id === undefined) continue;
          // The network drops: the window goes away without telling the relay.
          abort.abort();
          return id;
        }
      };
      const connected = await read("connected");
      hot.send("t3code:missed", 1);
      const missed = await read("t3code:missed", String(connected));
      expect(Number(missed)).toBeGreaterThan(Number(connected));
      const received = new Promise((resolve) => hot.on("t3code:sent", resolve));
      await fetch(hmr, {
        method: "POST",
        body: JSON.stringify({ type: "custom", event: "t3code:sent", data: 2 }),
      });
      // Vite still holds the session the window opened, with everything it has loaded.
      expect(await Promise.race([received, left])).toBe(2);

      // A window whose session is gone has missed updates, so it is refused and reloads.
      await fetch(hmr + "&close", { method: "POST" });
      await left;
      expect(await read("connected", String(missed))).toBe(404);
      // Bundled dev builds in the background and reads its state when done. Closing mid-read
      // rejects that unawaited read ("Failed to get bundle state"), so let the first build finish.
      const bundled = server.environments.client.bundledDev;
      if (bundled !== undefined) {
        await vi.waitFor(() => expect(bundled["initialBuildCompleted"]).toBe(true), {
          timeout: 10_000,
        });
      }
    } finally {
      await connection?.body?.cancel();
      await server.close();
    }
  },
);
