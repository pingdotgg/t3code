import {
  GUEST_ACTION_ROUTE,
  GUEST_ATTACHMENT_ROUTE,
  GUEST_COMMAND_OUTPUT_ROUTE,
  GUEST_HISTORY_ROUTE,
  GUEST_FULL_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  GUEST_ITEM_ROUTE,
  GUEST_MEDIA_ROUTE,
  GUEST_RENDER_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GUEST_SKILLS_ROUTE,
  GUEST_MESSAGE_MAX_ATTACHMENT_BYTES,
  GUEST_MESSAGE_MAX_ATTACHMENTS,
  GuestActionRequest,
  type GuestSharePermission,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  GuestRedeemRequest,
  GuestStreamEvent,
  GuestSubmitRequest,
  guestSessionCookieName,
  isProviderSendTurnSupportedImageMimeType,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse, Multipart } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { htmlRenderFileName } from "@t3tools/shared/htmlRender";

import { eventStreamResponse } from "../eventStreamResponse.ts";
import { assetFileResponse, downloadContentDisposition } from "../http.ts";
import type { GuestUpload } from "./guestAttachments.ts";
import { GuestShareAccessError, GuestShareService } from "./GuestShareService.ts";

const NO_STORE = { "cache-control": "no-store" };
// A file never runs as a page on this origin, whatever its bytes.
const FILE_HEADERS = {
  ...NO_STORE,
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

const decodeRedeem = Schema.decodeUnknownOption(GuestRedeemRequest);
const decodeAction = Schema.decodeUnknownOption(GuestActionRequest);
const decodeModelField = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const decodeSubmit = Schema.decodeUnknownOption(GuestSubmitRequest);
// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);
const encodeOutputFrame = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CommandOutputFrame),
);
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));

const errorStatus: Record<GuestShareAccessError["reason"], number> = {
  invalid: 403,
  view_only: 403,
  inactive: 403,
  unavailable: 403,
  forbidden: 403,
  policy_blocked: 403,
  empty: 400,
  too_long: 400,
  too_many_files: 400,
  too_large: 400,
  unsupported_file: 400,
  used: 409,
  busy: 409,
  stale_page: 409,
  rejected: 409,
  files_busy: 409,
  steer_blocked: 409,
};

const errorResponse = (error: GuestShareAccessError) =>
  HttpServerResponse.json(
    { reason: error.reason, message: error.message },
    { status: errorStatus[error.reason], headers: NO_STORE },
  );

const badRequest = HttpServerResponse.json(
  { reason: "invalid", message: "The request was not valid." },
  { status: 400, headers: NO_STORE },
);

const sessionFor = (request: HttpServerRequest.HttpServerRequest, shareId: string | null) =>
  shareId === null ? "" : (request.cookies[guestSessionCookieName(shareId)] ?? "");

const requestedShareId = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(request.url.split("?", 2)[1] ?? "").get(GUEST_SHARE_PARAM);

/** The session for the share the request names in `?share=`. */
const sessionToken = Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
  sessionFor(request, requestedShareId(request)),
);

/** The `?item=` a per-item route names. */
const itemParam = Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
  new URLSearchParams(request.url.split("?", 2)[1] ?? "").get("item"),
);

const REDEEM_JSON_MAX_BODY_BYTES = 64 * 1024;
const MESSAGE_TEXT_MAX_BYTES = 1024 * 1024;
const GUEST_SESSION_COOKIE_MAX_AGE = Duration.days(400);
const readJson = Effect.fn("GuestHttp.readJson")(function* (maxBytes: number) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // A declared length over the cap is refused before reading; chunked bodies hit the reader cap.
  if (Number(request.headers["content-length"] ?? "0") > maxBytes) {
    return yield* new GuestShareAccessError({ reason: "too_large" });
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.catchTags({
      HttpServerError: (cause) =>
        cause.reason._tag === "RequestParseError" && cause.reason.reason === "BodyTooLarge"
          ? Effect.fail(new GuestShareAccessError({ reason: "too_large", cause }))
          : Effect.succeed(null),
    }),
  );
});

const sessionResponse = Effect.fn("GuestHttp.sessionResponse")(function* (
  shareId: string,
  token: string,
  expiresAt: string | null,
) {
  const maxAge =
    expiresAt === null
      ? GUEST_SESSION_COOKIE_MAX_AGE
      : Duration.millis(
          Math.min(
            Duration.toMillis(GUEST_SESSION_COOKIE_MAX_AGE),
            Math.max(0, Date.parse(expiresAt) - DateTime.toEpochMillis(yield* DateTime.now)),
          ),
        );
  return yield* HttpServerResponse.empty({ status: 204, headers: NO_STORE }).pipe(
    HttpServerResponse.setCookie(guestSessionCookieName(shareId), token, {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: GUEST_ROUTE_PREFIX,
      maxAge,
    }),
  );
});

const redeemRoute = HttpRouter.add(
  "POST",
  `${GUEST_ROUTE_PREFIX}/redeem`,
  Effect.gen(function* () {
    const body = decodeRedeem(yield* readJson(REDEEM_JSON_MAX_BODY_BYTES));
    if (body._tag === "None") return yield* badRequest;
    const guestShares = yield* GuestShareService;
    const { token, shareId, expiresAt } = yield* guestShares.redeem(body.value);
    return yield* sessionResponse(shareId, token, expiresAt);
  }).pipe(Effect.catchTags({ GuestShareAccessError: errorResponse })),
);

// The parser stops a request with too many parts or bytes before it reaches the disk; the
// service checks the exact limits and types.
const APPROVAL_UPLOAD_LIMITS = Multipart.limitsServices({
  maxParts: GUEST_MESSAGE_MAX_ATTACHMENTS + 4,
  maxFileSize: GUEST_MESSAGE_MAX_ATTACHMENT_BYTES,
  maxFieldSize: MESSAGE_TEXT_MAX_BYTES,
  maxTotalSize: GUEST_MESSAGE_MAX_ATTACHMENT_BYTES + MESSAGE_TEXT_MAX_BYTES,
  // By default a JSON part is read as a field, which would drop a guest's `.json` file.
  fieldMimeTypes: [],
});

const FULL_UPLOAD_LIMITS = Multipart.limitsServices({
  maxParts: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 8,
  maxFileSize: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  maxFieldSize: MESSAGE_TEXT_MAX_BYTES,
  maxTotalSize: GUEST_FULL_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES + MESSAGE_TEXT_MAX_BYTES,
  fieldMimeTypes: [],
});

/** A message as JSON (text only), or as multipart form data with `file` parts. */
const readSubmission = Effect.fn("GuestHttp.readSubmission")(function* (
  permission: GuestSharePermission,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!request.headers["content-type"]?.startsWith("multipart/form-data")) {
    const body = decodeSubmit(yield* readJson(MESSAGE_TEXT_MAX_BYTES));
    return body._tag === "None" ? null : { fields: body.value, uploads: [] };
  }
  const parts = yield* request.multipart.pipe(
    Effect.provideContext(permission === "full" ? FULL_UPLOAD_LIMITS : APPROVAL_UPLOAD_LIMITS),
    Effect.mapError(
      (error) =>
        new GuestShareAccessError({
          cause: error,
          reason:
            error.reason._tag === "TooManyParts"
              ? "too_many_files"
              : error.reason._tag === "Parse"
                ? "rejected"
                : "too_large",
        }),
    ),
  );
  const text = parts.text ?? "";
  const selection =
    parts.modelSelection === undefined ? undefined : decodeModelField(parts.modelSelection);
  if (selection?._tag === "None") return null;
  const fields = decodeSubmit({
    shareId: parts.shareId,
    dispatchMode: parts.dispatchMode,
    deliveryIntent: parts.deliveryIntent,
    explicitQueue: parts.explicitQueue === "true" ? true : parts.explicitQueue,
    modelSelection: selection?.value,
    // Form data sends every line break as CRLF; the textarea gave the guest LF.
    text: typeof text === "string" ? text.replaceAll("\r\n", "\n") : text,
  });
  if (fields._tag === "None") return null;
  const files = parts.file;
  const uploads: ReadonlyArray<GuestUpload> = Array.isArray(files)
    ? files.filter(Multipart.isPersistedFile).map(({ name, contentType, path }) => ({
        name,
        contentType,
        path,
      }))
    : [];
  return { fields: fields.value, uploads };
});

const submitRoute = HttpRouter.add(
  "POST",
  `${GUEST_ROUTE_PREFIX}/messages`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const guestShares = yield* GuestShareService;
    // Only a verified session can make the server parse and store uploads.
    const shareId = requestedShareId(request);
    const session = sessionFor(request, shareId);
    const { permission } = yield* guestShares.check(session, "submit");
    const submission = yield* readSubmission(permission);
    if (submission === null || submission.fields.shareId !== shareId) return yield* badRequest;
    yield* guestShares.submit(session, submission.fields, submission.uploads);
    return HttpServerResponse.empty({ status: 204, headers: NO_STORE });
  }).pipe(
    Effect.catchTags({ GuestShareAccessError: errorResponse }),
    // The parser's temporary files are removed once the response is ready.
    Effect.scoped,
  ),
);

const actionRoute = HttpRouter.add(
  "POST",
  GUEST_ACTION_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const guestShares = yield* GuestShareService;
    const shareId = requestedShareId(request);
    const session = sessionFor(request, shareId);
    const { permission } = yield* guestShares.check(session);
    if (permission !== "full") {
      return yield* new GuestShareAccessError({ reason: "forbidden" });
    }
    const fields = decodeAction(yield* readJson(MESSAGE_TEXT_MAX_BYTES));
    if (fields._tag === "None" || fields.value.shareId !== shareId) return yield* badRequest;
    yield* guestShares.act(session, fields.value);
    return HttpServerResponse.empty({ status: 204, headers: NO_STORE });
  }).pipe(Effect.catchTags({ GuestShareAccessError: errorResponse })),
);

const streamRoute = HttpRouter.add(
  "GET",
  `${GUEST_ROUTE_PREFIX}/stream`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
    const compactTurnItems = params.get("compactTurnItems") === "1";
    const dedupeBodies = params.get("dedupeBodies") === "1";
    const compactIds = params.get("compactIds") === "1";
    const textDeltas = params.get("textDeltas") === "1";
    const compactItemBodies = params.get("compactItemBodies") === "1";
    const pruneOffWindowMessages = params.get("pruneOffWindowMessages") === "1";
    const guestShares = yield* GuestShareService;
    return yield* guestShares
      .stream(yield* sessionToken, {
        compactTurnItems,
        dedupeBodies,
        compactIds,
        textDeltas,
        compactItemBodies,
        pruneOffWindowMessages,
      })
      .pipe(
        Effect.map((events) => eventStreamResponse(events, encodeStreamEvent)),
        Effect.catchTags({ GuestShareAccessError: errorResponse }),
      );
  }),
);

// Lets a returning guest skip the name form when this browser already joined the share.
const sessionRoute = HttpRouter.add(
  "GET",
  `${GUEST_ROUTE_PREFIX}/session`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const guestShares = yield* GuestShareService;
    const shareId = requestedShareId(request);
    const session = sessionFor(request, shareId);
    const { expiresAt } = yield* guestShares.check(session);
    return shareId === null
      ? yield* badRequest
      : yield* sessionResponse(shareId, session, expiresAt);
  }).pipe(Effect.catchTags({ GuestShareAccessError: errorResponse })),
);

// The response carries the asset route's sandbox CSP: the page gets an opaque origin, so its
// scripts cannot send the guest cookie or call these routes as the guest.
const renderRoute = HttpRouter.add(
  "GET",
  GUEST_RENDER_ROUTE,
  Effect.gen(function* () {
    const itemId = yield* itemParam;
    if (!itemId) return yield* badRequest;
    const guestShares = yield* GuestShareService;
    return yield* guestShares.render(yield* sessionToken, itemId).pipe(
      Effect.flatMap(({ path, title }) =>
        assetFileResponse({ path, mimeType: "text/html", fileName: htmlRenderFileName(title) }),
      ),
      // Each load re-checks the share, so a closed, replaced, or expired link stops it at once.
      Effect.map((response) => HttpServerResponse.setHeaders(response, NO_STORE)),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
    );
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  GUEST_ITEM_ROUTE,
  Effect.gen(function* () {
    const itemId = yield* itemParam;
    if (!itemId) return yield* badRequest;
    const guestShares = yield* GuestShareService;
    return yield* guestShares.item(yield* sessionToken, itemId).pipe(
      Effect.flatMap((result) =>
        encodeItem(result).pipe(
          Effect.mapError((cause) => new GuestShareAccessError({ reason: "unavailable", cause })),
        ),
      ),
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
    );
  }),
);

const skillsRoute = HttpRouter.add(
  "GET",
  GUEST_SKILLS_ROUTE,
  Effect.gen(function* () {
    const guestShares = yield* GuestShareService;
    return yield* guestShares.skills(yield* sessionToken).pipe(
      Effect.map((skills) => HttpServerResponse.jsonUnsafe(skills, { headers: NO_STORE })),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  GUEST_HISTORY_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
    const cursor = params.get("cursor");
    if (!cursor) return yield* badRequest;
    const compactIds = params.get("compactIds") === "1";
    const compactItemBodies = params.get("compactItemBodies") === "1";
    const guestShares = yield* GuestShareService;
    return yield* guestShares.history(yield* sessionToken, cursor, { compactItemBodies }).pipe(
      Effect.flatMap((page) =>
        encodeHistoryPage(compactIds ? { ...page, idTable: true as const } : page).pipe(
          Effect.mapError((cause) => new GuestShareAccessError({ reason: "unavailable", cause })),
        ),
      ),
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
    );
  }),
);

// Ends when the command settles; the page closes its EventSource on that last frame, so the
// browser does not reconnect.
const commandOutputRoute = HttpRouter.add(
  "GET",
  GUEST_COMMAND_OUTPUT_ROUTE,
  Effect.gen(function* () {
    const itemId = yield* itemParam;
    if (!itemId) return yield* badRequest;
    const guestShares = yield* GuestShareService;
    return yield* guestShares.commandOutput(yield* sessionToken, itemId).pipe(
      Effect.map((frames) => eventStreamResponse(frames, encodeOutputFrame)),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
    );
  }),
);

// Images of the four checked types load inline; anything else downloads as bytes, so a guest's
// HTML or SVG never renders as a page on this origin.
const attachmentRoute = HttpRouter.add(
  "GET",
  GUEST_ATTACHMENT_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const attachmentId = new URLSearchParams(request.url.split("?", 2)[1] ?? "").get("id");
    if (!attachmentId) return yield* badRequest;
    const guestShares = yield* GuestShareService;
    return yield* guestShares.attachment(yield* sessionToken, attachmentId).pipe(
      Effect.flatMap(({ path, attachment }) =>
        HttpServerResponse.file(path, {
          headers: {
            ...FILE_HEADERS,
            ...(attachment.type === "image" &&
            isProviderSendTurnSupportedImageMimeType(attachment.mimeType)
              ? { "content-type": attachment.mimeType }
              : {
                  "content-type": "application/octet-stream",
                  "content-disposition": downloadContentDisposition(attachment.name),
                }),
          },
        }),
      ),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500, headers: NO_STORE })),
    );
  }),
);

// Only an image an agent reply shows loads; anything else on the host is refused.
const mediaRoute = HttpRouter.add(
  "GET",
  GUEST_MEDIA_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const path = new URLSearchParams(request.url.split("?", 2)[1] ?? "").get("path");
    if (!path) return yield* badRequest;
    const guestShares = yield* GuestShareService;
    return yield* guestShares.media(yield* sessionToken, path).pipe(
      Effect.flatMap(({ path, mimeType }) =>
        HttpServerResponse.file(path, { headers: { ...FILE_HEADERS, "content-type": mimeType } }),
      ),
      Effect.catchTags({ GuestShareAccessError: errorResponse }),
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500, headers: NO_STORE })),
    );
  }),
);

export const layer = Layer.mergeAll(
  redeemRoute,
  sessionRoute,
  submitRoute,
  actionRoute,
  streamRoute,
  renderRoute,
  itemRoute,
  skillsRoute,
  historyRoute,
  commandOutputRoute,
  attachmentRoute,
  mediaRoute,
);
