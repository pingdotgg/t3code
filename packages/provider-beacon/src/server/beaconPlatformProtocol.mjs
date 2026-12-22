import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import { parse as parseYaml } from "yaml";

export const AUTH = "https://gpt.kpit.com/beacon-cli-auth/api";
// Beacon 2 backend; the 1.x host (kgpt-plugin.ai-apps.kpit.com) was retired on 2026-12-18.
export const API = "https://cli-backend.beacon-kpit.ai/api/v1";
const MAX_BODY = 4 * 1024 * 1024;
const VERSION = "2.0.5";
export class BeaconError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
export function discoveryFailureMessage(error) {
  const messages = {
    account: "Beacon discovery failed: account or cluster entitlement could not be verified.",
    config: "Beacon discovery failed: cluster configuration could not be loaded.",
    allowlist: "Beacon discovery failed: model allowlist could not be verified.",
    "allowlist-auth": "Beacon models request rejected authentication (HTTP 401).",
    "allowlist-denied": "Beacon models request denied access (HTTP 403).",
    "allowlist-missing": "Beacon models endpoint was not found (HTTP 404).",
    "allowlist-http": "Beacon models request failed with an HTTP error.",
    "allowlist-request":
      "Beacon models request failed: network, TLS, redirect, timeout, or invalid JSON response.",
    "allowlist-format": "Beacon models response has an unsupported allowlist format.",
    "allowlist-empty": "Beacon models response contains an empty allowlist.",
    "allowlist-identifiers": "Beacon models allowlist contains unsupported model identifiers.",
    runtime: "Beacon discovery failed: runtime configuration is invalid or unsupported.",
    "runtime-missing": "Beacon runtime configuration is missing or empty.",
    "runtime-size": "Beacon runtime configuration exceeds the supported size limit.",
    "runtime-yaml": "Beacon runtime YAML is invalid or exceeds safe alias limits.",
    "runtime-models": "Beacon runtime configuration must contain a nonempty models array.",
    "runtime-limit": "Beacon runtime configuration exceeds the supported model count.",
    "runtime-fields": "Beacon runtime model fields have unsupported types.",
    gateway: "Beacon discovery failed: gateway origin or URL was rejected.",
    models: "Beacon discovery failed: no unambiguous entitled coding models were found.",
    selection:
      "Beacon discovery failed: the selected model could not be matched unambiguously to the entitled catalog.",
  };
  return error instanceof BeaconError && Object.hasOwn(messages, error.discoveryStage)
    ? messages[error.discoveryStage]
    : "Beacon discovery failed: model discovery could not be completed.";
}
const fail = (message) => {
  throw new BeaconError(message);
};
const identifier = (value) =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/+ -]{0,159}$/.test(value);
const tokenValid = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 16384 &&
  !/[\s\x00-\x1f\x7f]/.test(value);
const pick = (object, keys) =>
  keys.map((key) => object?.[key]).find((value) => typeof value === "string" && value.length > 0);

export async function requestJson(url, options = {}, fetchImpl = fetch, signal) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
        : AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new BeaconError("Beacon HTTP request rejected.", response.status);
    }
    const reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) fail("Beacon response too large.");
        chunks.push(Buffer.from(value));
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof BeaconError) throw error;
    fail("Beacon request failed (network, redirect, cancellation, or invalid response).");
  }
}

export class BeaconClient {
  constructor({ store, fetchImpl = fetch, now = Date.now, signal } = {}) {
    Object.assign(this, { store, fetchImpl, now, signal });
    this.refreshing = undefined;
  }
  async token(rejected) {
    if (this.refreshing) return this.refreshing;
    const credentials = await this.store.load();
    if (rejected && credentials.accessToken !== rejected) return credentials.accessToken;
    if (!rejected && credentials.expiresAt > this.now() + 60000) return credentials.accessToken;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      let result;
      try {
        result = await requestJson(
          `${AUTH}/verifyToken`,
          {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({
              accessToken: credentials.accessToken,
              refreshToken: credentials.refreshToken,
            }),
          },
          this.fetchImpl,
          this.signal,
        );
      } catch (error) {
        if (error.status === 401 || error.status === 403) await this.store.remove();
        throw error;
      }
      if (result?.success === false) {
        await this.store.remove();
        fail("Beacon session expired. Run login again.");
      }
      // A malformed success response is not proof that the refresh credential was revoked.
      if (result?.success !== true || !tokenValid(result.data))
        fail("Beacon returned an invalid refresh response.");
      await this.store.save({
        ...credentials,
        accessToken: result.data,
        expiresAt: this.now() + 600000,
      });
      return result.data;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }
  headers(token) {
    return {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Beacon-CLI-Version": VERSION,
      ...(token ? { Authorization: `Bearer ${token}`, "Cache-Control": "no-cache" } : {}),
    };
  }
  async get(path) {
    const token = await this.token();
    try {
      return await requestJson(
        `${API}/${path}`,
        { headers: this.headers(token) },
        this.fetchImpl,
        this.signal,
      );
    } catch (error) {
      if (error.status !== 401) throw error;
      const fresh = await this.token(token);
      try {
        return await requestJson(
          `${API}/${path}`,
          { headers: this.headers(fresh) },
          this.fetchImpl,
          this.signal,
        );
      } catch (retryError) {
        if (retryError.status === 401 || retryError.status === 403) await this.store.remove();
        throw retryError;
      }
    }
  }
  async account(cluster) {
    if (cluster !== undefined && !identifier(cluster)) fail("Invalid cluster selector.");
    const uc = await this.get(
      `user-clusters?app_type=cli${cluster === undefined ? "" : `&cluster=${encodeURIComponent(cluster)}`}`,
    );
    if (uc.approved === false) fail("Beacon CLI access is not approved.");
    const names = Array.isArray(uc.clusters)
      ? uc.clusters
      : uc.clusters && typeof uc.clusters === "object"
        ? Object.keys(uc.clusters)
        : uc.cluster_name_list;
    if (!Array.isArray(names) || !names.length || names.length > 128 || !names.every(identifier))
      fail("No valid Beacon clusters assigned.");
    if (typeof uc.username !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,159}$/.test(uc.username))
      fail("Invalid Beacon username.");
    return { username: uc.username, clusters: [...new Set(names)], config_data: uc.config_data };
  }
  async discover({ cluster, gatewayOrigin } = {}) {
    let stage = "account";
    try {
      if (cluster !== undefined && !identifier(cluster)) fail("Invalid cluster selector.");
      const uc = await this.account(cluster);
      const unique = uc.clusters;
      cluster ??= unique.includes("ade") ? "ade" : unique.length === 1 ? unique[0] : undefined;
      if (!cluster || !unique.includes(cluster))
        fail("Select an entitled cluster using --cluster.");
      const base = `clusters/${encodeURIComponent(cluster)}`;
      const user = `user=${encodeURIComponent(uc.username)}`;
      stage = "config";
      let yaml = uc.config_data?.[cluster];
      if (typeof yaml !== "string" || !yaml.trim())
        yaml = pick(await this.get(`${base}/config?${user}`), [
          "config",
          "configYaml",
          "yaml",
          "content",
        ]);
      stage = "allowlist";
      let allow;
      let useConfigAllowlist = false;
      try {
        allow = await this.get(`${base}/models?${user}`);
      } catch (error) {
        // The verified Beacon client uses entitled cluster YAML when models lookup is absent.
        if (error instanceof BeaconError && error.status === 404) useConfigAllowlist = true;
        else {
          stage =
            error instanceof BeaconError
              ? error.status === 401
                ? "allowlist-auth"
                : error.status === 403
                  ? "allowlist-denied"
                  : Number.isInteger(error.status)
                    ? "allowlist-http"
                    : "allowlist-request"
              : "allowlist-request";
          throw new Error("Models request failed", { cause: error });
        }
      }
      const allowed = allow?.models ?? allow?.allowedModels;
      if (!useConfigAllowlist) {
        stage = "allowlist-format";
        if (!Array.isArray(allowed)) fail("Beacon returned an unsupported model allowlist.");
        stage = "allowlist-empty";
        if (!allowed.length) fail("Beacon returned an empty model allowlist.");
        stage = "allowlist-identifiers";
        if (!allowed.every(identifier)) fail("Beacon returned invalid model identifiers.");
      }
      stage = "runtime-missing";
      if (typeof yaml !== "string" || !yaml.trim()) fail("Missing runtime config.");
      stage = "runtime-size";
      if (Buffer.byteLength(yaml) > MAX_BODY) fail("Oversized runtime config.");
      stage = "runtime-yaml";
      let config;
      try {
        const parseable = yaml.replace(
          /\{\{\s*api[_-]?key\s*\}\}|\$\{\s*api[_-]?key\s*\}|<\s*api[_-]?key\s*>/gi,
          "YOUR_API_KEY",
        );
        config = parseYaml(parseable, { maxAliasCount: 100, merge: true });
      } catch {
        fail("Invalid Beacon runtime YAML.");
      }
      stage = "runtime-models";
      if (!Array.isArray(config?.models) || !config.models.length) fail("No runtime models.");
      stage = "runtime-limit";
      if (config.models.length > 1000) fail("Too many runtime models.");
      const models = [];
      for (const model of config.models) {
        stage = "runtime-fields";
        if (
          !model ||
          typeof model !== "object" ||
          Array.isArray(model) ||
          [
            model.name,
            model.model,
            model.apiBase,
            model.apiKey,
            config.defaults?.apiBase,
            config.defaults?.apiKey,
          ].some((value) => value !== undefined && value !== null && typeof value !== "string") ||
          (model.capabilities !== undefined &&
            model.capabilities !== null &&
            (!Array.isArray(model.capabilities) ||
              !model.capabilities.every((value) => typeof value === "string"))) ||
          (model.defaultCompletionOptions !== undefined &&
            model.defaultCompletionOptions !== null &&
            (typeof model.defaultCompletionOptions !== "object" ||
              Array.isArray(model.defaultCompletionOptions)))
        )
          fail("Invalid runtime model fields.");
        const name = model.name?.trim() || model.model?.trim();
        const id = model.model?.trim() || name;
        if (
          !identifier(name) ||
          !identifier(id) ||
          ["kgpt-reasoning-text", "kgpt-text-embedding"].some(
            (hidden) => hidden === name || hidden === id,
          )
        )
          continue;
        if (!useConfigAllowlist && !allowed.includes(name) && !allowed.includes(id)) continue;
        stage = "gateway";
        const apiBase = gatewayUrl(model.apiBase || config.defaults?.apiBase, gatewayOrigin);
        stage = "runtime";
        const key = model.apiKey || config.defaults?.apiKey;
        const completion = model.defaultCompletionOptions ?? {};
        models.push({
          name,
          id,
          apiBase,
          key,
          context: completion.contextLength || model.contextLength,
          maxTokens: completion.maxTokens,
          toolUse: model.capabilities?.includes("tool_use") === true,
          imageInput: model.capabilities?.includes("image_input") === true,
        });
      }
      stage = "models";
      if (!models.length || new Set(models.map((model) => model.id)).size !== models.length)
        fail("No unambiguous entitled chat models.");
      return { cluster, models, base, user };
    } catch (error) {
      const status =
        error instanceof BeaconError
          ? error.status
          : error?.cause instanceof BeaconError
            ? error.cause.status
            : undefined;
      const safe = new BeaconError("Beacon model discovery failed.", status);
      safe.discoveryStage = stage;
      throw safe;
    }
  }
  async selected(options) {
    const runtime = await this.discover(options);
    let matches = runtime.models.filter(
      (model) => model.id === options.model || model.name === options.model,
    );
    // Managed catalogs may publish a native ID distinct from the discovery ID.
    if (!matches.length && options.modelName) {
      matches = runtime.models.filter((model) => model.name === options.modelName);
    }
    if (!options.model || matches.length !== 1) {
      const error = new BeaconError("Select one discovered model using --model.");
      error.discoveryStage = "selection";
      throw error;
    }
    const model = { ...matches[0] };
    if (
      typeof model.key !== "string" ||
      /\{\{|\$\{|<\s*api|YOUR_API_KEY|placeholder|changeme|replace_me/i.test(model.key)
    ) {
      const key = await this.get(`${runtime.base}/api-key?${runtime.user}&app_type=cli`);
      model.key = pick(key, ["encrypted_llm_key", "encryptedLlmKey", "apiKey", "key", "token"]);
    }
    if (!tokenValid(model.key)) fail("Beacon returned no valid gateway key.");
    return model;
  }
  async probe(model) {
    const result = await requestJson(
      `${model.apiBase}/chat/completions`,
      {
        method: "POST",
        headers: this.headers(model.key),
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: "user", content: "Reply with OK only." }],
          max_tokens: 8,
          stream: false,
        }),
      },
      this.fetchImpl,
      this.signal,
    );
    if (
      !Array.isArray(result?.choices) ||
      typeof result.choices[0]?.message?.content !== "string" ||
      !result.choices[0].message.content.trim()
    )
      fail("Gateway did not return a chat completion.");
  }
}

export function gatewayUrl(value, explicitOrigin) {
  // URL normalizes encoded dot segments before pathname validation.
  if (typeof value !== "string" || /%|\\/.test(value)) fail("Unsafe gateway path.");
  let url;
  let explicit;
  try {
    url = new URL(value);
    if (explicitOrigin) explicit = new URL(explicitOrigin);
  } catch {
    fail("Invalid discovered gateway URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443")
  )
    fail("Unsafe discovered gateway URL.");
  if (
    explicit &&
    (explicit.protocol !== "https:" ||
      explicit.origin !== explicitOrigin ||
      explicit.origin !== url.origin)
  )
    fail("--gateway-origin must exactly match the discovered HTTPS origin.");
  if (
    !explicit &&
    !(url.hostname === "ai-apps.kpit.com" || url.hostname.endsWith(".ai-apps.kpit.com"))
  )
    fail("Gateway origin requires explicit approval using --gateway-origin.");
  if (/%|\\|\/\.\.?($|\/)/.test(url.pathname)) fail("Unsafe gateway path.");
  const base = url.href.replace(/\/$/, "");
  return /\/v1$/.test(base) ? base : `${base}/v1`;
}

export function callbackGate({ state, host, now = Date.now, expiresAt }) {
  let used = false;
  return (request) => {
    if (used || now() >= expiresAt) return { status: 410 };
    if (
      request.method !== "GET" ||
      request.headers.host !== host ||
      typeof request.url !== "string" ||
      request.url.length > 48000 ||
      !request.url.startsWith("/")
    )
      return { status: 400 };
    let url;
    try {
      const marker = request.url.search(/%3f/i);
      let raw = request.url;
      if (marker >= 0) {
        const suffix = request.url.slice(marker + 3);
        const separator = suffix.indexOf("?");
        raw = `${request.url.slice(0, marker)}?${decodeURIComponent(separator < 0 ? suffix : suffix.slice(0, separator))}${separator < 0 ? "" : `&${suffix.slice(separator + 1)}`}`;
      }
      url = new URL(raw, `http://${host}`);
    } catch {
      return { status: 400 };
    }
    if (url.origin !== `http://${host}` || url.pathname !== "/auth/callback" || url.hash)
      return { status: 400 };
    const allowed = new Set(["state", "token", "accessToken", "refreshToken", "userinfo", "error"]);
    for (const key of url.searchParams.keys())
      if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return { status: 400 };
    const incoming = url.searchParams.get("state") ?? "";
    // Compare byte lengths too: hostile Unicode input must not throw in the HTTP handler.
    if (
      Buffer.byteLength(incoming) !== Buffer.byteLength(state) ||
      !NodeCrypto.timingSafeEqual(Buffer.from(incoming), Buffer.from(state))
    )
      return { status: 400 };
    used = true;
    if (url.searchParams.has("error"))
      return { status: 400, error: new BeaconError("Beacon authentication failed.") };
    const token = url.searchParams.get("token");
    const alias = url.searchParams.get("accessToken");
    if (token !== null && alias !== null && token !== alias)
      return { status: 400, error: new BeaconError("Ambiguous authentication callback.") };
    const accessToken = token ?? alias;
    const refreshToken = url.searchParams.get("refreshToken");
    if (!tokenValid(accessToken) || !tokenValid(refreshToken))
      return { status: 400, error: new BeaconError("Invalid authentication callback.") };
    return { status: 200, credentials: { accessToken, refreshToken, expiresAt: now() + 600000 } };
  };
}

export function openCodeConfig(model) {
  const bounded = (value) => Number.isInteger(value) && value > 0 && value <= 2000000;
  const metadata = { name: model.name, toolcall: model.toolUse, attachment: model.imageInput };
  if (bounded(model.context) && bounded(model.maxTokens) && model.maxTokens <= model.context) {
    metadata.limit = { context: model.context, output: model.maxTokens };
  }
  return {
    enabled_providers: ["beacon"],
    model: `beacon/${model.id}`,
    small_model: `beacon/${model.id}`,
    provider: {
      beacon: {
        npm: "@ai-sdk/openai-compatible",
        name: "Beacon",
        options: { baseURL: model.apiBase, apiKey: model.key },
        models: { [model.id]: metadata },
      },
    },
  };
}

export async function gatewayRelay(model, { fetchImpl = fetch, signal } = {}) {
  const key = NodeCrypto.randomBytes(32).toString("hex");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const server = NodeHttp.createServer(
    { maxHeaderSize: 16000, requestTimeout: 30000, headersTimeout: 10000 },
    async (request, response) => {
      const requestController = new AbortController();
      // Register before fetching: a disconnected child must cancel even while awaiting headers.
      const closed = () => requestController.abort();
      response.once("close", closed);
      request.once("aborted", closed);
      const reject = (status = 502) => {
        if (response.destroyed) return;
        response.writeHead(status, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          Connection: "close",
        });
        response.end("Beacon gateway request failed.");
      };
      let reader;
      try {
        if (
          request.headers.host !== `127.0.0.1:${server.address().port}` ||
          request.method !== "POST" ||
          request.url !== "/v1/chat/completions"
        ) {
          reject(400);
          return;
        }
        if (request.headers.authorization !== `Bearer ${key}`) {
          reject(401);
          return;
        }
        let size = 0;
        const chunks = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > MAX_BODY) fail("Gateway request too large.");
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body?.model !== model.id) {
          reject(403);
          return;
        }
        const upstream = await fetchImpl(`${model.apiBase}/chat/completions`, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${model.key}`,
            "X-Beacon-CLI-Version": VERSION,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([
            controller.signal,
            requestController.signal,
            AbortSignal.timeout(300000),
          ]),
        });
        if (!upstream.ok) {
          void upstream.body?.cancel().catch(() => {});
          reject([401, 403, 429].includes(upstream.status) ? upstream.status : 502);
          return;
        }
        reader = upstream.body.getReader();
        if (response.destroyed) return;
        response.writeHead(200, {
          "Content-Type": body.stream ? "text/event-stream" : "application/json",
          "Cache-Control": "no-store",
        });
        let bytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 32 * MAX_BODY) fail("Gateway response too large.");
          if (response.destroyed) break;
          if (!response.write(value)) {
            await new Promise((resolve) => {
              const ready = () => {
                response.removeListener("drain", ready);
                response.removeListener("close", ready);
                resolve();
              };
              response.once("drain", ready);
              response.once("close", ready);
            });
          }
          if (response.destroyed) break;
        }
        response.end();
      } catch {
        if (response.headersSent) response.destroy();
        else reject();
      } finally {
        requestController.abort();
        response.removeListener("close", closed);
        request.removeListener("aborted", closed);
        void reader?.cancel().catch(() => {});
      }
    },
  );
  server.maxConnections = 8;
  let address;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    address = server.address();
    if (!address || typeof address === "string") fail("No loopback address.");
  } catch {
    controller.abort();
    signal?.removeEventListener("abort", abort);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    fail("Cannot start guarded loopback gateway.");
  }
  return {
    apiBase: `http://127.0.0.1:${address.port}/v1`,
    key,
    async close() {
      controller.abort();
      signal?.removeEventListener("abort", abort);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
