import * as NodeNet from "node:net";

const modelLimit = 1024;
const idPattern = /^[a-z0-9][a-z0-9-]{0,47}$/;
const envPattern = /^[A-Z][A-Z0-9_]{0,95}$/;

export function localBaseUrl(input) {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const localV4 =
    NodeNet.isIP(host) === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !(localV4 || host === "::1" || host === "localhost") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use an HTTP(S) URL on loopback or a private IPv4 address.");
  }
  return url.href.replace(/\/+$/, "");
}

export function readRegistry(config) {
  if (!Array.isArray(config.servers) || config.servers.length > 32) {
    throw new Error("Configure up to 32 inference servers.");
  }
  const servers = new Map();
  for (const entry of config.servers) {
    const { id, name = id, apiKeyEnv, fallback, concurrency = 1, lowReasoning = false } = entry;
    if (
      typeof id !== "string" ||
      !idPattern.test(id) ||
      servers.has(id) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 120 ||
      (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !envPattern.test(apiKeyEnv))) ||
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 32 ||
      typeof lowReasoning !== "boolean"
    ) {
      throw new Error("Invalid inference server configuration.");
    }
    servers.set(id, {
      id,
      name,
      baseUrl: localBaseUrl(entry.baseUrl),
      apiKeyEnv,
      fallback,
      concurrency,
      lowReasoning,
    });
  }
  for (const server of servers.values()) {
    if (
      server.fallback !== undefined &&
      (server.fallback === server.id || !servers.has(server.fallback))
    ) {
      throw new Error(`Invalid fallback for ${server.id}.`);
    }
  }
  return servers;
}

export function serverHeaders(server) {
  const key = server.apiKeyEnv && process.env[server.apiKeyEnv];
  if (server.apiKeyEnv && !key) {
    throw new Error(`Missing credential environment variable ${server.apiKeyEnv}.`);
  }
  return key ? { authorization: `Bearer ${key}` } : {};
}

export async function modelCatalog(server, signal = AbortSignal.timeout(2000)) {
  const response = await fetch(`${server.baseUrl}/models`, {
    headers: serverHeaders(server),
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Model catalog returned HTTP ${response.status}.`);
  }
  const body = await boundedJson(response.body, 1024 * 1024);
  if (!Array.isArray(body?.data) || body.data.length > modelLimit) {
    throw new Error("Expected an OpenAI-compatible model catalog.");
  }
  return body.data.filter(
    (model) => typeof model?.id === "string" && model.id.length > 0 && model.id.length <= 256,
  );
}

export async function boundedJson(body, limit) {
  if (!body) throw new Error("Missing request or response body.");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("JSON body exceeds its size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function discoverModels(urls, existing) {
  if (urls.length > 32) throw new Error("Supply up to 32 candidate URLs.");
  const candidates = [...new Set(urls.map(localBaseUrl))];
  const results = await Promise.allSettled(
    candidates.map(async (baseUrl) => {
      const models = await modelCatalog({ ...existing, baseUrl });
      return { baseUrl, models: models.map(({ id }) => id) };
    }),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}
