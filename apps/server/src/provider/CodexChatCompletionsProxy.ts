// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-fetch -- Native HTTP protocol adapter for Codex BYOK Chat Completions.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import type * as Zod from "zod";
import { codexByokUrlError } from "@t3tools/shared/codexByok";
import {
  buildResponsesToolCallItem,
  ChatChunk,
  CodexResponsesRequest,
  type CodexToolMap,
  fromChatCompletion,
  toChatCompletions,
  toResponsesUsage,
} from "./CodexChatCompletions.ts";

const { z } = NodeModule.createRequire(import.meta.url)("zod") as typeof Zod;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 240;
const DEFAULT_RATE_LIMIT_MAX_RETRIES = 5;
const DEFAULT_RATE_LIMIT_BASE_DELAY_MS = 2_000;
const DEFAULT_RATE_LIMIT_MAX_DELAY_MS = 32_000;
const DEFAULT_RATE_LIMIT_MAX_TOTAL_WAIT_MS = 65_000;
const DEFAULT_RATE_LIMIT_JITTER_RATIO = 0.25;
const SAFE_ERROR_TOKEN = /^[a-zA-Z0-9_.-]{1,64}$/;
const NON_RETRYABLE_429_CODES = new Set([
  "insufficient_quota",
  "billing_hard_limit_reached",
  "account_deactivated",
]);
const FORWARDED_ERROR_HEADERS = [
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "x-request-id",
  "request-id",
  "m-traceid",
] as const;
const Models = z.object({ data: z.array(z.object({ id: z.string() }).passthrough()) });

export interface CodexChatCompletionsRateLimitRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxTotalWaitMs?: number;
  readonly jitterRatio?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface UpstreamErrorInfo {
  readonly message?: string;
  readonly type?: string;
  readonly code?: string;
}

interface UpstreamStreamError {
  readonly _tag: "UpstreamStreamError";
  readonly code: string;
  readonly message: string;
}

function isUpstreamStreamError(cause: unknown): cause is UpstreamStreamError {
  return (
    isRecord(cause) &&
    cause._tag === "UpstreamStreamError" &&
    typeof cause.code === "string" &&
    typeof cause.message === "string"
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function containsSecret(value: string, apiKey: string): boolean {
  const trimmedKey = apiKey.trim();
  return value.includes(apiKey) || (trimmedKey.length > 0 && value.includes(trimmedKey));
}

function scrubUpstreamText(value: string, apiKey: string): string {
  const trimmedKey = apiKey.trim();
  let scrubbed = value.replaceAll(apiKey, "[REDACTED]");
  if (trimmedKey && trimmedKey !== apiKey) {
    scrubbed = scrubbed.replaceAll(trimmedKey, "[REDACTED]");
  }
  scrubbed = scrubbed
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (scrubbed.length <= MAX_ERROR_MESSAGE_CHARS) return scrubbed;
  return `${scrubbed.slice(0, MAX_ERROR_MESSAGE_CHARS - 3)}...`;
}

function pickForwardedErrorHeaders(headers: Headers, apiKey: string): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const name of FORWARDED_ERROR_HEADERS) {
    const value = headers.get(name)?.trim();
    if (!value || containsSecret(value, apiKey)) continue;
    forwarded[name] = value;
  }
  return forwarded;
}

function parseRetryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const millis = Math.ceil(Number(trimmed) * 1000);
    return Number.isFinite(millis) && millis > 0 ? millis : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return undefined;
  const millis = dateMs - nowMs;
  return millis > 0 ? millis : undefined;
}

async function readLimitedBodyText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        overflow = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } catch {
    return "";
  } finally {
    reader.releaseLock();
  }
  return overflow ? "" : Buffer.concat(chunks).toString("utf8");
}

async function readUpstreamError(upstream: Response, apiKey: string): Promise<UpstreamErrorInfo> {
  const raw = await readLimitedBodyText(upstream.body, MAX_ERROR_BYTES);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const detail = isRecord(parsed.error) ? parsed.error : parsed;
  const rawMessage =
    typeof detail.message === "string"
      ? detail.message
      : typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.detail === "string"
          ? parsed.detail
          : undefined;
  const rawType = typeof detail.type === "string" ? detail.type.trim() : undefined;
  const rawCode =
    typeof detail.code === "string"
      ? detail.code.trim()
      : typeof detail.code === "number"
        ? String(detail.code)
        : undefined;
  const message = rawMessage ? scrubUpstreamText(rawMessage, apiKey) : "";
  const type =
    rawType && SAFE_ERROR_TOKEN.test(rawType) && !containsSecret(rawType, apiKey)
      ? rawType
      : undefined;
  const code =
    rawCode && SAFE_ERROR_TOKEN.test(rawCode) && !containsSecret(rawCode, apiKey)
      ? rawCode
      : undefined;
  return {
    ...(message ? { message } : {}),
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
  };
}

function isNonRetryable429(info: UpstreamErrorInfo): boolean {
  const code = info.code?.toLowerCase();
  const type = info.type?.toLowerCase();
  return (
    (code !== undefined && NON_RETRYABLE_429_CODES.has(code)) ||
    (type !== undefined && NON_RETRYABLE_429_CODES.has(type))
  );
}

export async function startCodexChatCompletionsProxy(options: {
  baseUrl: string;
  apiKey: string;
  token?: string;
  port?: number;
  rateLimitRetry?: CodexChatCompletionsRateLimitRetryOptions;
}) {
  const error = codexByokUrlError(options.baseUrl);
  if (error || !options.apiKey.trim()) throw new Error(error ?? "Configure an upstream API key.");
  const endpoint = options.baseUrl.trim().replace(/\/+$/, "");
  const token = options.token ?? NodeCrypto.randomUUID();
  const maxRateLimitRetries = Math.max(
    0,
    options.rateLimitRetry?.maxRetries ?? DEFAULT_RATE_LIMIT_MAX_RETRIES,
  );
  const baseDelayMs = Math.max(
    1,
    options.rateLimitRetry?.baseDelayMs ?? DEFAULT_RATE_LIMIT_BASE_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    options.rateLimitRetry?.maxDelayMs ?? DEFAULT_RATE_LIMIT_MAX_DELAY_MS,
  );
  const maxTotalWaitMs = Math.max(
    0,
    options.rateLimitRetry?.maxTotalWaitMs ?? DEFAULT_RATE_LIMIT_MAX_TOTAL_WAIT_MS,
  );
  const jitterRatio = Math.max(
    0,
    options.rateLimitRetry?.jitterRatio ?? DEFAULT_RATE_LIMIT_JITTER_RATIO,
  );
  const now = options.rateLimitRetry?.now ?? Date.now;
  const sleep =
    options.rateLimitRetry?.sleep ??
    ((ms: number, signal: AbortSignal) => NodeTimersPromises.setTimeout(ms, undefined, { signal }));
  let rateLimitCooldownUntil = 0;
  const controllers = new Set<AbortController>();
  const server = NodeHttp.createServer(async (request, response) => {
    const controller = new AbortController();
    controllers.add(controller);
    response.on("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
    const json = (status: number, body: unknown, extraHeaders?: Record<string, string>) => {
      response.writeHead(status, { "content-type": "application/json", ...extraHeaders });
      response.end(JSON.stringify(body));
    };
    const fail = (
      status: number,
      message: string,
      extra?: {
        readonly type?: string;
        readonly code?: string;
        readonly headers?: Record<string, string>;
      },
    ) =>
      json(
        status,
        {
          error: {
            message,
            type:
              extra?.type ??
              (status === 400
                ? "invalid_request_error"
                : status === 429
                  ? "rate_limit_error"
                  : "api_error"),
            ...(extra?.code ? { code: extra.code } : {}),
          },
        },
        extra?.headers,
      );
    let streamResponseId: string | undefined;
    try {
      if (request.headers.authorization !== `Bearer ${token}`) {
        fail(401, "Invalid local proxy credential.");
        return;
      }
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      const headers = {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      };
      if (request.method === "GET" && path === "/v1/models") {
        const upstream = await fetch(`${endpoint}/models`, { headers, signal, redirect: "error" });
        if (!upstream.ok) {
          const upstreamHeaders = pickForwardedErrorHeaders(upstream.headers, options.apiKey);
          const upstreamError = await readUpstreamError(upstream, options.apiKey);
          fail(
            upstream.status,
            upstreamError.message
              ? `Upstream model listing failed (${upstream.status}): ${upstreamError.message}`
              : `Upstream model listing failed (${upstream.status}).`,
            {
              ...(upstreamError.type ? { type: upstreamError.type } : {}),
              ...(upstreamError.code ? { code: upstreamError.code } : {}),
              headers: upstreamHeaders,
            },
          );
          return;
        }
        const models = Models.parse(await upstream.json());
        json(200, { object: "list", data: models.data });
        return;
      }
      if (request.method !== "POST" || path !== "/v1/responses") {
        fail(404, "Unsupported proxy endpoint.");
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > MAX_BYTES) {
          fail(413, "Request exceeds the local proxy limit.");
          return;
        }
        chunks.push(buffer);
      }
      const parsed = CodexResponsesRequest.safeParse(
        (() => {
          try {
            return JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            return undefined;
          }
        })(),
      );
      if (!parsed.success) {
        fail(400, "Unsupported or malformed Responses API request.");
        return;
      }
      let translated: ReturnType<typeof toChatCompletions>;
      try {
        translated = toChatCompletions(parsed.data);
      } catch {
        fail(400, "Unsupported or malformed Responses API request.");
        return;
      }
      const serializedBody = JSON.stringify(translated.body);
      let waitedMs = 0;
      if (maxRateLimitRetries > 0) {
        const cooldownRemaining = rateLimitCooldownUntil - now();
        if (cooldownRemaining > 0 && cooldownRemaining <= maxTotalWaitMs) {
          const maxStagger = Math.round(Math.min(cooldownRemaining, baseDelayMs) * jitterRatio);
          const stagger = maxStagger > 0 ? NodeCrypto.randomInt(0, maxStagger + 1) : 0;
          const waitMs = Math.min(cooldownRemaining + stagger, maxTotalWaitMs);
          await sleep(waitMs, signal);
          waitedMs += waitMs;
        }
      }
      let upstream: Response | undefined;
      let failureStatus = 502;
      let failureHeaders: Record<string, string> = {};
      let failureError: UpstreamErrorInfo = {};
      // Codex CLI does not retry HTTP 429 by default; bridge short rate-limit windows here.
      for (let attempt = 0; ; attempt++) {
        const candidate = await fetch(`${endpoint}/chat/completions`, {
          method: "POST",
          headers,
          body: serializedBody,
          signal,
          redirect: "error",
        });
        if (candidate.ok) {
          upstream = candidate;
          break;
        }
        failureStatus = candidate.status;
        failureHeaders = pickForwardedErrorHeaders(candidate.headers, options.apiKey);
        failureError = await readUpstreamError(candidate, options.apiKey);
        if (
          candidate.status !== 429 ||
          attempt >= maxRateLimitRetries ||
          isNonRetryable429(failureError)
        ) {
          break;
        }
        const currentNow = now();
        const remainingBudget = maxTotalWaitMs - waitedMs;
        const retryAfterMs = parseRetryAfterMs(candidate.headers.get("retry-after"), currentNow);
        let delayMs: number;
        if (retryAfterMs !== undefined) {
          if (retryAfterMs > remainingBudget) break;
          delayMs = retryAfterMs;
        } else {
          if (remainingBudget <= 0) break;
          const exponentialMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
          const maxJitter = Math.round(exponentialMs * jitterRatio);
          const jitteredMs =
            exponentialMs + (maxJitter > 0 ? NodeCrypto.randomInt(0, maxJitter + 1) : 0);
          delayMs = Math.min(jitteredMs, remainingBudget);
          if (delayMs <= 0) break;
        }
        rateLimitCooldownUntil = Math.max(
          rateLimitCooldownUntil,
          currentNow + Math.min(delayMs, maxDelayMs),
        );
        await sleep(delayMs, signal);
        waitedMs += delayMs;
      }
      if (!upstream) {
        fail(
          failureStatus,
          failureError.message
            ? `Upstream Chat Completions request failed (${failureStatus}): ${failureError.message}`
            : `Upstream Chat Completions request failed (${failureStatus}).`,
          {
            ...(failureError.type ? { type: failureError.type } : {}),
            ...(failureError.code ? { code: failureError.code } : {}),
            headers: failureHeaders,
          },
        );
        return;
      }
      if (!parsed.data.stream) {
        json(200, fromChatCompletion(await upstream.json(), parsed.data.model, translated.toolMap));
        return;
      }
      if (!upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
        await upstream.body?.cancel();
        fail(502, "Upstream did not return an SSE stream.");
        return;
      }
      streamResponseId = `resp_${NodeCrypto.randomUUID()}`;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      await translateStream(
        upstream.body,
        parsed.data.model,
        translated.toolMap,
        streamResponseId,
        options.apiKey,
        response,
        signal,
      );
      response.end();
    } catch (cause) {
      if (response.destroyed || controller.signal.aborted) return;
      const errorCode = isUpstreamStreamError(cause) ? cause.code : "server_error";
      const message = isUpstreamStreamError(cause)
        ? cause.message
        : cause instanceof z.ZodError || cause instanceof SyntaxError
          ? "Unsupported or malformed protocol payload."
          : "The upstream request failed or its stream was incomplete.";
      if (response.headersSent) {
        const failed = {
          type: "response.failed",
          response: {
            id: streamResponseId ?? `resp_${NodeCrypto.randomUUID()}`,
            object: "response",
            status: "failed",
            error: { code: errorCode, message },
          },
        };
        response.end(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);
      } else {
        fail(502, message);
      }
    } finally {
      controller.abort();
      controllers.delete(controller);
    }
  });
  server.requestTimeout = 30_000;
  server.listen(options.port ?? 0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy did not bind a TCP port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    token,
    close: async () => {
      for (const controller of controllers) controller.abort();
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closed;
    },
  };
}

async function translateStream(
  body: ReadableStream<Uint8Array>,
  model: string,
  toolMap: CodexToolMap,
  responseId: string,
  apiKey: string,
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
) {
  const send = async (event: { type: string; [key: string]: unknown }) => {
    if (signal.aborted) throw new Error("Cancelled");
    if (!response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) {
      await NodeEvents.EventEmitter.once(response, "drain", { signal });
    }
  };
  await send({
    type: "response.created",
    response: {
      id: responseId,
      object: "response",
      status: "in_progress",
      model,
      output: [],
    },
  });

  let nextIndex = 0;
  let active:
    | { kind: "reasoning" | "message"; id: string; index: number; text: string }
    | undefined;
  const completedOutput: Array<Record<string, unknown>> = [];
  let finish: string | null = null;
  let tokenUsage = toResponsesUsage(undefined);
  let bytes = 0;
  const calls: Array<{ id: string; name: string; arguments: string; slot: number; order: number }> =
    [];
  const activeKeyBySlot = new Map<number, number>();
  const keyById = new Map<string, number>();
  let lastCallKey: number | undefined;

  const closeActive = async () => {
    if (!active) return;
    if (active.kind === "reasoning") {
      const item = {
        id: active.id,
        type: "reasoning",
        summary: [{ type: "summary_text", text: active.text }],
        content: [{ type: "reasoning_text", text: active.text }],
      };
      completedOutput.push(item);
      await send({ type: "response.output_item.done", output_index: active.index, item });
    } else {
      const item = {
        id: active.id,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: active.text, annotations: [] }],
      };
      completedOutput.push(item);
      await send({ type: "response.output_item.done", output_index: active.index, item });
    }
    active = undefined;
  };

  const append = async (kind: "reasoning" | "message", delta: string) => {
    if (!delta) return;
    if (active?.kind !== kind) {
      await closeActive();
      const index = nextIndex++;
      const id = `${kind === "reasoning" ? "rs" : "msg"}_${NodeCrypto.randomUUID()}`;
      active = { kind, id, index, text: "" };
      await send({
        type: "response.output_item.added",
        output_index: index,
        item:
          kind === "reasoning"
            ? { id, type: "reasoning", summary: [], content: [] }
            : { id, type: "message", status: "in_progress", role: "assistant", content: [] },
      });
    }
    active.text += delta;
    if (kind === "reasoning") {
      await send({
        type: "response.reasoning_summary_text.delta",
        item_id: active.id,
        output_index: active.index,
        summary_index: 0,
        delta,
      });
    } else {
      await send({
        type: "response.output_text.delta",
        item_id: active.id,
        output_index: active.index,
        content_index: 0,
        delta,
      });
    }
  };

  const input = NodeStream.Readable.from(body);
  const lines = NodeReadline.createInterface({ input, crlfDelay: Infinity });
  let data: string[] = [];
  const flushEvent = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (trimmed === "[DONE]") return true;
    const raw: unknown = JSON.parse(trimmed);
    if (
      isRecord(raw) &&
      isRecord(raw.error) &&
      (!Array.isArray(raw.choices) || raw.choices.length === 0)
    ) {
      const rawMessage = typeof raw.error.message === "string" ? raw.error.message : undefined;
      const scrubbed = rawMessage ? scrubUpstreamText(rawMessage, apiKey) : "";
      const rawCode =
        typeof raw.error.code === "string"
          ? raw.error.code.trim()
          : typeof raw.error.code === "number"
            ? String(raw.error.code)
            : undefined;
      const code =
        rawCode && SAFE_ERROR_TOKEN.test(rawCode) && !containsSecret(rawCode, apiKey)
          ? rawCode
          : "server_error";
      const error: UpstreamStreamError = {
        _tag: "UpstreamStreamError",
        code,
        message: scrubbed
          ? `Upstream Chat Completions stream failed: ${scrubbed}`
          : "Upstream Chat Completions stream failed.",
      };
      throw error;
    }
    const chunk = ChatChunk.parse(raw);
    if (chunk.usage) tokenUsage = toResponsesUsage(chunk.usage);
    for (const choice of chunk.choices ?? []) {
      if ((choice.index ?? 0) !== 0) continue;
      const delta = choice.delta;
      const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? "";
      const content = delta?.content ?? "";
      const refusal = delta?.refusal ?? "";
      const toolCalls = delta?.tool_calls ?? [];
      if (finish && (reasoning || content || refusal || toolCalls.length > 0)) {
        throw new Error("Content after finish");
      }
      await append("reasoning", reasoning);
      await append("message", content);
      await append("message", refusal);
      for (const call of toolCalls) {
        const callId = call.id?.trim() || "";
        let key: number | undefined = callId ? keyById.get(callId) : undefined;
        if (key === undefined && call.index != null) {
          const slotKey = activeKeyBySlot.get(call.index);
          const existing = slotKey !== undefined ? calls[slotKey] : undefined;
          // A fresh call.id on an active slot starts a new tool call when gateways reuse index 0.
          if (slotKey !== undefined && !(callId && existing?.id && existing.id !== callId)) {
            key = slotKey;
          }
        }
        if (key === undefined && !callId && call.index == null && lastCallKey !== undefined) {
          key = lastCallKey;
        }
        if (key === undefined) {
          key = calls.length;
          calls.push({
            id: callId,
            name: "",
            arguments: "",
            slot: call.index ?? key,
            order: key,
          });
        }
        const current = calls[key]!;
        const repeatedSameId = Boolean(callId && current.id && current.id === callId);
        if (callId) {
          current.id = callId;
          keyById.set(callId, key);
        }
        if (call.index != null) {
          activeKeyBySlot.set(call.index, key);
        }
        const incomingName = call.function?.name ?? "";
        if (incomingName && !(repeatedSameId && incomingName === current.name)) {
          current.name += incomingName;
        }
        current.arguments += call.function?.arguments ?? "";
        lastCallKey = key;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    return false;
  };

  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line);
      if (bytes > MAX_BYTES) throw new Error("Upstream response exceeds limit");
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
        continue;
      }
      if (line !== "" || data.length === 0) continue;
      const value = data.join("\n");
      data = [];
      if (await flushEvent(value)) break;
    }
    if (data.length > 0) {
      await flushEvent(data.join("\n"));
    }
    if (!finish) throw new Error("Stream missing finish_reason");
    if (finish === "tool_calls" && calls.length === 0) {
      throw new Error("Stream ended with tool_calls but no tool calls");
    }
    await closeActive();
    for (const call of [...calls].sort((a, b) => a.slot - b.slot || a.order - b.order)) {
      const item = buildResponsesToolCallItem(call, toolMap);
      const outputIndex = nextIndex++;
      if (item.type === "custom_tool_call") {
        await send({
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { ...item, status: "in_progress", input: "" },
        });
        await send({
          type: "response.custom_tool_call_input.delta",
          item_id: item.id,
          output_index: outputIndex,
          delta: item.input,
        });
      } else {
        await send({
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { ...item, status: "in_progress", arguments: "" },
        });
        await send({
          type: "response.function_call_arguments.delta",
          item_id: item.id,
          output_index: outputIndex,
          delta: item.arguments,
        });
      }
      completedOutput.push(item);
      await send({ type: "response.output_item.done", output_index: outputIndex, item });
    }
    const incomplete = finish === "length";
    await send({
      type: incomplete ? "response.incomplete" : "response.completed",
      response: {
        id: responseId,
        object: "response",
        status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        model,
        output: completedOutput,
        usage: tokenUsage,
      },
    });
  } finally {
    lines.close();
    await input[Symbol.asyncDispose]();
  }
}
