// Cutover steps: README, "Moving from the Worker relay". Re-importing is safe.
//   T3CODE_SPACETIME_URL=wss://<host> node migrate-from-worker.ts import \
//     worker-export.json [--dry-run] [--finish]
//   node migrate-from-worker.ts cleanup-tunnels worker-export.json [--dry-run]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { DbConnection } from "./bindings/index.ts";

interface WorkerExport {
  links: { user_id: string; environment_public_key: string; managed_tunnels_enabled: boolean }[];
  phones: {
    user_id: string;
    device_id: string;
    platform: string;
    push_token: string | null;
    bundle_id: string | null;
    aps_environment: string | null;
    label: string;
    app_version: string | null;
    ios_major_version: number | null;
    preferences_json: { notificationsEnabled?: boolean; liveActivitiesEnabled?: boolean } | null;
  }[];
  tunnel_limits: { user_id: string; max_tunnels: number }[];
  tunnels: { tunnel_id: string | null; dns_record_id: string | null; tunnel_name: string }[];
}

const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith("--")));
const [command, file] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (!file || (command !== "import" && command !== "cleanup-tunnels")) {
  console.error(
    "usage: node migrate-from-worker.ts import|cleanup-tunnels <export.json> [--dry-run] [--finish]",
  );
  process.exit(2);
}
const dryRun = flags.has("--dry-run");
const data = JSON.parse(NodeFS.readFileSync(file, "utf8")) as WorkerExport;
// No default: a developer's local server on :3000 would take the import and
// report it finished while production stays empty.
const target = {
  url: process.env.T3CODE_SPACETIME_URL,
  database: process.env.T3CODE_SPACETIME_DATABASE ?? "t3-relay",
};

// A machine key as the relay stored it (SPKI PEM) to the raw key the module
// matches claims against.
const rawPublicKeyHex = (pem: string) => {
  const { x } = NodeCrypto.createPublicKey(pem.replace(/\\n/g, "\n")).export({ format: "jwk" });
  return Buffer.from(x!, "base64url").toString("hex");
};

async function importUsers() {
  const unreadable: string[] = [];
  const links = data.links.flatMap((link) => {
    try {
      const publicKey = rawPublicKeyHex(link.environment_public_key);
      return [{ publicKey, subject: link.user_id, remote: link.managed_tunnels_enabled }];
    } catch {
      unreadable.push(link.user_id);
      return [];
    }
  });
  const phones = data.phones.map((phone) => ({
    subject: phone.user_id,
    deviceId: phone.device_id,
    platform: phone.platform,
    // A user who turned notifications off gets none here either.
    pushToken:
      phone.preferences_json?.notificationsEnabled === false ? "" : (phone.push_token ?? ""),
    bundleId: phone.bundle_id ?? "",
    apsEnvironment: phone.aps_environment ?? "",
    label: phone.label,
    liveActivitiesEnabled: phone.preferences_json?.liveActivitiesEnabled ?? true,
    appVersion: phone.app_version ?? "",
    osVersion: phone.platform === "ios" ? String(phone.ios_major_version ?? "") : "",
  }));
  const tunnelLimits = data.tunnel_limits.map((limit) => ({
    subject: limit.user_id,
    maxTunnels: limit.max_tunnels,
  }));
  const accounts = new Set([...links, ...phones].map((row) => row.subject));
  console.log(
    `${links.length} links from ${new Set(links.map((l) => l.publicKey)).size} machines, ` +
      `${accounts.size} accounts, ${phones.length} phones ` +
      `(${phones.filter((p) => !p.pushToken).length} without alerts), ` +
      `${tunnelLimits.length} tunnel caps, ${unreadable.length} unreadable keys`,
  );
  if (unreadable.length) console.log(`unreadable keys for: ${unreadable.join(", ")}`);
  const { url, database } = target;
  if (!url) {
    console.error("Set T3CODE_SPACETIME_URL to the module's server, e.g. wss://<host>.");
    process.exit(2);
  }
  console.log(`target: database ${database} on ${url}`);
  if (dryRun) return;

  const tokenFile = `${file}.importer-token`;
  const conn = await new Promise<DbConnection>((resolve, reject) => {
    DbConnection.builder()
      .withUri(url)
      .withDatabaseName(database)
      .withToken(NodeFS.existsSync(tokenFile) ? NodeFS.readFileSync(tokenFile, "utf8") : undefined)
      .onConnect((conn, _identity, token) => {
        NodeFS.writeFileSync(tokenFile, token, { mode: 0o600 });
        resolve(conn);
      })
      .onConnectError((_ctx, error) => reject(error))
      .build();
  });
  const identity = conn.identity!.toHexString();
  console.log(`importing as ${identity}`);
  const batch = 200;
  try {
    for (let i = 0; i < Math.max(links.length, phones.length, tunnelLimits.length); i += batch) {
      await conn.reducers.importLegacy({
        links: links.slice(i, i + batch),
        phones: phones.slice(i, i + batch),
        tunnelLimits: tunnelLimits.slice(i, i + batch),
        finished: false,
      });
    }
    if (flags.has("--finish")) {
      await conn.reducers.importLegacy({ links: [], phones: [], tunnelLimits: [], finished: true });
      console.log("finished: machines can claim their links now");
    }
  } catch (error) {
    if (String(error).includes("not the migration importer")) {
      console.error(`Set MIGRATION_IMPORTER=${identity} on the module, then run this again.`);
      process.exit(1);
    }
    throw error;
  }
  conn.disconnect();
}

// The Worker made its tunnels and DNS records at runtime, so retiring its stack
// leaves them behind. Only the ids it recorded are deleted: the module names its
// own tunnels with the same prefix, so matching by name could take live ones.
async function cleanupTunnels() {
  const {
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_ZONE_ID: zone,
  } = process.env;
  if (!token || !account || !zone) {
    console.error("set CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ZONE_ID");
    process.exit(2);
  }
  const api = "https://api.cloudflare.com/client/v4";
  // Already deleted (404) is fine.
  const cf = async (method: string, path: string) => {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status !== 404 && !res.ok) {
      throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    }
  };
  const tunnels = new Map<string, string>();
  for (const row of data.tunnels) if (row.tunnel_id) tunnels.set(row.tunnel_id, row.tunnel_name);
  const records = data.tunnels.flatMap((row) => (row.dns_record_id ? [row.dns_record_id] : []));
  console.log(`${tunnels.size} tunnels and ${records.length} DNS records to delete`);
  if (dryRun) {
    for (const name of tunnels.values()) console.log(`  ${name}`);
    return;
  }
  for (const id of tunnels.keys()) {
    // Cloudflare refuses to delete a tunnel that still has connections.
    await cf("DELETE", `/accounts/${account}/cfd_tunnel/${id}/connections`);
    await cf("DELETE", `/accounts/${account}/cfd_tunnel/${id}`);
  }
  for (const id of records) await cf("DELETE", `/zones/${zone}/dns_records/${id}`);
  console.log("deleted");
}

await (command === "import" ? importUsers() : cleanupTunnels());
process.exit(0);
