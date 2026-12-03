// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - run by fork/push/e2e.sh, with nothing installed.
// The sender with Apple's half on this machine's own loopback and a key made here: for the end-to-end test, as the real
// sender's user and under its limits. What "Apple" was sent goes to the journal, one JSON line each, the token by its end alone.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";

import { Sender, serve } from "./sender.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const apple = NodeHttp2.createServer();
apple.on("stream", (stream, headers) => {
  let body = "";
  stream.on("error", () => {});
  stream.on("data", (chunk) => (body += String(chunk)));
  stream.on("end", () => {
    const [head, claims, signature] = String(headers.authorization)
      .replace("bearer ", "")
      .split(".");
    const signed = NodeCrypto.verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature ?? "", "base64url"),
    );
    const token = String(headers[":path"]).replace("/3/device/", "");
    console.log(
      `apple ${JSON.stringify({ signed, topic: headers["apns-topic"], type: headers["apns-push-type"], collapse: headers["apns-collapse-id"], to: token.slice(-4), payload: JSON.parse(body) })}`,
    );
    const gone = token.startsWith("dead");
    stream.respond({ ":status": gone ? 410 : 200 });
    stream.end(gone ? JSON.stringify({ reason: "Unregistered" }) : "");
  });
});
apple.listen(0, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${(apple.address() as NodeNet.AddressInfo).port}`;
  const sender = new Sender({
    key: () => ({ teamId: "TESTTEAM00", keyId: "TESTKEY000", privateKey }),
    hosts: { production: url, sandbox: url },
    log: (line) => console.log(line),
  });
  serve(sender, { fd: 3 });
  console.log("stand-in ready");
});
