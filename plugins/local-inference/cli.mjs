import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { createInferenceGateway } from "./gateway.mjs";
import { providerConfig } from "./provider-config.mjs";
import { discoverModels, modelCatalog, readRegistry } from "./registry.mjs";

const [command, file, id, ...args] = process.argv.slice(2);
const defaultCandidates = [11434, 1234, 8080, 8000].map((port) => `http://127.0.0.1:${port}/v1`);
const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function save(config) {
  readRegistry(config);
  const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await NodeFSP.rename(temp, file);
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}

async function main() {
  if (!file || !["serve", "setup", "repair", "status", "discover", "link"].includes(command)) {
    throw new Error(
      "Usage: node cli.mjs <serve|setup|repair|status|discover|link> <config.json> [server-id] [candidate-v1-url ...]",
    );
  }
  const config = await NodeFSP.readFile(file, "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT" && ["setup", "discover"].includes(command))
        return { servers: [] };
      throw error;
    });
  const servers = readRegistry(config);
  const port = config.port ?? 4049;
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid gateway port.");
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = process.env.T3_LOCAL_INFERENCE_TOKEN;
  if (command === "serve") {
    const gateway = createInferenceGateway(config, { token });
    gateway.on("error", (error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
    gateway.listen(port, "127.0.0.1", () => print({ baseUrl }));
    return;
  }
  if (command === "status") {
    const result = await fetch(`${baseUrl}/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!result.ok) throw new Error(`Gateway status request returned HTTP ${result.status}.`);
    print(await result.json());
    return;
  }
  const old = servers.get(id);
  if (command === "link") {
    if (!old) throw new Error("Select an existing inference server.");
    const models = await modelCatalog(old);
    if (!models.length) throw new Error("The inference server returned no models.");
    print(providerConfig(args[0], { ...old, models, baseUrl: `${baseUrl}/${id}/v1` }));
    return;
  }
  if (command === "repair" && !old) throw new Error("Select an existing server to repair.");
  if (command === "setup" && old)
    throw new Error("This server ID already exists. Use repair to update its URL.");
  if (command !== "discover" && !id) throw new Error("Supply a server ID.");
  // Only an explicitly selected, operator-supplied URL may receive an existing API key.
  if (command === "repair" && old.apiKeyEnv && args.length !== 1) {
    throw new Error("Supply one verified candidate URL when repairing a server with credentials.");
  }
  const candidates = await discoverModels(
    args.length ? args : defaultCandidates,
    command === "repair" ? old : undefined,
  );
  if (command === "discover") {
    print(candidates);
    return;
  }
  if (candidates.length !== 1 || candidates[0].models.length === 0) {
    throw new Error(`Choose one URL with served models. Found: ${JSON.stringify(candidates)}`);
  }
  const candidate = candidates[0];
  const entry = {
    ...config.servers.find((server) => server.id === id),
    id,
    baseUrl: candidate.baseUrl,
  };
  await save({
    ...config,
    servers:
      command === "repair"
        ? config.servers.map((server) => (server.id === id ? entry : server))
        : [...config.servers, entry],
  });
  print({
    ...candidate,
    gateway: `${baseUrl}/${id}/v1`,
    background: `${baseUrl}/${id}/background/v1`,
  });
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
