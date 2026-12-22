#!/usr/bin/env node
// ssh -o ProxyCommand="node t3-cloud-ssh.mjs https://<your cloud> %h" user@<machine>
// Carries SSH over the gateway. Asks for the pairing code once, then keeps a session in ~/.config/t3-cloud (readable only by you).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
const [hub, box] = process.argv.slice(2),
  file = path.join(os.homedir(), ".config/t3-cloud", `${new URL(hub).host}.session`);
let bearer =
  process.env.T3_CLOUD_SESSION ??
  (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null);
if (!bearer) {
  const tty = fs.openSync("/dev/tty", "r+"),
    rl = readline.createInterface({
      input: fs.createReadStream(null, { fd: tty, autoClose: false }),
      output: fs.createWriteStream(null, { fd: tty, autoClose: false }),
    }),
    code = (await rl.question("T3 Cloud pairing code: ")).trim();
  rl.close();
  const r = await fetch(`${hub}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: code,
    }),
  });
  if (!r.ok) {
    console.error("That code was not accepted.");
    process.exit(1);
  }
  bearer = (await r.json()).access_token;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, bearer, { mode: 0o600 });
}
const t = await fetch(`${hub}/api/auth/websocket-ticket/rpc`, {
  method: "POST",
  headers: { authorization: `Bearer ${bearer}` },
});
if (!t.ok) {
  console.error(`Signed out. Delete ${file} and try again.`);
  process.exit(1);
}
const ws = new WebSocket(
  `${hub.replace("http", "ws")}/ssh?box=${encodeURIComponent(box)}&wsTicket=${(await t.json()).ticket}`,
);
ws.binaryType = "arraybuffer";
ws.onopen = () => {
  process.stdin.on("data", (d) => ws.send(d));
  process.stdin.on("end", () => ws.close());
};
ws.onmessage = ({ data }) => process.stdout.write(Buffer.from(data));
ws.onerror = () => {
  console.error(`Could not reach ${box}. It may be asleep: open the dashboard and wake it.`);
  process.exit(1);
};
ws.onclose = () => process.exit(0);
