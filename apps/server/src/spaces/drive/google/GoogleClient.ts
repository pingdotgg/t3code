// The only code that talks to Google. Requests go to fixed hosts, never follow a redirect on
// their own and are never traced, so tokens and codes stay out of spans and errors.
import { SpaceDriveAccountId, SpaceDriveFileId } from "@t2code/contracts/spaces";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  GoogleApiError,
  GoogleDriveClient,
  type GoogleDocument,
  type GoogleDownload,
} from "../types.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DRIVE_URL = "https://www.googleapis.com/drive/v3";
const DOCS_URL = "https://docs.googleapis.com/v1/documents";
const IMAGE_HOST_SUFFIX = ".googleusercontent.com";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const REQUEST_TIMEOUT = Duration.seconds(30);
const DOWNLOAD_TIMEOUT = Duration.minutes(2);
const ATTEMPTS = 3;
const BACKOFF_MS = 500;
/** A longer wait is the caller's to schedule. */
const MAX_WAIT_MS = 10_000;
const MAX_REDIRECTS = 3;

const FILE_FIELDS = "id,name,mimeType,size,trashed,webViewLink";

type Reason = GoogleApiError["reason"];

const FileJson = Schema.Struct({
  id: SpaceDriveFileId,
  name: Schema.String,
  mimeType: Schema.String,
  size: Schema.optionalKey(Schema.String),
  trashed: Schema.optionalKey(Schema.Boolean),
  webViewLink: Schema.optionalKey(Schema.String),
});
const TokenJson = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number,
  refresh_token: Schema.optionalKey(Schema.NonEmptyString),
  scope: Schema.optionalKey(Schema.String),
});
const AboutJson = Schema.Struct({
  user: Schema.Struct({
    permissionId: SpaceDriveAccountId,
    emailAddress: Schema.optionalKey(Schema.String),
    displayName: Schema.optionalKey(Schema.String),
  }),
});
const StartTokenJson = Schema.Struct({ startPageToken: Schema.NonEmptyString });
const ChangesJson = Schema.Struct({
  changes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        fileId: Schema.optionalKey(SpaceDriveFileId),
        removed: Schema.optionalKey(Schema.Boolean),
        file: Schema.optionalKey(FileJson),
      }),
    ),
  ),
  nextPageToken: Schema.optionalKey(Schema.String),
  newStartPageToken: Schema.optionalKey(Schema.String),
});
const Body = Schema.Struct({ content: Schema.Array(Schema.Unknown) });
interface TabJson {
  readonly tabProperties?: { readonly tabId?: string };
  readonly documentTab?: { readonly body: typeof Body.Type };
  readonly childTabs?: ReadonlyArray<TabJson>;
}
const Tab: Schema.Codec<TabJson> = Schema.Struct({
  tabProperties: Schema.optionalKey(Schema.Struct({ tabId: Schema.optionalKey(Schema.String) })),
  documentTab: Schema.optionalKey(Schema.Struct({ body: Body })),
  childTabs: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<TabJson> => Tab))),
});
const DocumentJson = Schema.Struct({
  documentId: Schema.String,
  revisionId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  tabs: Schema.optionalKey(Schema.Array(Tab)),
  body: Schema.optionalKey(Body),
});
const BatchUpdateJson = Schema.Struct({
  writeControl: Schema.Struct({ requiredRevisionId: Schema.NonEmptyString }),
});
const ErrorJson = Schema.Struct({
  error: Schema.Union([
    Schema.String,
    Schema.Struct({
      message: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.String),
      errors: Schema.optionalKey(
        Schema.Array(Schema.Struct({ reason: Schema.optionalKey(Schema.String) })),
      ),
      details: Schema.optionalKey(
        Schema.Array(Schema.Struct({ reason: Schema.optionalKey(Schema.String) })),
      ),
    }),
  ]),
});

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorJson));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const fail = (
  operation: string,
  reason: Reason,
  extra?: { readonly status?: number; readonly retryAfterMs?: number },
) => new GoogleApiError({ operation, reason, ...extra });

const classify = (operation: string, status: number, body: string): Reason => {
  const error = Option.getOrUndefined(decodeError(body))?.error;
  if (typeof error === "string") {
    if (error === "invalid_grant") return "invalid_grant";
    if (error === "invalid_client" || error === "unauthorized_client") return "invalid_client";
  }
  const detail = typeof error === "object" ? error : undefined;
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  if (status === 401) return "unauthorized";
  if (status === 404) return "not_found";
  if (status === 403) {
    const reasons = detail?.errors?.map((entry) => entry.reason) ?? [];
    // Drive sends its quota refusals as 403s, which would otherwise read as lost access.
    if (reasons.some((reason) => /(ateLimit|^dailyLimit)Exceeded$/.test(reason ?? "")))
      return "rate_limited";
    if (detail?.status === "RESOURCE_EXHAUSTED") return "rate_limited";
    // The user's own Google project has not turned the Drive or Docs API on.
    if (
      reasons.includes("accessNotConfigured") ||
      detail?.details?.some((entry) => entry.reason === "SERVICE_DISABLED")
    )
      return "api_disabled";
    return "forbidden";
  }
  if (operation === "batchUpdate" && status === 400 && /revision/i.test(detail?.message ?? ""))
    return "revision_mismatch";
  return "invalid_response";
};

const retryAfter = (response: HttpClientResponse.HttpClientResponse) => {
  const seconds = Number(response.headers["retry-after"]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
};

/** The body, or a `too_large` failure as soon as it passes `maxBytes`; no more is read. */
const capped = (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) =>
  Stream.suspend(() => {
    let size = 0;
    return response.stream.pipe(
      Stream.mapError(() => fail(operation, "unavailable")),
      Stream.mapEffect((chunk) => {
        size += chunk.byteLength;
        return size > maxBytes ? Effect.fail(fail(operation, "too_large")) : Effect.succeed(chunk);
      }),
    );
  });

const readText = (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) =>
  capped(operation, response, maxBytes).pipe(
    Stream.decodeText,
    Stream.runFold(
      () => "",
      (text, part) => text + part,
    ),
  );

/** An https address on a Google content host; anything else is not fetched. */
const imageUrl = (value: string) => {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" &&
    url.hostname.endsWith(IMAGE_HOST_SUFFIX) &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
    ? url
    : undefined;
};

/** A tab as sent, unknown element kinds included. */
interface RawTab {
  readonly tabProperties?: { readonly tabId?: string };
  readonly documentTab?: Partial<GoogleDocument>;
  readonly childTabs?: ReadonlyArray<RawTab>;
}

const allTabs = (tabs: ReadonlyArray<RawTab>): ReadonlyArray<RawTab> =>
  tabs.flatMap((tab) => [tab, ...allTabs(tab.childTabs ?? [])]);

/** Ranges in a request are read in the first tab unless they name theirs. */
const inTab = (value: Schema.Json, tabId: string): Schema.Json => {
  if (Array.isArray(value)) return value.map((item) => inTab(item, tabId));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const next = inTab(child, tabId);
      return [
        key,
        key === "location" || key === "range" || key === "tableStartLocation"
          ? { ...(next as object), tabId }
          : next,
      ];
    }),
  );
};

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;

  /** Runs `onResponse` on a 2xx or 3xx answer; retries 429 and 5xx a bounded number of times. */
  const send = <A>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    onResponse: (
      response: HttpClientResponse.HttpClientResponse,
    ) => Effect.Effect<A, GoogleApiError>,
    timeout: Duration.Duration = REQUEST_TIMEOUT,
  ): Effect.Effect<A, GoogleApiError> => {
    const once = http.execute(request).pipe(
      Effect.mapError(() => fail(operation, "unavailable")),
      Effect.flatMap((response) => {
        if (response.status < 400) return onResponse(response);
        return readText(operation, response, MAX_ERROR_BYTES).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((body) => {
            const wait = retryAfter(response);
            return Effect.fail(
              fail(operation, classify(operation, response.status, body), {
                status: response.status,
                ...(wait === undefined ? {} : { retryAfterMs: wait }),
              }),
            );
          }),
        );
      }),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(fail(operation, "unavailable")),
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    const attempt = (n: number): Effect.Effect<A, GoogleApiError> =>
      once.pipe(
        Effect.catch((error) => {
          const retryable =
            error.status !== undefined && (error.reason === "rate_limited" || error.status >= 500);
          const wait = Math.max(error.retryAfterMs ?? 0, BACKOFF_MS * 2 ** n);
          return retryable && n + 1 < ATTEMPTS && wait <= MAX_WAIT_MS
            ? Effect.sleep(Duration.millis(wait)).pipe(Effect.andThen(attempt(n + 1)))
            : Effect.fail(error);
        }),
      );
    return attempt(0);
  };

  const json = <S extends Schema.Constraint & { readonly DecodingServices: never }>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    schema: S,
    maxBytes = MAX_JSON_BYTES,
  ) => {
    const decode = Schema.decodeUnknownOption(schema);
    return send(operation, HttpClientRequest.acceptJson(request), (response) =>
      response.status >= 300
        ? Effect.fail(fail(operation, "invalid_response", { status: response.status }))
        : readText(operation, response, maxBytes).pipe(
            Effect.flatMap((text) => {
              const raw = decodeJsonText(text);
              const value = Option.flatMap(raw, decode);
              return Option.isSome(value) && Option.isSome(raw)
                ? Effect.succeed({ value: value.value, raw: raw.value })
                : Effect.fail(fail(operation, "invalid_response"));
            }),
          ),
    );
  };

  const get = (url: string, accessToken: Redacted.Redacted<string>) =>
    HttpClientRequest.bearerToken(HttpClientRequest.get(url), Redacted.value(accessToken));
  const post = (url: string, accessToken: Redacted.Redacted<string>, body: unknown) =>
    HttpClientRequest.bearerToken(HttpClientRequest.post(url), Redacted.value(accessToken)).pipe(
      HttpClientRequest.bodyText(encodeJson(body), "application/json"),
    );

  const fileUrl = (operation: string, base: string, fileId: string) =>
    /^[\w-]+$/.test(fileId)
      ? Effect.succeed(`${base}/${fileId}`)
      : Effect.fail(fail(operation, "not_found"));

  const toFile = (file: typeof FileJson.Type) => ({
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    ...(file.size === undefined ? {} : { size: Number(file.size) }),
    trashed: file.trashed === true,
    ...(file.webViewLink === undefined ? {} : { webViewLink: file.webViewLink }),
  });

  const tokenRequest = (operation: string, form: Record<string, string>) =>
    json(
      operation,
      HttpClientRequest.post(TOKEN_URL).pipe(HttpClientRequest.bodyUrlParams(form)),
      TokenJson,
    ).pipe(Effect.map(({ value }) => value));

  /** Spools to a scoped temp file, so a large body is held in memory once. */
  const spool = Effect.fn("GoogleDriveClient.spool")(
    function* (
      operation: string,
      response: HttpClientResponse.HttpClientResponse,
      maxBytes: number,
    ) {
      if (Number(response.headers["content-length"] ?? 0) > maxBytes)
        return yield* fail(operation, "too_large");
      const path = yield* fileSystem.makeTempFileScoped({ prefix: "t2-drive-" });
      yield* Stream.run(capped(operation, response, maxBytes), fileSystem.sink(path));
      return {
        bytes: yield* fileSystem.readFile(path),
        contentType: response.headers["content-type"] ?? "application/octet-stream",
      };
    },
    (effect, operation) =>
      effect.pipe(
        Effect.catchTags({ PlatformError: () => Effect.fail(fail(operation, "unavailable")) }),
        Effect.scoped,
      ),
  );

  /** Follows redirects by hand: only to content hosts, and never carrying the token there. */
  const download = Effect.fn("GoogleDriveClient.download")(function* (
    operation: string,
    first: HttpClientRequest.HttpClientRequest,
    maxBytes: number,
  ) {
    let request = first;
    for (let redirects = 0; ; redirects++) {
      const result = yield* send<GoogleDownload | URL>(
        operation,
        request,
        (response) => {
          if (response.status < 300) return spool(operation, response, maxBytes);
          const next = imageUrl(response.headers.location ?? "");
          return next === undefined || redirects >= MAX_REDIRECTS
            ? Effect.fail(fail(operation, "invalid_response", { status: response.status }))
            : Effect.succeed(next);
        },
        DOWNLOAD_TIMEOUT,
      );
      if (!(result instanceof URL)) return result;
      request = HttpClientRequest.get(result.href);
    }
  });

  const exchangeCode = Effect.fn("GoogleDriveClient.exchangeCode")(function* (
    input: Parameters<GoogleDriveClient["Service"]["exchangeCode"]>[0],
  ) {
    const token = yield* tokenRequest("exchangeCode", {
      grant_type: "authorization_code",
      client_id: input.clientId,
      client_secret: Redacted.value(input.clientSecret),
      code: Redacted.value(input.code),
      code_verifier: Redacted.value(input.codeVerifier),
      redirect_uri: input.redirectUri,
    });
    if (token.refresh_token === undefined) return yield* fail("exchangeCode", "invalid_response");
    return {
      accessToken: Redacted.make(token.access_token),
      expiresInSeconds: token.expires_in,
      refreshToken: Redacted.make(token.refresh_token),
      scope: token.scope ?? "",
    };
  });

  const refresh = Effect.fn("GoogleDriveClient.refresh")(function* (
    input: Parameters<GoogleDriveClient["Service"]["refresh"]>[0],
  ) {
    const token = yield* tokenRequest("refresh", {
      grant_type: "refresh_token",
      client_id: input.clientId,
      client_secret: Redacted.value(input.clientSecret),
      refresh_token: Redacted.value(input.refreshToken),
    });
    return {
      accessToken: Redacted.make(token.access_token),
      expiresInSeconds: token.expires_in,
    };
  });

  const revoke = Effect.fn("GoogleDriveClient.revoke")(function* (
    token: Redacted.Redacted<string>,
  ) {
    yield* send(
      "revoke",
      HttpClientRequest.post(REVOKE_URL).pipe(
        HttpClientRequest.bodyUrlParams({ token: Redacted.value(token) }),
      ),
      () => Effect.void,
    );
  });

  const about = Effect.fn("GoogleDriveClient.about")(function* (
    accessToken: Redacted.Redacted<string>,
  ) {
    const {
      value: { user },
    } = yield* json(
      "about",
      get(`${DRIVE_URL}/about?fields=user(permissionId,emailAddress,displayName)`, accessToken),
      AboutJson,
    );
    return {
      accountId: user.permissionId,
      label: (user.emailAddress ?? user.displayName ?? "Google account").slice(0, 500),
    };
  });

  const fileMetadata = Effect.fn("GoogleDriveClient.fileMetadata")(function* (
    accessToken: Redacted.Redacted<string>,
    fileId: SpaceDriveFileId,
  ) {
    const url = yield* fileUrl("fileMetadata", `${DRIVE_URL}/files`, fileId);
    const { value } = yield* json(
      "fileMetadata",
      get(`${url}?fields=${FILE_FIELDS}&supportsAllDrives=true`, accessToken),
      FileJson,
    );
    return toFile(value);
  });

  const changesStartToken = Effect.fn("GoogleDriveClient.changesStartToken")(function* (
    accessToken: Redacted.Redacted<string>,
  ) {
    const { value } = yield* json(
      "changesStartToken",
      get(`${DRIVE_URL}/changes/startPageToken?supportsAllDrives=true`, accessToken),
      StartTokenJson,
    );
    return value.startPageToken;
  });

  const changes = Effect.fn("GoogleDriveClient.changes")(function* (
    accessToken: Redacted.Redacted<string>,
    pageToken: string,
  ) {
    const query = new URLSearchParams({
      pageToken,
      pageSize: "100",
      includeRemoved: "true",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
    });
    const { value } = yield* json(
      "changes",
      get(`${DRIVE_URL}/changes?${query}`, accessToken),
      ChangesJson,
    );
    return {
      // Changes to a shared drive itself name no file.
      changes: (value.changes ?? []).flatMap((change) =>
        change.fileId === undefined
          ? []
          : [
              {
                fileId: change.fileId,
                removed: change.removed === true,
                ...(change.file === undefined ? {} : { file: toFile(change.file) }),
              },
            ],
      ),
      ...(value.nextPageToken === undefined ? {} : { nextPageToken: value.nextPageToken }),
      ...(value.newStartPageToken === undefined
        ? {}
        : { newStartPageToken: value.newStartPageToken }),
    };
  });

  const getDocument = Effect.fn("GoogleDriveClient.getDocument")(function* (
    accessToken: Redacted.Redacted<string>,
    fileId: SpaceDriveFileId,
    tabId?: string,
  ) {
    const url = yield* fileUrl("getDocument", DOCS_URL, fileId);
    const { value, raw } = yield* json(
      "getDocument",
      get(`${url}?includeTabsContent=true`, accessToken),
      DocumentJson,
      MAX_DOCUMENT_BYTES,
    );
    // The raw JSON keeps element kinds the model does not know, so they can be locked.
    const { tabs, ...document } = raw as GoogleDocument & { readonly tabs?: Array<RawTab> };
    const found = allTabs(tabs ?? []);
    const tab =
      tabId === undefined ? found[0] : found.find((item) => item.tabProperties?.tabId === tabId);
    const read = { ...document, ...tab?.documentTab };
    if ((tabId !== undefined && !tab) || read.body === undefined)
      return yield* fail("getDocument", "invalid_response");
    const readTab = tab?.tabProperties?.tabId;
    // Google sends no revisionId to a viewer who cannot edit.
    return {
      ...read,
      body: read.body,
      ...(readTab === undefined ? {} : { tabId: readTab }),
      revisionId: value.revisionId ?? "",
      title: value.title ?? "",
    };
  });

  const batchUpdate = Effect.fn("GoogleDriveClient.batchUpdate")(function* (
    accessToken: Redacted.Redacted<string>,
    input: Parameters<GoogleDriveClient["Service"]["batchUpdate"]>[1],
  ) {
    // An unconditional write could overwrite an edit that was never read.
    if (input.requiredRevisionId === "") return yield* fail("batchUpdate", "forbidden");
    const url = yield* fileUrl("batchUpdate", DOCS_URL, input.fileId);
    const { value } = yield* json(
      "batchUpdate",
      post(`${url}:batchUpdate`, accessToken, {
        requests:
          input.tabId === undefined
            ? input.requests
            : input.requests.map((request) => inTab(request, input.tabId!)),
        writeControl: { requiredRevisionId: input.requiredRevisionId },
      }),
      BatchUpdateJson,
    );
    return { revisionId: value.writeControl.requiredRevisionId };
  });

  const downloadFile = Effect.fn("GoogleDriveClient.downloadFile")(function* (
    accessToken: Redacted.Redacted<string>,
    input: Parameters<GoogleDriveClient["Service"]["downloadFile"]>[1],
  ) {
    const url = yield* fileUrl("downloadFile", `${DRIVE_URL}/files`, input.fileId);
    return yield* download(
      "downloadFile",
      get(`${url}?alt=media&supportsAllDrives=true`, accessToken),
      input.maxBytes,
    );
  });

  // A contentUri already carries its own access, so the token is not sent with it.
  const downloadImage = Effect.fn("GoogleDriveClient.downloadImage")(function* (
    _accessToken: Redacted.Redacted<string>,
    input: Parameters<GoogleDriveClient["Service"]["downloadImage"]>[1],
  ) {
    const url = imageUrl(input.contentUri);
    if (url === undefined) return yield* fail("downloadImage", "forbidden");
    return yield* download("downloadImage", HttpClientRequest.get(url.href), input.maxBytes);
  });

  return GoogleDriveClient.of({
    exchangeCode,
    refresh,
    revoke,
    about,
    fileMetadata,
    changesStartToken,
    changes,
    getDocument,
    batchUpdate,
    downloadFile,
    downloadImage,
  });
});

export const layer = Layer.effect(GoogleDriveClient, make);
