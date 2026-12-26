import * as Path from "effect/Path";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { Event, OpenCode, type OpenCodeClient } from "@opencode/client/effect";
import { OpenCodeEvent } from "@opencode/protocol/groups/event";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  EXECUTION_ENDS,
  imagePreviewMime,
  NativeImageJob,
  OpenCode2Client,
  OpenCode2ImageError,
  OpenCode2SilentStreamError,
  ScriptJobs,
  ShellJobs,
  type OpenCode2Api,
  type OpenCode2StreamEvent,
  type OpenCode2UnreadableStart,
  type OpenCode2UnreadableTerminal,
} from "./OpenCode2ClientService.ts";
export {
  imagePreviewMime,
  OpenCode2Client,
  OpenCode2ImageError,
  OpenCode2SilentStreamError,
  type OpenCode2Api,
  type OpenCode2StreamEvent,
  type OpenCode2UnreadableStart,
  type OpenCode2UnreadableTerminal,
};
import { readServerUsageLimits } from "./usageLimits.ts";

/** OpenCode 2 accepts only HTTP Basic auth, always with this user name. */
const OPENCODE_USERNAME = "opencode";

const isExecutionEnd = (type: string): type is (typeof EXECUTION_ENDS)[number] =>
  (EXECUTION_ENDS as ReadonlyArray<string>).includes(type);

const decodeJobs = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Array(Schema.Unknown) }),
);
const decodeImageJob = Schema.decodeUnknownOption(NativeImageJob);

// Heartbeats arrive every 10-15 seconds; longer silence means stuck, not idle.
const SILENT_STREAM_TIMEOUT = "45 seconds";
const SUBSCRIPTION_TIMEOUT = "10 seconds";

const decodeEvent = Schema.decodeUnknownResult(Schema.fromJsonString(OpenCodeEvent));
const decodeEventValue = Schema.decodeUnknownResult(OpenCodeEvent);
const decodeCompactionFrame = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        type: Schema.Literals(["session.compaction.started", "session.compaction.ended"]),
        data: Schema.Record(Schema.String, Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/** Live compactions lack `recent` for the reason `fillCompactionRecents` gives. */
const decodeCompactionEvent = (text: string) =>
  Result.flatMap(decodeCompactionFrame(text), (frame) =>
    decodeEventValue({ ...frame, data: { recent: "", ...frame.data } }),
  );
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Unknown),
      type: Schema.String,
      data: Schema.optional(Schema.Struct({ sessionID: Schema.optional(Schema.String) })),
    }),
  ),
);
const decodeEventId = Schema.decodeUnknownOption(Event.ID);

// Rejected stream frames can be frequent when the server introduces new event types.
const undecodable = Effect.fnUntraced(function* (data: string) {
  const envelope = decodeEnvelope(data);
  const type = envelope._tag === "Some" ? envelope.value.type.slice(0, 80) : "<unreadable>";
  const sessionID = envelope._tag === "Some" ? envelope.value.data?.sessionID : undefined;
  if (isExecutionEnd(type) && sessionID !== undefined) {
    yield* Effect.logWarning(
      "Ended an OpenCode execution from an event this build cannot decode.",
      {
        type,
      },
    );
    return Result.succeed<OpenCode2StreamEvent>({
      type: "unreadable.execution.ended",
      executionType: type,
      sessionID,
      eventID:
        envelope._tag === "Some"
          ? Option.getOrUndefined(decodeEventId(envelope.value.id))
          : undefined,
    });
  }
  if (type === "session.execution.started" && sessionID !== undefined) {
    yield* Effect.logDebug("Read an OpenCode execution start this build cannot decode.");
    return Result.succeed<OpenCode2StreamEvent>({
      type: "unreadable.execution.started",
      sessionID,
    });
  }
  yield* Effect.logDebug("Skipped an OpenCode event this build cannot decode.", { type });
  return Result.failVoid;
});

const readEvents = HttpClient.HttpClient.pipe(
  // Recovery subscribes before reading history, so its stream may never be consumed.
  Effect.flatMap((client) =>
    HttpClient.withScope(client).get("/api/event", {
      headers: { accept: "text/event-stream" },
    }),
  ),
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.map((response) =>
    response.stream.pipe(
      Stream.timeoutOrElse({
        duration: SILENT_STREAM_TIMEOUT,
        orElse: () => Stream.fail(new OpenCode2SilentStreamError()),
      }),
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.filterMapEffect((frame) => {
        const decoded = Result.orElse(decodeEvent(frame.data), () =>
          decodeCompactionEvent(frame.data),
        );
        return Result.isSuccess(decoded)
          ? Effect.succeed(Result.succeed<OpenCode2StreamEvent>(decoded.success))
          : undecodable(frame.data);
      }),
    ),
  ),
);

// OpenCode requires UTF-8 Basic credentials; HttpClientRequest.basicAuth uses Latin-1.
const basicAuthorization = (password: string | Redacted.Redacted) => {
  const plain = Redacted.isRedacted(password) ? Redacted.value(password) : password;
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${plain}`, "utf8").toString("base64")}`;
};

const MESSAGE_LIST_URL = /\/api\/session\/[^/?#]+\/message(?:[?#]|$)/;
const MESSAGE_GET_URL = /\/api\/session\/[^/?#]+\/message\/[^/?#]+(?:[?#]|$)/;

/** Reads only the page's shape; each message stays opaque for the real schema to judge. */
const MessagePage = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ data: Schema.Array(Schema.Unknown) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
const decodePage = Schema.decodeUnknownOption(MessagePage);
const encodePage = Schema.encodeSync(MessagePage);
const MessageEnvelope = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ data: Schema.Unknown }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
const decodeMessage = Schema.decodeUnknownOption(MessageEnvelope);
const encodeMessage = Schema.encodeSync(MessageEnvelope);

const CompactionWithRecent = Schema.Struct({
  type: Schema.Literal("compaction"),
  status: Schema.Literals(["running", "completed"]),
  metadata: Schema.optionalKey(Schema.Unknown),
});
const isCompactionWithRecent = Schema.is(CompactionWithRecent);
const isLegacyMetadata = Schema.is(Schema.Struct({ recent: Schema.String }));

const fillCompactionRecent = (message: unknown) =>
  isCompactionWithRecent(message) && !("recent" in message)
    ? { ...message, recent: isLegacyMetadata(message.metadata) ? message.metadata.recent : "" }
    : message;

const fillCompactionBody = (text: string, list: boolean): string | undefined => {
  // Valid JSON may spell the type with escapes, so only skip decoding when it can't.
  if (!text.includes('"compaction"') && !text.includes("\\u")) return undefined;
  if (list) {
    const page = decodePage(text);
    if (Option.isNone(page)) return undefined;
    let changed = false;
    const data = page.value.data.map((message) => {
      const next = fillCompactionRecent(message);
      if (next !== message) changed = true;
      return next;
    });
    return changed ? encodePage({ ...page.value, data }) : undefined;
  }
  const envelope = decodeMessage(text);
  if (Option.isNone(envelope)) return undefined;
  const data = fillCompactionRecent(envelope.value.data);
  return data !== envelope.value.data ? encodeMessage({ ...envelope.value, data }) : undefined;
};

/**
 * OpenCode 2.1 dropped a compaction's `recent`, which the bundled 2.0.28 schema requires.
 * Migrated pre-2.1 compactions keep it under `metadata.recent`; native 2.1 ones have none.
 * T3 never reads it, so fill the gap; every other field still validates downstream.
 */
const fillCompactionRecents = HttpClient.transformResponse(
  Effect.fnUntraced(function* (
    pending: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
  ) {
    const response = yield* pending;
    const { request } = response;
    const list = MESSAGE_LIST_URL.test(request.url);
    if (
      request.method !== "GET" ||
      response.status !== 200 ||
      (!list && !MESSAGE_GET_URL.test(request.url))
    ) {
      return response;
    }
    const text = yield* response.text;
    const filled = fillCompactionBody(text, list);
    // The response caches its body, so the untouched one still decodes downstream.
    if (filled === undefined) return response;
    // The filled body is longer than the one the server measured.
    const { "content-length": _, ...headers } = response.headers;
    return HttpClientResponse.fromWeb(
      request,
      new Response(filled, { status: response.status, headers }),
    );
  }),
);

/** @public */
export const make: Effect.Effect<OpenCode2Client["Service"], never, HttpClient.HttpClient> =
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const paths = yield* Path.Path.pipe(Effect.provide(Path.layer));
    return OpenCode2Client.of({
      connect: Effect.fn("OpenCode2Client.connect")(function ({ baseUrl, password }) {
        const authenticated = HttpClient.mapRequest(
          httpClient,
          HttpClientRequest.setHeader("Authorization", basicAuthorization(password)),
        );
        return OpenCode.make({ baseUrl }).pipe(
          Effect.provideService(HttpClient.HttpClient, fillCompactionRecents(authenticated)),
          Effect.map((client) => ({
            client,
            usageLimits: (directory) =>
              readServerUsageLimits(directory).pipe(
                Effect.provideService(
                  HttpClient.HttpClient,
                  HttpClient.mapRequest(authenticated, HttpClientRequest.prependUrl(baseUrl)),
                ),
              ),
            shellJobs: Effect.fn("OpenCode2Client.shellJobs")(function (sessionID: string) {
              return authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "shell", descendants: "true" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(ShellJobs)),
                );
            }),
            runningScripts: Effect.fn("OpenCode2Client.runningScripts")(function (
              sessionID: string,
            ) {
              return authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "codemode", status: "running" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(ScriptJobs)),
                );
            }),
            cancelScript: Effect.fn("OpenCode2Client.cancelScript")(function (id: string) {
              return authenticated
                .post(`${baseUrl}/api/experimental/job/${encodeURIComponent(id)}/cancel`)
                .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.asVoid);
            }),
            imageJobs: (sessionID: string) =>
              authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "image" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap((response) => response.json),
                  Effect.flatMap(decodeJobs),
                  Effect.map((page) =>
                    page.data.flatMap((item) => {
                      const job = decodeImageJob(item);
                      return Option.isSome(job) && job.value.sessionID === sessionID
                        ? [job.value]
                        : [];
                    }),
                  ),
                  Effect.mapError((cause) => new OpenCode2ImageError({ cause })),
                ),
            readImage: Effect.fn("OpenCode2Client.readImage")(
              function* (path: string, directory: string) {
                const mime = imagePreviewMime(paths.extname(path));
                if (mime === undefined)
                  return yield* new OpenCode2ImageError({ cause: "Unsupported image format" });
                const relative = paths.relative(directory, path);
                // OpenCode confines reads to the requested location, including its own temp images.
                const outside =
                  relative === ".." ||
                  relative.startsWith(`..${paths.sep}`) ||
                  paths.isAbsolute(relative);
                const location = outside ? paths.dirname(path) : directory;
                const file = outside ? paths.basename(path) : relative;
                const response = yield* authenticated
                  .get(`${baseUrl}/api/fs/read/${encodeURIComponent(file)}`, {
                    urlParams: { "location[directory]": location },
                  })
                  .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
                const bytes = yield* response.arrayBuffer;
                if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                  return yield* new OpenCode2ImageError({ cause: "Image exceeds preview limit" });
                return {
                  uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                  mime,
                };
              },
              Effect.timeout("10 seconds"),
              Effect.mapError((cause) => new OpenCode2ImageError({ cause })),
            ),
            events: readEvents.pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.mapRequest(authenticated, HttpClientRequest.prependUrl(baseUrl)).pipe(
                  HttpClient.timeout(SUBSCRIPTION_TIMEOUT),
                ),
              ),
            ),
          })),
        );
      }),
    });
  });

export const layer = Layer.effect(OpenCode2Client, make);

const quoteImageName = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/**
 * OpenCode rejects undecodable images before admitting anything to the inbox.
 * Only that specific rejection is safe to retry. Keep the message ID and delivery mode.
 */
export const promptWithImages = Effect.fnUntraced(function* (
  client: OpenCodeClient,
  input: Parameters<OpenCodeClient["session"]["prompt"]>[0],
  canRetry?: () => boolean,
) {
  let request = input;
  let files = input.files ?? [];
  while (true) {
    const result = yield* client.session.prompt(request).pipe(Effect.result);
    if (Result.isSuccess(result)) return;
    const error = result.failure;
    const sent = request.files;
    if (error._tag !== "InvalidRequestError" || error.field !== "files" || !sent)
      return yield* error;
    const index = sent.findIndex(
      ({ name }) => name !== undefined && error.message === `Image could not be decoded: ${name}`,
    );
    const name = files[index]?.name;
    if (name === undefined || canRetry?.() === false) return yield* error;
    // The error names a file, not its URI. Disambiguate once before dropping
    // anything and restore the original names when resubmitting the rest.
    if (sent.some((file, i) => i !== index && file.name === sent[index]!.name)) {
      request = {
        ...input,
        text: request.text,
        files: files.map((file, i) => ({ ...file, name: `${i + 1}. ${file.name}` })),
      };
      continue;
    }
    const notice = `[Image ${quoteImageName(name)} omitted: OpenCode could not decode it.]`;
    files = files.filter((_, i) => i !== index);
    request = {
      ...input,
      text: request.text ? `${request.text}\n\n${notice}` : notice,
      files: files.length > 0 ? files : undefined,
    };
  }
});

/** Send input only initially; cursor pages must omit order or OpenCode rejects them. */
export const paginate = <Input extends { readonly cursor?: unknown }, Item, E, R>(
  input: Input,
  list: (
    input: Input,
  ) => Effect.Effect<
    { readonly data: ReadonlyArray<Item>; readonly cursor: { readonly next?: Input["cursor"] } },
    E,
    R
  >,
): Stream.Stream<Item, E, R> =>
  Stream.paginate(input, (request) =>
    list(request).pipe(
      Effect.map(
        (page) =>
          [
            page.data,
            page.data.length === 0 || page.cursor.next === undefined
              ? Option.none()
              : Option.some({ ...request, order: undefined, cursor: page.cursor.next }),
          ] as const,
      ),
    ),
  );
