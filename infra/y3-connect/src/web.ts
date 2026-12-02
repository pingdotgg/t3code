// @effect-diagnostics nodeBuiltinImport:off -- Static files are served by the native gateway listener.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

const types = new Map([
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".css", "text/css"],
  [".json", "application/json"],
  [".webmanifest", "application/manifest+json"],
  [".wasm", "application/wasm"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".bcmap", "application/octet-stream"],
  [".pfb", "application/octet-stream"],
  [".glb", "model/gltf-binary"],
  [".mp3", "audio/mpeg"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".svg", "image/svg+xml"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
]);

const connectSrc = "connect-src 'self' https: wss: http: ws:";

function pageCsp(origin: URL, html: string) {
  const assets = `${origin.origin}/__y3-web/`;
  const inline = Array.from(html.matchAll(/<script\b[^>]*>([^]*?)<\/script\s*>/giu), ([, code]) =>
    code ? ` 'sha256-${NodeCrypto.createHash("sha256").update(code).digest("base64")}'` : "",
  ).join("");
  return [
    "default-src 'none'",
    `script-src ${assets} 'wasm-unsafe-eval'${inline}`,
    `style-src ${assets} 'unsafe-inline'`,
    `worker-src ${assets} blob:`,
    `font-src ${assets} data:`,
    connectSrc,
    "img-src 'self' https: data: blob:",
    "media-src 'self' blob:",
    "frame-src 'self' https: http: blob:",
    `manifest-src ${assets}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

export async function serveWeb(
  dist: string | undefined,
  asset: string,
  origin: URL,
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
) {
  const fail = (status: number) => res.writeHead(status, { "cache-control": "no-store" }).end();
  if (!dist) return fail(503);
  let path: string;
  try {
    path = decodeURIComponent(asset);
  } catch {
    return fail(404);
  }
  if (
    /%2f|%5c/iu.test(asset) ||
    /[\\\x00-\x1f]/u.test(path) ||
    path.split("/").some((part) => !part || part.startsWith("."))
  )
    return fail(404);

  const index = path === "index.html";
  const contentType = index ? "text/html; charset=utf-8" : types.get(NodePath.extname(path));
  if (!contentType) return fail(404);
  try {
    const directory = await NodeFSP.realpath(dist);
    const filePath = await NodeFSP.realpath(NodePath.resolve(directory, path));
    const within = NodePath.relative(directory, filePath);
    if (
      !within ||
      within === ".." ||
      within.startsWith(`..${NodePath.sep}`) ||
      NodePath.isAbsolute(within)
    ) {
      return fail(404);
    }
    await using file = await NodeFSP.open(filePath, "r");
    const stat = await file.stat();
    if (!stat.isFile()) return fail(404);
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (index) {
      const html = (await file.readFile("utf8")).replace(/\r\n?/gu, "\n");
      res.setHeader("Content-Security-Policy", pageCsp(origin, html));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", Buffer.byteLength(html));
      return res.end(req.method === "HEAD" ? undefined : html);
    }
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; script-src ${origin.origin}/__y3-web/ 'wasm-unsafe-eval'; ${connectSrc}; frame-ancestors 'none'`,
    );
    res.setHeader(
      "Cache-Control",
      /^assets\/.+-[\w-]{8,}\.[\w]+$/u.test(path)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );
    res.setHeader("Content-Length", stat.size);
    if (req.method === "HEAD") return res.end();
    await NodeStreamPromises.pipeline(file.createReadStream({ autoClose: false }), res);
  } catch {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    return fail(index ? 503 : 404);
  }
}
