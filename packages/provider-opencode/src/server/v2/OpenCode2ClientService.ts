import type { Event, OpenCodeClient } from "@opencode/client/effect";
import type { OpenCodeEvent } from "@opencode/protocol/groups/event";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";

export const EXECUTION_ENDS = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

export interface OpenCode2UnreadableTerminal {
  readonly type: "unreadable.execution.ended";
  readonly executionType: (typeof EXECUTION_ENDS)[number];
  readonly sessionID: string;
  readonly eventID: Event.ID | undefined;
}

export interface OpenCode2UnreadableStart {
  readonly type: "unreadable.execution.started";
  readonly sessionID: string;
}

export class OpenCode2SilentStreamError extends Schema.TaggedError<OpenCode2SilentStreamError>()(
  "OpenCode2SilentStreamError",
  {},
) {
  override get message(): string {
    return "The OpenCode server stopped sending events.";
  }
}

export type OpenCode2StreamEvent =
  | OpenCodeEvent
  | OpenCode2UnreadableTerminal
  | OpenCode2UnreadableStart;

export const ShellJobs = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      kind: Schema.Literal("shell"),
      shellID: Schema.String,
      sessionID: Schema.String,
      command: Schema.String,
      status: Schema.Literals(["running", "completed", "error", "cancelled"]),
    }),
  ),
});

export const ScriptJobs = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      kind: Schema.Literal("codemode"),
      id: Schema.String,
      sessionID: Schema.String,
      status: Schema.Literal("running"),
    }),
  ),
});

export class OpenCode2ImageError extends Schema.TaggedError<OpenCode2ImageError>()(
  "OpenCode2ImageError",
  { cause: Schema.Defect() },
) {}

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
export const imagePreviewMime = (extension: string) => IMAGE_MIME[extension.toLowerCase()];

export const NativeImageJob = Schema.Struct({
  kind: Schema.Literal("image"),
  id: Schema.String,
  sessionID: Schema.String,
  status: Schema.Literals(["running", "completed", "error", "cancelled"]),
  path: Schema.String,
  model: Schema.String,
});

export const JobStatus = Schema.Struct({
  kind: Schema.String,
  status: Schema.String,
  sessionID: Schema.optionalKey(Schema.String),
  childSessionID: Schema.optionalKey(Schema.String),
  shellID: Schema.optionalKey(Schema.String),
});

/** events resolves on subscription acceptance; subscribe before work because the stream is volatile. */
export interface OpenCode2Api {
  readonly client: OpenCodeClient;
  readonly usageLimits: (
    directory: string | undefined,
  ) => Effect.Effect<ServerProviderUsageLimits | undefined>;
  readonly shellJobs?: (
    sessionID: string,
  ) => Effect.Effect<typeof ShellJobs.Type, HttpClientError.HttpClientError | Schema.SchemaError>;
  readonly runningScripts: (
    sessionID: string,
  ) => Effect.Effect<typeof ScriptJobs.Type, HttpClientError.HttpClientError | Schema.SchemaError>;
  readonly cancelScript: (id: string) => Effect.Effect<void, HttpClientError.HttpClientError>;
  /** Running background jobs owned by a session or the subagent sessions below it. */
  readonly runningJobs?: (
    sessionID: string,
  ) => Effect.Effect<
    ReadonlyArray<typeof JobStatus.Type>,
    HttpClientError.HttpClientError | Schema.SchemaError
  >;
  readonly imageJobs: (
    sessionID: string,
  ) => Effect.Effect<ReadonlyArray<typeof NativeImageJob.Type>, OpenCode2ImageError>;
  readonly readImage: (
    path: string,
    directory: string,
  ) => Effect.Effect<{ uri: string; mime: string }, OpenCode2ImageError>;
  readonly events: Effect.Effect<
    Stream.Stream<
      OpenCode2StreamEvent,
      HttpClientError.HttpClientError | Sse.Retry | Sse.SseError | OpenCode2SilentStreamError
    >,
    HttpClientError.HttpClientError,
    Scope.Scope
  >;
}

export class OpenCode2Client extends Context.Service<
  OpenCode2Client,
  {
    readonly connect: (input: {
      readonly baseUrl: string;
      readonly password: string | Redacted.Redacted;
    }) => Effect.Effect<OpenCode2Api, OpenCodeRuntime.OpenCodeRuntimeError>;
  }
>()("@t3tools/provider-opencode/server/v2/OpenCode2ClientService/OpenCode2Client") {}

let loadedModule: typeof import("./OpenCode2Client.ts") | undefined;
let pendingModule: Promise<typeof import("./OpenCode2Client.ts")> | undefined;

const loadOpenCode2ClientModule = () => {
  if (loadedModule !== undefined) {
    return Effect.succeed(loadedModule);
  }
  return Effect.tryPromise({
    try: () => {
      pendingModule ??= import("./OpenCode2Client.ts").then(
        (module) => {
          loadedModule = module;
          return module;
        },
        (error) => {
          pendingModule = undefined;
          throw error;
        },
      );
      return pendingModule;
    },
    catch: (cause) =>
      new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "connect",
        detail: "Could not load the OpenCode 2 client.",
        cause,
      }),
  });
};

export const makeLazy = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  let client: OpenCode2Client["Service"] | undefined;
  return OpenCode2Client.of({
    connect: Effect.fn("OpenCode2Client.connect")(function* (input) {
      if (client === undefined) {
        const { make } = yield* loadOpenCode2ClientModule();
        client = yield* make.pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      }
      return yield* client.connect(input);
    }),
  });
});
