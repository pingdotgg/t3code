import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";

import { boundedJson, modelCatalog, readRegistry, serverHeaders } from "./registry.mjs";

class GatewayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function admission(concurrency) {
  let active = 0;
  const queue = [];
  function release() {
    const next = queue.shift();
    if (next) next();
    else active--;
  }
  return {
    status: () => ({ active, queued: queue.length }),
    async enter(signal) {
      signal.throwIfAborted();
      if (active < concurrency) {
        active++;
        return release;
      }
      if (queue.length >= 64) throw new GatewayError(429, "Inference queue is full.");
      return new Promise((resolve, reject) => {
        const grant = () => {
          signal.removeEventListener("abort", cancel);
          resolve(release);
        };
        const cancel = () => {
          queue.splice(queue.indexOf(grant), 1);
          reject(signal.reason);
        };
        queue.push(grant);
        signal.addEventListener("abort", cancel, { once: true });
      });
    },
  };
}

const unavailable = new Set([502, 503, 504]);
const upstreamUnavailableCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function requestError(response, error, signal) {
  if (response.destroyed) return;
  const status = error.status ?? (signal.aborted ? 504 : 500);
  const message = error.status
    ? error.message
    : status === 504
      ? "Inference deadline expired."
      : "The gateway could not complete the request.";
  if (!response.headersSent) return sendJson(response, status, { error: { message } });
  if (response.getHeader("content-type").startsWith("text/event-stream")) {
    response.end(`\n\ndata: ${JSON.stringify({ error: { message } })}\n\n`);
  } else {
    response.destroy();
  }
}

function responseObserver(record) {
  let tail = "";
  let line = "";
  let usage;
  let outputCharacters = 0;

  function observe(value) {
    usage = value.usage ?? value.response?.usage ?? usage;
    const text =
      value.delta && typeof value.delta === "string"
        ? value.delta
        : (value.choices
            ?.map((choice) => choice.delta?.content ?? choice.message?.content ?? "")
            .join("") ?? "");
    outputCharacters += text.length;
    if (outputCharacters > 1024 * 1024) return false;
    tail = (tail + text).slice(-1536);
    for (const size of [32, 64, 128, 256, 512]) {
      if (tail.length >= size * 3 && tail.slice(-size).repeat(3) === tail.slice(-size * 3)) {
        return false;
      }
    }
    return true;
  }

  return {
    json: observe,
    stream(chunk, final = false) {
      line += chunk;
      let newline = line.indexOf("\n");
      while (newline >= 0) {
        const field = line.slice(0, newline).trimEnd();
        line = line.slice(newline + 1);
        if (field.startsWith("data:") && !parse(field.slice(5).trim())) return false;
        newline = line.indexOf("\n");
      }
      if (line.length > 1024 * 1024) return false;
      return !final || !line.startsWith("data:") || parse(line.slice(5).trim());
    },
    finish() {
      const input = usage?.prompt_tokens ?? usage?.input_tokens;
      const output = usage?.completion_tokens ?? usage?.output_tokens;
      const cached =
        usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens;
      for (const [key, value] of [
        ["inputTokens", input],
        ["outputTokens", output],
        ["cachedTokens", cached],
      ]) {
        if (Number.isSafeInteger(value) && value >= 0) record[key] = value;
      }
    },
  };

  function parse(text) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return true;
    }
    return value === null || typeof value !== "object" || observe(value);
  }
}

async function relay(upstream, response, observer, signal) {
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  if (!contentType.startsWith("text/event-stream")) {
    const body = await boundedJson(upstream.body, 4 * 1024 * 1024);
    if (!observer.json(body ?? {}))
      throw new GatewayError(502, "Inference watchdog stopped repetitive or excessive output.");
    return sendJson(response, upstream.status, body);
  }
  response.setHeader("content-type", contentType);
  const decoder = new TextDecoder();
  for await (const chunk of upstream.body) {
    if (!observer.stream(decoder.decode(chunk, { stream: true }))) {
      throw new GatewayError(502, "Inference watchdog stopped repetitive or excessive output.");
    }
    if (!response.write(chunk)) await NodeEvents.once(response, "drain", { signal });
  }
  if (!observer.stream(decoder.decode(), true)) {
    throw new GatewayError(502, "Inference watchdog stopped repetitive or excessive output.");
  }
  response.end();
}

export function createInferenceGateway(config, { token, deadlineMs = 120_000 } = {}) {
  if (typeof token !== "string" || token.length < 16) {
    throw new Error("Set a gateway token of at least 16 characters.");
  }
  const authorization = Buffer.from(`Bearer ${token}`);
  const servers = readRegistry(config);
  const queues = new Map(
    [...servers.values()].map(({ id, concurrency }) => [id, admission(concurrency)]),
  );
  const usage = [];

  async function upstream(server, operation, payload, signal) {
    const release = await queues.get(server.id).enter(signal);
    try {
      const headers = { ...serverHeaders(server), "content-type": "application/json" };
      const response = await fetch(`${server.baseUrl}/${operation}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal,
      }).catch((error) => {
        if (upstreamUnavailableCodes.has(error.cause?.code)) return null;
        throw error;
      });
      if (response && !unavailable.has(response.status)) return { response, release };
      await response?.body?.cancel();
      release();
      return null;
    } catch (error) {
      release();
      throw error;
    }
  }

  const server = NodeHttp.createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    async (request, response) => {
      const supplied = Buffer.from(request.headers.authorization ?? "");
      if (
        supplied.length !== authorization.length ||
        !NodeCrypto.timingSafeEqual(supplied, authorization)
      ) {
        return sendJson(response, 401, { error: { message: "Unauthorized." } });
      }
      if (request.method === "GET" && request.url === "/status") {
        const compute = [...servers.keys()].map((id) => {
          const recent = usage.filter((record) => record.server === id);
          const reports = recent.filter((record) => record.cachedTokens !== undefined);
          return {
            id,
            requests: recent.length,
            inputTokens: recent.reduce((total, record) => total + (record.inputTokens ?? 0), 0),
            outputTokens: recent.reduce((total, record) => total + (record.outputTokens ?? 0), 0),
            cache:
              reports.length === 0
                ? { reporting: false }
                : {
                    reporting: true,
                    reports: reports.length,
                    cachedTokens: reports.reduce((total, record) => total + record.cachedTokens, 0),
                  },
          };
        });
        return sendJson(response, 200, {
          servers: [...servers.values()].map(({ id, name, baseUrl }) => ({
            id,
            name,
            baseUrl,
            ...queues.get(id).status(),
          })),
          compute,
          recentRequests: usage,
        });
      }
      const match =
        /^\/([a-z0-9-]+)(\/background)?\/v1\/(models|chat\/completions|responses)$/.exec(
          request.url,
        );
      const target = match && servers.get(match[1]);
      if (!target)
        return sendJson(response, 404, { error: { message: "Unknown inference route." } });

      const client = new AbortController();
      response.once("close", () => client.abort());
      const signal = AbortSignal.any([client.signal, AbortSignal.timeout(deadlineMs)]);
      const background = match[2] !== undefined;
      const operation = match[3];
      let record;
      let connection;
      let observer;
      try {
        if (request.method === "GET" && operation === "models") {
          const models = await modelCatalog(target, signal).catch(() => {
            throw new GatewayError(502, "Could not read the local model catalog.");
          });
          return sendJson(response, 200, {
            object: "list",
            data: models.map((model) => ({ ...model, owned_by: target.name })),
          });
        }
        if (request.method !== "POST" || operation === "models") {
          throw new GatewayError(405, "Unsupported method.");
        }
        const body = await boundedJson(request, 2 * 1024 * 1024).catch(() => {
          throw new GatewayError(400, "Expected a JSON body within 2 MiB.");
        });
        if (!body || typeof body.model !== "string" || !body.model || body.model.length > 256) {
          throw new GatewayError(400, "Select a model.");
        }
        const startedAt = Date.now();
        record = { server: target.id, model: body.model, startedAt };
        observer = responseObserver(record);
        if (background && operation !== "chat/completions") {
          throw new GatewayError(405, "Background writing uses chat completions.");
        }
        const payloadFor = (endpoint) => ({
          ...body,
          ...(background && endpoint.lowReasoning && body.reasoning_effort === undefined
            ? { reasoning_effort: "low" }
            : {}),
        });
        connection = await upstream(target, operation, payloadFor(target), signal);
        if (!connection && target.fallback) {
          const fallback = servers.get(target.fallback);
          record.fallbackFrom = target.id;
          record.server = fallback.id;
          connection = await upstream(fallback, operation, payloadFor(fallback), signal);
        }
        if (!connection) throw new GatewayError(503, "The local inference server is unavailable.");
        await relay(connection.response, response, observer, signal);
        record.status = connection.response.status;
      } catch (error) {
        if (record) record.status = error.status ?? (signal.aborted ? 504 : 500);
        requestError(response, error, signal);
      } finally {
        connection?.release();
        if (record) {
          observer?.finish();
          usage.unshift({ ...record, durationMs: Date.now() - record.startedAt });
          if (usage.length > 100) usage.pop();
        }
      }
    },
  );
  return server;
}
