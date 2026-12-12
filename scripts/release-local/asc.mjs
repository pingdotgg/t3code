// Minimal App Store Connect API client: node asc.mjs <METHOD> <path> [json-body or - for stdin]
// Reads AuthKey_<id>.p8 and asc-issuer-id from $SLOP3_RELEASE_SECRETS (default ~/.config/slop3-release).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
const dir =
  (process.env.SLOP3_RELEASE_SECRETS ?? `${NodeOS.homedir()}/.config/slop3-release`) + "/";
const kid = process.env.ASC_KEY_ID ?? "KRNGV62AA5";
const iss = NodeFS.readFileSync(dir + "asc-issuer-id", "utf8").trim();
const key = NodeCrypto.createPrivateKey(NodeFS.readFileSync(`${dir}AuthKey_${kid}.p8`));
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const h =
  b({ alg: "ES256", kid, typ: "JWT" }) +
  "." +
  b({ iss, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" });
const jwt =
  h +
  "." +
  NodeCrypto.sign("sha256", Buffer.from(h), { key, dsaEncoding: "ieee-p1363" }).toString(
    "base64url",
  );
const [method = "GET", path, body] = process.argv.slice(2);
const res = await fetch("https://api.appstoreconnect.apple.com" + path, {
  method,
  headers: { authorization: "Bearer " + jwt, "content-type": "application/json" },
  body: body === "-" ? NodeFS.readFileSync(0, "utf8") : body,
});
const text = await res.text();
process.stdout.write(text + "\n");
if (!res.ok) process.exit(1);
