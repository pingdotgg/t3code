import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  type ChatAttachment,
  type ProviderInteractionMode,
  type ProviderInstanceEnvironment,
  ProviderDriverKind,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  DEFAULT_VIBE_LOCAL_MODEL_ID,
  vibeModelEnvironmentVariableKey,
  type VibeSettings,
} from "../settings.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { vibeQuestionResult } from "./callbacks.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as VibeAppServer from "@t3tools/vibe-app-server/client";
import * as VibeError from "@t3tools/vibe-app-server/errors";

export const VIBE_PROVIDER = ProviderDriverKind.make("vibe");
const VIBE_DEFAULT_BINARY = "vibe-app-server";
const MAX_FILE_READ_BYTES = 32 * 1024 * 1024;
const MAX_FILE_RESPONSE_BYTES = 1024 * 1024;

export const readVibeTextFile = Effect.fn("VibeAppServer.readTextFile")(
  function* (file: string, line: number, limit: number | undefined) {
    const fileSystem = yield* FileSystem.FileSystem;
    const method = "clientTool/readTextFile";
    const invalid = (detail: string) =>
      new VibeError.VibeAppServerRequestError({ method, code: "invalid_params", detail });
    const readFailed = (cause: unknown) =>
      new VibeError.VibeAppServerRequestError({
        method,
        code: "internal_error",
        detail: "read failed",
        cause,
      });
    const info = yield* fileSystem.stat(file).pipe(Effect.mapError(readFailed));
    if (info.type !== "File") return yield* invalid("path must identify a regular file");

    const wholeFile = line === 1 && limit === undefined;
    if (wholeFile && info.size > BigInt(MAX_FILE_RESPONSE_BYTES)) {
      return yield* invalid("Requested text exceeds the Vibe file response limit");
    }
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;
    let responseBytes = 0;
    let linesToSkip = line - 1;
    let linesToRead = limit;
    yield* fileSystem.stream(file, { bytesToRead: MAX_FILE_READ_BYTES + 1 }).pipe(
      Stream.mapError(readFailed),
      Stream.runForEachWhile((chunk) => {
        let start = 0;
        while (linesToSkip > 0) {
          const newline = chunk.indexOf(10, start);
          if (newline < 0) {
            start = chunk.length;
            break;
          }
          linesToSkip--;
          start = newline + 1;
        }
        let end = chunk.length;
        if (linesToRead !== undefined) {
          for (
            let newline = chunk.indexOf(10, start);
            newline >= 0;
            newline = chunk.indexOf(10, newline + 1)
          ) {
            if (--linesToRead === 0) {
              end = newline + 1;
              break;
            }
          }
        }
        bytesRead += end;
        responseBytes += end - start;
        if (responseBytes > MAX_FILE_RESPONSE_BYTES)
          return Effect.fail(invalid("Requested text exceeds the Vibe file response limit"));
        if (bytesRead > MAX_FILE_READ_BYTES)
          return Effect.fail(invalid("Requested lines exceed the Vibe file scan limit"));
        if (start < end) chunks.push(chunk.subarray(start, end));
        return Effect.succeed(linesToRead !== 0);
      }),
    );
    const content = Buffer.concat(chunks).toString("utf8");
    if (wholeFile) return content;
    const normalized = content.replaceAll("\r\n", "\n");
    return linesToRead === 0 ? normalized.slice(0, -1) : normalized;
  },
  Effect.timeoutOrElse({
    duration: "3 seconds",
    orElse: () =>
      Effect.fail(
        new VibeError.VibeAppServerRequestError({
          method: "clientTool/readTextFile",
          code: "internal_error",
          detail: "Timed out reading the requested file",
        }),
      ),
  }),
);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
/**
 * Applies a `history/entryUpdated` patch: RFC 6902 add/replace/remove plus Vibe's non-standard
 * `append`, which streams assistant text by concatenating onto an existing string.
 */
export function applyVibeHistoryPatch(
  target: Record<string, unknown>,
  patch: ReadonlyArray<unknown>,
): Record<string, unknown> {
  const result = structuredClone(target);
  for (const operation of patch) {
    const op = asRecord(operation);
    const segments = (str(op?.["path"]) ?? "")
      .split("/")
      .slice(1)
      .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
    if (!op || segments.length === 0) continue;
    let cursor: unknown = result;
    for (const segment of segments.slice(0, -1)) {
      cursor =
        typeof cursor === "object" && cursor !== null && Object.hasOwn(cursor, segment)
          ? (cursor as Record<string, unknown>)[segment]
          : undefined;
    }
    if (typeof cursor !== "object" || cursor === null) continue;
    const key = segments[segments.length - 1]!;
    const value = op["value"];
    if (Array.isArray(cursor)) {
      const index = key === "-" ? cursor.length : Number(key);
      if (!Number.isInteger(index) || index < 0 || index > cursor.length) continue;
      if (op["op"] === "remove") cursor.splice(index, 1);
      else if (op["op"] === "add") cursor.splice(index, 0, value);
      else if (op["op"] === "append" && typeof cursor[index] === "string")
        cursor[index] = `${cursor[index]}${typeof value === "string" ? value : ""}`;
      else cursor[index] = value;
      continue;
    }
    const record = cursor as Record<string, unknown>;
    if (op["op"] === "remove") {
      delete record[key];
    } else if (op["op"] === "append" || op["op"] === "add" || op["op"] === "replace") {
      const current = Object.hasOwn(record, key) ? record[key] : undefined;
      Object.defineProperty(record, key, {
        value:
          op["op"] === "append"
            ? `${typeof current === "string" ? current : ""}${typeof value === "string" ? value : ""}`
            : value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return result;
}

/** T3's per-thread MCP endpoint as a Vibe session MCP server, so Vibe agents get T3's tools. */
export function vibeMcpServers(
  session: Pick<McpProviderSessionConfig, "endpoint" | "authorizationHeader"> | undefined,
) {
  return session === undefined
    ? []
    : [
        {
          transport: "streamable-http" as const,
          name: "t3-code",
          url: session.endpoint,
          headers: { Authorization: session.authorizationHeader },
        },
      ];
}

const T3_PROMPT_ENVELOPE =
  /^<t3_code_orchestration_instructions>[\s\S]*?<\/t3_code_orchestration_instructions>\n\n<user_request>\n([\s\S]*)\n<\/user_request>$/;

/** Vibe stores the prompt as sent; replayed user messages drop T3's instruction envelope. */
export function stripT3PromptInstructions(text: string): string {
  return T3_PROMPT_ENVELOPE.exec(text)?.[1] ?? text;
}

export const DEFAULT_VIBE_MODEL = "mistral-medium-3.5";

export class VibeSignInRequiredError extends Schema.TaggedError<VibeSignInRequiredError>()(
  "VibeSignInRequiredError",
  {},
) {
  override get message(): string {
    return "Sign in to Mistral Vibe on the T3 Code host, then try again.";
  }
}

export class VibeFullAccessUnavailableError extends Schema.TaggedError<VibeFullAccessUnavailableError>()(
  "VibeFullAccessUnavailableError",
  {},
) {
  override get message(): string {
    return "Vibe kept its approval prompts enabled. Choose another permission mode to continue.";
  }
}

export class VibeModelUnavailableError extends Schema.TaggedError<VibeModelUnavailableError>()(
  "VibeModelUnavailableError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Vibe can't run the model "${this.model}" on your Mistral account right now. Choose another Vibe model, then retry.`;
  }
}

const isVibeRequestError = Schema.is(VibeError.VibeAppServerRequestError);

/** Vibe's `config/model/write` rejection of a model the account does not offer (`_config_write.py`). */
export const vibeModelWriteError = (model: string, cause: unknown): unknown =>
  isVibeRequestError(cause) &&
  cause.code === "invalid_params" &&
  str(asRecord(cause.cause)?.["message"])?.startsWith("Unknown model:")
    ? new VibeModelUnavailableError({ model, cause })
    : cause;

type VibeAppServerSettings = Pick<
  VibeSettings,
  "binaryPath" | "localModelEnabled" | "localModelBaseUrl" | "localModelId"
>;

export interface VibeSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export const resolveVibeInstanceEnvironment: typeof mergeProviderInstanceEnvironment = (
  environment: ProviderInstanceEnvironment | undefined,
  hostEnvironment = process.env,
) =>
  mergeProviderInstanceEnvironment(
    environment?.map((variable) => ({
      ...variable,
      name: vibeModelEnvironmentVariableKey(variable.name),
    })),
    Object.fromEntries(
      Object.entries(hostEnvironment)
        .filter(([name]) => name.toUpperCase() !== "MISTRAL_API_KEY")
        .map(([name, value]) => [vibeModelEnvironmentVariableKey(name), value]),
    ),
  );

export function buildVibeEnvironment(
  settings: VibeAppServerSettings | null | undefined,
  environment?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
  if (!settings?.localModelEnabled) return environment;
  const apiBase = settings.localModelBaseUrl.trim() || "http://127.0.0.1:11434/v1";
  const model = settings.localModelId.trim() || DEFAULT_VIBE_LOCAL_MODEL_ID;
  return {
    ...environment,
    VIBE_PROVIDERS: JSON.stringify([
      {
        name: "local",
        api_base: apiBase,
        api_style: "openai",
        backend: "generic",
        api_key_env_var: "",
      },
    ]),
    VIBE_MODELS: JSON.stringify([
      {
        name: model,
        provider: "local",
        alias: "local",
        input_price: 0,
        output_price: 0,
      },
    ]),
  };
}

/** The app server runs in the session's cwd — the thread's checkout when it owns a worktree. */
export function buildVibeSpawnInput(
  settings: VibeAppServerSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): VibeSpawnInput {
  const env = buildVibeEnvironment(settings, environment);
  return {
    command: settings?.binaryPath || VIBE_DEFAULT_BINARY,
    args: [],
    cwd,
    ...(env ? { env } : {}),
  };
}

export function resolveVibeModelId(model: string | null | undefined): string {
  return model?.trim() || DEFAULT_VIBE_MODEL;
}

export const readVibeImageAttachments = Effect.fn("VibeAppServer.readImageAttachments")(function* (
  attachments: ReadonlyArray<ChatAttachment>,
  resolveAttachmentPath: (attachment: ChatAttachment) => string | null,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(attachments.filter(isProviderNativeImageAttachment), (attachment) =>
    Effect.gen(function* () {
      const path = resolveAttachmentPath(attachment);
      if (path === null) {
        return yield* new ProviderAdapterProtocolError({
          driver: VIBE_PROVIDER,
          detail: "Vibe could not resolve the attached image.",
          reason: "attachment_unreadable",
        });
      }
      const bytes = yield* fileSystem.readFile(path).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterProtocolError({
              driver: VIBE_PROVIDER,
              detail: "Vibe could not read the attached image.",
              reason: "attachment_unreadable",
              cause,
            }),
        ),
      );
      return {
        type: "image",
        attachment: {
          source: { kind: "inline", data: Buffer.from(bytes).toString("base64") },
          alias: attachment.name,
          mimeType: attachment.mimeType,
        },
      };
    }),
  );
});

/**
 * Maps T3's runtime policy to Vibe's agent (permission mode). `full-access`
 * requests `autoApprove`. Vibe's managed configuration can keep approvals enabled.
 */
export function vibeAgentForRuntimeMode(
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode = "default",
): {
  readonly agent: string;
  readonly autoApprove: boolean;
  readonly enabledTools?: ReadonlyArray<string>;
} {
  if (interactionMode === "plan") {
    return { agent: "ask", autoApprove: false, enabledTools: ["grep", "read_file"] };
  }
  switch (runtimeMode) {
    case "approval-required":
    case "auto":
      return { agent: "ask", autoApprove: false };
    case "auto-accept-edits":
      return { agent: "accept-edits", autoApprove: false };
    case "full-access":
      return { agent: "accept-edits", autoApprove: true };
  }
}

export interface VibeAppServerHandle {
  readonly client: VibeAppServer.VibeAppServerClient["Service"];
  readonly child: ChildProcessSpawner.ChildProcessHandle;
}

/**
 * Spawns `vibe-app-server` in `cwd` and returns a connected client.
 * Scoped: closing the scope kills the process.
 */
export const withVibeAppServerClient = Effect.fn("VibeAppServerSupport.withVibeAppServerClient")(
  function* <A, E, R>(
    input: {
      readonly settings?: VibeAppServerSettings | null | undefined;
      readonly cwd: string;
      readonly environment?: NodeJS.ProcessEnv | undefined;
      readonly clientInfo?: { readonly name: string; readonly version: string };
    },
    use: (
      client: VibeAppServer.VibeAppServerClient["Service"],
      serverInfo: VibeAppServer.InitializeResult["serverInfo"],
    ) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<
    A,
    E | VibeError.VibeAppServerError,
    R | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > {
    const scope = yield* Scope.Scope;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawn = buildVibeSpawnInput(input.settings, input.cwd, input.environment);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawn.command, [...spawn.args], {
          // A server that ignores SIGTERM must not block scope close (and the request timeout).
          forceKillAfter: "1 second",
          ...(spawn.cwd !== undefined ? { cwd: spawn.cwd } : {}),
          ...(spawn.env !== undefined ? { env: spawn.env, extendEnv: false } : {}),
        }),
      )
      .pipe(
        Effect.mapError(
          (cause): VibeError.VibeAppServerError =>
            new VibeError.VibeAppServerProtocolError({
              detail: `Failed to spawn ${spawn.command}.`,
              cause,
            }),
        ),
      );
    const client = Context.get(
      yield* Layer.build(VibeAppServer.layerChildProcess(child)),
      VibeAppServer.VibeAppServerClient,
    );
    const init = yield* client.initialize({
      clientName: input.clientInfo?.name ?? "t3-code",
      clientVersion: input.clientInfo?.version ?? "0.0.0",
      // Non-interactive contexts (probe, text generation) cannot answer prompts: advertise
      // callbacks so delivery is accepted, then resolve them immediately as declined.
      capabilities: {
        callbackKinds: ["approval", "user_input"],
      },
    });
    yield* client.initialized();
    const settlementFailed = yield* Deferred.make<never, VibeError.VibeAppServerProtocolError>();
    yield* client.handleUnknownServerRequest((method, params) => {
      if (method !== "callback/call") {
        return Effect.fail(
          new VibeError.VibeAppServerRequestError({
            method,
            code: "method_not_found",
            detail: `Unsupported vibe-app-server request: ${method}`,
          }),
        );
      }
      const request = asRecord(params);
      const callback = asRecord(request?.["callback"]);
      const callbackId = str(callback?.["callbackId"]) ?? str(callback?.["callback_id"]);
      const sessionId = str(callback?.["sessionId"]) ?? str(request?.["sessionId"]);
      const kind = asRecord(callback?.["detail"])?.["kind"];
      if (!callbackId || !sessionId || (kind !== "approval" && kind !== "user_input")) {
        return Effect.succeed({ accepted: false });
      }
      const result =
        kind === "approval"
          ? { type: "approval", decision: { type: "deny" } }
          : vibeQuestionResult([], {}, true);
      return client
        .callbackResult({
          sessionId,
          callbackId,
          result,
        })
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.catch((cause) =>
            Deferred.fail(
              settlementFailed,
              new VibeError.VibeAppServerProtocolError({
                detail: "Could not settle a Vibe callback in a non-interactive operation.",
                cause,
              }),
            ),
          ),
          Effect.forkIn(scope),
          Effect.as({ callbackId, accepted: true }),
        );
    });
    return yield* Effect.raceFirst(
      use(client, init.serverInfo),
      Deferred.await(settlementFailed),
    ).pipe(Effect.ensuring(child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore)));
  },
);
