// oxlint-disable effecttsgo/node-builtin-import -- macOS Keychain lookup for remy-token runs via /usr/bin/security.
// oxlint-disable effecttsgo/global-fetch -- Parley bridge calls the external Worker URL directly without requiring HttpClient in the tasks layer.
import * as NodeChildProcess from "node:child_process";
import { TaskError } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import {
  McpInvocationContext,
  McpToolAccess,
  resultToolkitRegistration,
} from "../../../../apps/server/src/extensionApi.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import { ParleyRemyToolkit } from "./ParleyRemyToolDefinitions.ts";

const KEYCHAIN_SERVICE = "remy-token";
const READ_TIMEOUT_MS = 15_000;
const ASK_TIMEOUT_MS = 120_000;

let cachedKeychainToken: string | undefined;

export function isParleyBridgeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.PARLEY_REMY_URL?.trim();
  return Boolean(configured && configured.length > 0);
}

function parleyBaseUrl(): string {
  const configured = process.env.PARLEY_REMY_URL?.trim();
  if (!configured) {
    throw new TaskError({
      message: "Parley bridge is not configured. Set PARLEY_REMY_URL to enable Parley MCP tools.",
    });
  }
  return configured.replace(/\/+$/, "");
}

function readKeychainToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error) {
          reject(
            new TaskError({
              message:
                "Could not read 'remy-token' from macOS Keychain (or set PARLEY_REMY_TOKEN).",
              cause: error,
            }),
          );
          return;
        }
        const token = stdout.trim();
        if (!token) {
          reject(
            new TaskError({
              message: "Keychain entry 'remy-token' is empty.",
            }),
          );
          return;
        }
        resolve(token);
      },
    );
  });
}

async function resolveParleyToken(forceRefresh = false): Promise<string> {
  const envToken = process.env.PARLEY_REMY_TOKEN?.trim();
  if (envToken) return envToken;
  if (!forceRefresh && cachedKeychainToken) return cachedKeychainToken;
  const token = await readKeychainToken();
  cachedKeychainToken = token;
  return token;
}

async function parleyRequest(input: {
  readonly path: string;
  readonly method?: "GET" | "POST";
  readonly body?: unknown;
  readonly timeoutMs?: number;
}): Promise<unknown> {
  const method = input.method ?? "GET";
  const url = `${parleyBaseUrl()}${input.path}`;
  const timeoutMs = input.timeoutMs ?? READ_TIMEOUT_MS;

  const send = async (forceRefresh: boolean) => {
    const token = await resolveParleyToken(forceRefresh);
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(input.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response;
  };

  let response = await send(false);
  if (response.status === 401 && !process.env.PARLEY_REMY_TOKEN?.trim()) {
    response = await send(true);
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw new TaskError({
      message: `Parley server returned HTTP ${response.status} for ${method} ${input.path}${rawText ? `: ${rawText.slice(0, 300)}` : ""}`,
    });
  }
  if (!rawText) return {};
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return { raw: rawText };
  }
}

interface ParleyBotSummary {
  readonly id?: string;
  readonly name?: string;
  readonly role?: string;
  readonly waiting?: number;
}

interface ParleyNote {
  readonly id?: string;
  readonly text?: string;
  readonly created_at?: string;
  readonly shared?: number;
}

function summarizeBotsPayload(payload: unknown) {
  const record = (payload && typeof payload === "object" ? payload : {}) as {
    readonly bots?: ReadonlyArray<ParleyBotSummary>;
  };
  return (record.bots ?? []).map((bot) => ({
    id: bot.id ?? "",
    name: bot.name ?? "",
    role: bot.role ?? "",
    waiting: bot.waiting ?? 0,
  }));
}

function filterNotesPayload(payload: unknown, query: string | undefined, limit: number) {
  const record = (payload && typeof payload === "object" ? payload : {}) as {
    readonly notes?: ReadonlyArray<ParleyNote>;
  };
  const all = record.notes ?? [];
  const needle = query?.trim().toLowerCase();
  const matched = needle
    ? all.filter((note) => (note.text ?? "").toLowerCase().includes(needle))
    : all;
  return {
    total: all.length,
    matched: matched.length,
    notes: matched.slice(0, limit),
  };
}

const handlers = McpToolAccess.toLayer(
  ParleyRemyToolkit,
  Effect.gen(function* () {
    const repository = yield* TaskRepository;

    const assertInteractiveCaller = Effect.fn("ParleyRemyMcpTools.assertInteractiveCaller")(
      function* () {
        const invocation = yield* McpInvocationContext;
        const threadId = invocation.thread?.threadId;
        if (threadId !== undefined) {
          const run = yield* repository.findLatestAgentRunByThreadId({ threadId });
          if (Option.isSome(run)) {
            return yield* new TaskError({
              message:
                "Background task runs cannot message Parley bots directly. Put any message for Parley in your task output so the user can decide.",
            });
          }
        }
        return threadId;
      },
    );

    const runResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.match({
          onFailure: (cause) =>
            new McpSchema.CallToolResult({
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    cause instanceof TaskError
                      ? cause.message
                      : `Parley request failed.${cause instanceof Error ? ` ${cause.message}` : ""}`,
                },
              ],
            }),
          onSuccess: (value) =>
            new McpSchema.CallToolResult({
              content: [{ type: "text", text: JSON.stringify(value) }],
            }),
        }),
      );

    return {
      parley_team: McpToolAccess.readsAsCaller((input) =>
        runResult(
          Effect.tryPromise({
            try: async () => {
              const [botsPayload, questionsPayload, emailsPayload] = await Promise.all([
                parleyRequest({ path: "/api/bots" }),
                parleyRequest({ path: "/api/questions" }),
                input.includeEmails
                  ? parleyRequest({ path: "/api/emails" })
                  : Promise.resolve(null),
              ]);
              return {
                bots: summarizeBotsPayload(botsPayload),
                questions:
                  (questionsPayload as { readonly questions?: ReadonlyArray<unknown> })
                    ?.questions ?? [],
                ...(emailsPayload === null
                  ? {}
                  : {
                      emails:
                        (emailsPayload as { readonly emails?: ReadonlyArray<unknown> })?.emails ??
                        [],
                    }),
              };
            },
            catch: (cause) =>
              cause instanceof TaskError
                ? cause
                : new TaskError({
                    message: `Could not reach Parley server: ${cause instanceof Error ? cause.message : String(cause)}`,
                    cause,
                  }),
          }),
        ),
      ),
      parley_notes: McpToolAccess.readsAsCaller((input) =>
        runResult(
          Effect.tryPromise({
            try: async () => {
              const botId = input.botId ?? "remy";
              const payload = await parleyRequest({
                path: `/api/bots/${encodeURIComponent(botId)}/notes`,
              });
              return {
                botId,
                ...filterNotesPayload(payload, input.query, input.limit ?? 50),
              };
            },
            catch: (cause) =>
              cause instanceof TaskError
                ? cause
                : new TaskError({
                    message: `Could not read Parley notes: ${cause instanceof Error ? cause.message : String(cause)}`,
                    cause,
                  }),
          }),
        ),
      ),
      parley_ask: McpToolAccess.writes((input) =>
        runResult(
          Effect.gen(function* () {
            yield* assertInteractiveCaller();
            const botId = input.botId ?? "remy";
            const payload = yield* Effect.tryPromise({
              try: () =>
                parleyRequest({
                  path: `/api/bots/${encodeURIComponent(botId)}/ask`,
                  method: "POST",
                  body: { text: input.text },
                  timeoutMs: ASK_TIMEOUT_MS,
                }),
              catch: (cause) =>
                cause instanceof TaskError
                  ? cause
                  : new TaskError({
                      message: `Could not ask Parley bot '${botId}': ${cause instanceof Error ? cause.message : String(cause)}`,
                      cause,
                    }),
            });
            const reply = (payload as { readonly reply?: string })?.reply ?? "";
            return { botId, reply };
          }),
        ),
      ),
      parley_handoff: McpToolAccess.writes((input) =>
        runResult(
          Effect.gen(function* () {
            const threadId = yield* assertInteractiveCaller();
            const botId = input.botId ?? "remy";
            yield* Effect.tryPromise({
              try: () =>
                parleyRequest({
                  path: `/api/bots/${encodeURIComponent(botId)}/handoff`,
                  method: "POST",
                  body: {
                    chat: threadId ?? "cue",
                    title: input.title,
                    brief: input.brief,
                  },
                }),
              catch: (cause) =>
                cause instanceof TaskError
                  ? cause
                  : new TaskError({
                      message: `Could not hand off to Parley bot '${botId}': ${cause instanceof Error ? cause.message : String(cause)}`,
                      cause,
                    }),
            });
            return { ok: true, botId, title: input.title };
          }),
        ),
      ),
    };
  }),
);

export const ParleyRemyMcpToolsLive = resultToolkitRegistration(ParleyRemyToolkit, handlers);
