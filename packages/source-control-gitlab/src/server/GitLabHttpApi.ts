import { VcsProcessExitError } from "@t3tools/contracts";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as GitLabCredentials from "./GitLabCredentials.ts";
import {
  GitLabCliAuthenticationError,
  GitLabCliCommandError,
  GitLabCliRateLimitError,
  type GitLabCliError,
} from "./gitLabCliErrors.ts";
import { isEndpointLimit } from "./gitLabCliHelpers.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class GitLabHttpRedirectLimitError extends Schema.TaggedError<GitLabHttpRedirectLimitError>()(
  "GitLabHttpRedirectLimitError",
  { message: Schema.String },
) {}

export interface GitLabHttpApiRequestInput {
  readonly cwd: string;
  readonly credential: GitLabCredentials.GitLabCredential;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly fullPath?: string | undefined;
}

export class GitLabHttpApi extends Context.Service<
  GitLabHttpApi,
  {
    readonly executeApi: (
      input: GitLabHttpApiRequestInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, GitLabCliError>;
  }
>()("@t3tools/source-control-gitlab/server/GitLabHttpApi") {}

interface ParsedGlabApiArgs {
  readonly endpoint: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  readonly includeHeaders: boolean;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly useStdinAsBody: boolean;
  readonly fields: Readonly<Record<string, string>>;
}

function parseFieldAssignment(
  pair: string,
  stdin: string | undefined,
): readonly [string, string] | null {
  const index = pair.indexOf("=");
  if (index <= 0) return null;
  const key = pair.slice(0, index);
  const rawValue = pair.slice(index + 1);
  return [key, rawValue === "@-" && stdin !== undefined ? stdin : rawValue];
}

function parseHeaderLine(line: string): readonly [string, string] | null {
  const index = line.indexOf(":");
  if (index <= 0) return null;
  const name = line.slice(0, index).trim();
  const value = line.slice(index + 1).trim();
  return name.length > 0 ? [name, value] : null;
}

function parseGlabApiArgs(
  args: ReadonlyArray<string>,
  stdin: string | undefined,
): ParsedGlabApiArgs | null {
  let index = args[0] === "api" ? 1 : 0;
  let endpoint: string | undefined;
  let explicitMethod: ParsedGlabApiArgs["method"] | undefined;
  let includeHeaders = false;
  let useStdinAsBody = false;
  const headers: Array<readonly [string, string]> = [];
  const fields: Record<string, string> = {};

  while (index < args.length) {
    const token = args[index]!;
    if (token === "--include" || token === "-i") {
      includeHeaders = true;
      index += 1;
      continue;
    }
    if (token === "--hostname") {
      index += 2;
      continue;
    }
    if (token === "--method" || token === "-X") {
      const value = args[index + 1]?.toUpperCase();
      if (
        value === "GET" ||
        value === "POST" ||
        value === "PUT" ||
        value === "PATCH" ||
        value === "DELETE" ||
        value === "HEAD"
      ) {
        explicitMethod = value;
      }
      index += 2;
      continue;
    }
    if (token === "--header" || token === "-H") {
      const parsed = args[index + 1] ? parseHeaderLine(args[index + 1]!) : null;
      if (parsed) headers.push(parsed);
      index += 2;
      continue;
    }
    if (token === "--input") {
      if (args[index + 1] === "-") useStdinAsBody = true;
      index += 2;
      continue;
    }
    if (token === "--raw-field" || token === "-f" || token === "--field" || token === "-F") {
      const parsed = args[index + 1] ? parseFieldAssignment(args[index + 1]!, stdin) : null;
      if (parsed) fields[parsed[0]] = parsed[1];
      index += 2;
      continue;
    }
    if (!token.startsWith("-") && endpoint === undefined) {
      endpoint = token;
    }
    index += 1;
  }

  if (endpoint === undefined) return null;
  const hasFields = Object.keys(fields).length > 0;
  const method = explicitMethod ?? (useStdinAsBody || hasFields ? "POST" : "GET");
  return { endpoint, method, includeHeaders, headers, useStdinAsBody, fields };
}

const decodeApiErrorJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.String),
      error_description: Schema.optional(Schema.String),
    }),
  ),
);

const decodeGraphqlErrorsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ errors: Schema.Array(Schema.Struct({ message: Schema.String })) }),
  ),
);

// GitLab refuses a GraphQL search over its limit with HTTP 200 and the reason in `errors`.
const graphqlEndpointLimit = (body: string) =>
  isEndpointLimit(body)
    ? Option.getOrUndefined(decodeGraphqlErrorsJson(body))?.errors.find(({ message }) =>
        isEndpointLimit(message),
      )?.message
    : undefined;

function extractErrorDetail(body: string, status: number): string {
  const parsed = decodeApiErrorJson(body);
  if (parsed._tag === "Some") {
    const raw =
      typeof parsed.value.message === "string"
        ? parsed.value.message
        : parsed.value.message !== undefined
          ? JSON.stringify(parsed.value.message)
          : (parsed.value.error_description ?? parsed.value.error);
    if (raw && raw.trim().length > 0) {
      return raw.trim().slice(0, 500);
    }
  }
  const trimmed = body.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : `HTTP ${status}`;
}

function resolveApiUrl(origin: string, endpoint: string, fullPath: string | undefined): URL | null {
  const cleanEndpoint = endpoint.replace(/^\/+/u, "");
  const resolved = cleanEndpoint.includes(":fullpath")
    ? fullPath
      ? cleanEndpoint.replaceAll(":fullpath", encodeURIComponent(fullPath))
      : null
    : cleanEndpoint;
  if (resolved === null) return null;
  const path =
    resolved === "graphql" || resolved.startsWith("graphql?")
      ? `/api/${resolved}`
      : `/api/v4/${resolved}`;
  try {
    return new URL(path, origin);
  } catch {
    return null;
  }
}

function isEmptyBodyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    typeof error.reason === "object" &&
    error.reason !== null &&
    "_tag" in error.reason &&
    error.reason._tag === "EmptyBodyError"
  );
}

function readBoundedText<E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
): Effect.Effect<{ readonly text: string; readonly truncated: boolean }, E> {
  return Stream.runFold(
    stream,
    () => ({ chunks: [] as Array<Buffer>, total: 0, truncated: false }),
    (acc, chunk) => {
      if (acc.truncated) return acc;
      const buf = Buffer.from(chunk);
      const remaining = maxBytes - acc.total;
      if (buf.byteLength > remaining) {
        if (remaining > 0) acc.chunks.push(buf.subarray(0, remaining));
        return { chunks: acc.chunks, total: maxBytes, truncated: true };
      }
      acc.chunks.push(buf);
      return { chunks: acc.chunks, total: acc.total + buf.byteLength, truncated: false };
    },
  ).pipe(
    Effect.map((acc) => ({
      text: Buffer.concat(acc.chunks).toString("utf8"),
      truncated: acc.truncated,
    })),
    Effect.catchIf(isEmptyBodyError, () => Effect.succeed({ text: "", truncated: false })),
  );
}

function formatIncludedResponse(
  status: number,
  headers: Record<string, string | undefined>,
  body: string,
): string {
  const headerLines = Object.entries(headers)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([name, value]) => `${name}: ${value}`)
    .join("\r\n");
  return headerLines.length > 0
    ? `HTTP/1.1 ${status} OK\r\n${headerLines}\r\n\r\n${body}`
    : `HTTP/1.1 ${status} OK\r\n\r\n${body}`;
}

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const executeApi: GitLabHttpApi["Service"]["executeApi"] = Effect.fn("GitLabHttpApi.executeApi")(
    function* (input) {
      const parsed = parseGlabApiArgs(input.args, input.stdin);
      if (parsed === null) {
        return yield* new GitLabCliCommandError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          cause: new VcsProcessExitError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            argumentCount: input.args.length,
            exitCode: 1,
            detail: "Invalid GitLab API arguments.",
            failureKind: "command-failed",
          }),
        });
      }

      const initialUrl = resolveApiUrl(input.credential.origin, parsed.endpoint, input.fullPath);
      if (initialUrl === null) {
        return yield* new GitLabCliCommandError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          cause: new VcsProcessExitError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            argumentCount: input.args.length,
            exitCode: 1,
            detail: "Could not resolve GitLab API URL or project path.",
            failureKind: "command-failed",
          }),
        });
      }

      const hasFields = Object.keys(parsed.fields).length > 0;
      if (
        (parsed.method === "GET" || parsed.method === "HEAD" || parsed.method === "DELETE") &&
        hasFields
      ) {
        for (const [key, value] of Object.entries(parsed.fields)) {
          initialUrl.searchParams.append(key, value);
        }
      }

      const maxBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const token = Redacted.value(input.credential.token);

      const buildRequest = (
        url: URL,
        method: ParsedGlabApiArgs["method"],
        attachToken: boolean,
      ) => {
        let req = HttpClientRequest.make(method)(url);
        if (attachToken) {
          req = HttpClientRequest.setHeader(req, "private-token", token);
        }
        req = HttpClientRequest.setHeader(req, "accept", "application/json");
        for (const [name, value] of parsed.headers) {
          const lower = name.toLowerCase();
          if (lower === "private-token" || lower === "authorization") continue;
          req = HttpClientRequest.setHeader(req, name, value);
        }
        if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
          if (parsed.useStdinAsBody && input.stdin !== undefined) {
            req = HttpClientRequest.setBody(req, HttpBody.text(input.stdin, "application/json"));
          } else if (hasFields) {
            req = HttpClientRequest.setBody(
              req,
              HttpBody.text(JSON.stringify(parsed.fields), "application/json"),
            );
          }
        }
        return req;
      };

      const runHttp = Effect.scoped(
        Effect.gen(function* () {
          let currentUrl = initialUrl;
          let currentMethod = parsed.method;
          for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const attachToken = currentUrl.origin === initialUrl.origin;
            const request = buildRequest(currentUrl, currentMethod, attachToken);
            const response = yield* httpClient
              .execute(request)
              .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
            const location = response.headers.location;
            if (REDIRECT_STATUSES.has(response.status) && location && hop < MAX_REDIRECTS) {
              const nextUrl = new URL(location, currentUrl);
              if (
                ((response.status === 301 || response.status === 302) &&
                  currentMethod === "POST") ||
                (response.status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD")
              ) {
                currentMethod = "GET";
              }
              yield* Effect.asVoid(Stream.runDrain(response.stream));
              currentUrl = nextUrl;
              continue;
            }
            const body =
              response.status === 204 || parsed.method === "HEAD"
                ? { text: "", truncated: false }
                : yield* readBoundedText(response.stream, maxBytes);
            return {
              status: response.status,
              headers: response.headers as Record<string, string | undefined>,
              body: body.text,
              truncated: body.truncated,
            };
          }
          return yield* new GitLabHttpRedirectLimitError({
            message: "Too many HTTP redirects from GitLab.",
          });
        }),
      ).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.mapError(
          (cause) =>
            new GitLabCliCommandError({
              operation: "execute",
              command: "glab",
              cwd: input.cwd,
              cause: new VcsProcessExitError({
                operation: "execute",
                command: "glab",
                cwd: input.cwd,
                argumentCount: input.args.length,
                exitCode: 1,
                detail: cause instanceof Error ? cause.message : "GitLab HTTP request failed.",
                failureKind: "command-failed",
              }),
            }),
        ),
      );

      const response = yield* runHttp;
      if (response._tag === "None") {
        return yield* new GitLabCliCommandError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          cause: new VcsProcessExitError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            argumentCount: input.args.length,
            exitCode: 1,
            detail: `GitLab HTTP request timed out after ${timeoutMs}ms.`,
            failureKind: "command-failed",
          }),
        });
      }

      const { status, headers, body, truncated } = response.value;
      const graphqlLimit = parsed.endpoint === "graphql" ? graphqlEndpointLimit(body) : undefined;
      if (status >= 200 && status < 300 && graphqlLimit === undefined) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: parsed.includeHeaders ? formatIncludedResponse(status, headers, body) : body,
          stderr: "",
          stdoutTruncated: truncated,
          stderrTruncated: false,
        };
      }

      const detail = graphqlLimit ?? extractErrorDetail(body, status);
      if (
        status === 401 ||
        (status === 403 &&
          /insufficient_scope|invalid_token|token.*(?:expired|revoked)/iu.test(detail))
      ) {
        return yield* new GitLabCliAuthenticationError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          cause: new VcsProcessExitError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            argumentCount: input.args.length,
            exitCode: 1,
            detail,
            failureKind: "authentication",
          }),
        });
      }
      if (status === 429 || graphqlLimit !== undefined) {
        return yield* new GitLabCliRateLimitError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          ...(isEndpointLimit(detail) ? { endpointOnly: true } : {}),
          cause: new VcsProcessExitError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            argumentCount: input.args.length,
            exitCode: 1,
            detail,
            failureKind: "rate-limited",
          }),
        });
      }
      return yield* new GitLabCliCommandError({
        operation: "execute",
        command: "glab",
        cwd: input.cwd,
        cause: new VcsProcessExitError({
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          argumentCount: input.args.length,
          exitCode: 1,
          detail,
          failureKind: status === 404 ? "not-found" : "command-failed",
        }),
      });
    },
  );

  return GitLabHttpApi.of({ executeApi });
});

export const layer = Layer.effect(GitLabHttpApi, make);
