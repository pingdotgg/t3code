// Serves a directory over HTTPS as a generic electron-updater feed and logs every request.
//   node serve-feed.mjs <dir> <port> <cert.pem> <key.pem> <access.log>
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

const [dir, port, certPath, keyPath, logPath] = process.argv.slice(2);
if (!dir || !port || !certPath || !keyPath || !logPath) {
  console.error("usage: serve-feed.mjs <dir> <port> <cert.pem> <key.pem> <access.log>");
  process.exit(2);
}

const log = (line) => NodeFS.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);

const server = NodeHttps.createServer(
  { cert: NodeFS.readFileSync(certPath), key: NodeFS.readFileSync(keyPath) },
  (request, response) => {
    const url = new URL(request.url ?? "/", "https://localhost");
    // Only flat file names: the feed is one directory of release assets.
    const name = NodePath.basename(decodeURIComponent(url.pathname));
    const path = NodePath.join(dir, name);
    let size;
    try {
      const stat = NodeFS.statSync(path);
      if (!stat.isFile()) throw new Error("not a file");
      size = stat.size;
    } catch {
      log(
        `${request.method} ${request.url} 404 ua=${JSON.stringify(request.headers["user-agent"] ?? "")}`,
      );
      response.writeHead(404).end();
      return;
    }
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      log(`${request.method} ${request.url} 206 bytes=${start}-${end}`);
      response.writeHead(206, {
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
      });
      if (request.method === "HEAD") return response.end();
      NodeFS.createReadStream(path, { start, end }).pipe(response);
      return;
    }
    log(
      `${request.method} ${request.url} 200 size=${size} ua=${JSON.stringify(request.headers["user-agent"] ?? "")}`,
    );
    response.writeHead(200, {
      "Content-Length": size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    if (request.method === "HEAD") return response.end();
    NodeFS.createReadStream(path).pipe(response);
  },
);

// Both stacks: Chromium may resolve localhost to ::1 first.
server.listen(Number(port), () => log(`listening on https://localhost:${port}/ serving ${dir}`));
