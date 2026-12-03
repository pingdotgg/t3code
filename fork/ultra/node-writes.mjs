// Does this node send an HTTP response whole, however it is written? Run once by a release against the node it ships
// (fork/ultra/release.sh): exit 0 when every way comes whole, 1 when one doesn't. Node 26.9.0 to 26.13.1 stop sending a
// response written in many pieces of text that isn't ASCII (é, €) once the client falls behind; 26.8 and 26.14.0 don't.
// usage: node node-writes.mjs
import * as NodeHttp from "node:http";

const LETTERS = 2 * 1024 * 1024;
const LIMIT_MS = 2000;
const UNITS = { "two-byte text": "é€", "one-byte text": "éé", ascii: "ab", bytes: "é€" };

/** One response to one client on loopback, written as said: what came, and whether all of it did. */
async function send(kind, many, keepAlive) {
  const unit = UNITS[kind];
  const piece = unit.repeat(8192);
  const chunk = kind === "bytes" ? Buffer.from(piece) : piece;
  const expected = Buffer.byteLength(unit.repeat(LETTERS / 2));
  const server = NodeHttp.createServer((request, response) => {
    request.resume();
    response.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      ...(keepAlive ? {} : { connection: "close" }),
    });
    if (!many) {
      const whole = unit.repeat(LETTERS / 2);
      return void response.end(kind === "bytes" ? Buffer.from(whole) : whole);
    }
    let sent = 0;
    const more = () => {
      while (sent < LETTERS) {
        sent += piece.length;
        if (!response.write(chunk)) return void response.once("drain", more);
      }
      response.end();
    };
    more();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agent = new NodeHttp.Agent({ keepAlive });
  let got = 0;
  let timer;
  const result = await new Promise((resolve) => {
    timer = setTimeout(() => resolve("stopped"), LIMIT_MS);
    NodeHttp.get({ host: "127.0.0.1", port: server.address().port, agent }, (answer) => {
      answer.on("data", (data) => (got += data.length));
      answer.on("end", () => resolve(got === expected ? "whole" : "short"));
      answer.on("error", () => resolve("broken"));
    }).on("error", () => resolve("refused"));
  });
  clearTimeout(timer);
  agent.destroy();
  server.closeAllConnections();
  server.close();
  return { result, got, expected };
}

let failed = 0;
for (const kind of Object.keys(UNITS))
  for (const many of [true, false])
    for (const keepAlive of [true, false]) {
      const { result, got, expected } = await send(kind, many, keepAlive);
      if (result !== "whole") failed += 1;
      console.log(
        `${result === "whole" ? "whole" : "NOT WHOLE"}: ${kind}, ${many ? "many writes" : "one write"}, keep-alive ${keepAlive ? "on" : "off"}: ${got} of ${expected} bytes (${result})`,
      );
    }
console.log(
  `${process.version}: ${failed === 0 ? "every response came whole" : `${failed} of 16 did not come whole`}`,
);
process.exit(failed === 0 ? 0 : 1);
