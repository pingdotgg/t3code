// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-fetch -- Native HTTP protocol adapter for Codex BYOK Chat Completions.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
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
const Models = z.object({ data: z.array(z.object({ id: z.string() }).passthrough()) });

export async function startCodexChatCompletionsProxy(options: {
  baseUrl: string;
  apiKey: string;
  token?: string;
  port?: number;
}) {
  const error = codexByokUrlError(options.baseUrl);
  if (error || !options.apiKey.trim()) throw new Error(error ?? "Configure an upstream API key.");
  const endpoint = options.baseUrl.trim().replace(/\/+$/, "");
  const token = options.token ?? NodeCrypto.randomUUID();
  const controllers = new Set<AbortController>();
  const server = NodeHttp.createServer(async (request, response) => {
    const controller = new AbortController();
    controllers.add(controller);
    response.on("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const fail = (status: number, message: string) =>
      json(status, {
        error: {
          message,
          type: status === 400 ? "invalid_request_error" : "api_error",
        },
      });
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
          fail(upstream.status, `Upstream model listing failed (${upstream.status}).`);
          await upstream.body?.cancel();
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
      const upstream = await fetch(`${endpoint}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(translated.body),
        signal,
        redirect: "error",
      });
      if (!upstream.ok) {
        fail(upstream.status, `Upstream Chat Completions request failed (${upstream.status}).`);
        await upstream.body?.cancel();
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
        response,
        signal,
      );
      response.end();
    } catch (cause) {
      if (response.destroyed) return;
      const message =
        cause instanceof z.ZodError || cause instanceof SyntaxError
          ? "Unsupported or malformed protocol payload."
          : "The upstream request failed or its stream was incomplete.";
      if (response.headersSent) {
        const failed = {
          type: "response.failed",
          response: {
            id: streamResponseId ?? `resp_${NodeCrypto.randomUUID()}`,
            object: "response",
            status: "failed",
            error: { code: "server_error", message },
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
  const calls = new Map<number, { id: string; name: string; arguments: string }>();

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
    if (value === "[DONE]") return true;
    const chunk = ChatChunk.parse(JSON.parse(value));
    if (chunk.usage) tokenUsage = toResponsesUsage(chunk.usage);
    for (const choice of chunk.choices) {
      if (choice.index !== 0) continue;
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
        const slot =
          call.index !== undefined
            ? call.index
            : call.id
              ? ([...calls.entries()].find(([, entry]) => entry.id === call.id)?.[0] ?? calls.size)
              : Math.max(0, calls.size - 1);
        const existing = calls.get(slot);
        // A fresh call.id on an already-named slot belongs to a separate tool call on gateways that reuse index 0.
        const key =
          existing && call.id && existing.id && existing.id !== call.id ? calls.size : slot;
        const current = calls.get(key) ?? { id: "", name: "", arguments: "" };
        if (call.id) current.id = call.id;
        current.name += call.function?.name ?? "";
        current.arguments += call.function?.arguments ?? "";
        calls.set(key, current);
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
    if (finish === "tool_calls" && calls.size === 0) {
      throw new Error("Stream ended with tool_calls but no tool calls");
    }
    await closeActive();
    for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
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
