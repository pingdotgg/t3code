import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { buildAgentContext } from "@t3tools/srp-engine/engine";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * Devin Cloud sessions from the T3 server (unofficial fork addition; SRP
 * by Marcus Frossard Teixeira). Executor, never authority: prompt carries
 * declared `.srp/` context, results return as gated proposals. The key
 * lives in T3 settings (`devinCloud.apiKey`, a settings secret).
 */

export const DEVIN_CLOUD_DEFAULT_BASE_URL = "https://api.devin.ai";
/** Documented v1 prompt limit; kept as a local guard for v3 too. */
export const DEVIN_CLOUD_MAX_PROMPT_CHARS = 30_000;

export interface DevinCloudConfig {
  readonly apiKey: Redacted.Redacted<string>;
  /**
   * Organization id (`org-…`). Present selects the v3 API; absent
   * selects the legacy v1 fallback (legacy `apk_`/`apk_user_` keys).
   */
  readonly organizationId?: string | undefined;
  readonly baseUrl?: string | undefined;
}

export type DevinCloudApiVersion = "v3" | "v1";

export interface DevinCloudPullRequest {
  readonly url?: string | undefined;
  readonly state?: string | undefined;
}

export interface DevinCloudSession {
  readonly sessionId: string;
  readonly url?: string | undefined;
  /** Raw Devin status (`new`, `running`, `suspended`, `exit`, …); "unknown" when the API omits it. */
  readonly status: string;
  readonly statusDetail?: string | undefined;
  readonly acusConsumed?: number | undefined;
  readonly title?: string | undefined;
  readonly isArchived?: boolean | undefined;
  readonly pullRequests: ReadonlyArray<DevinCloudPullRequest>;
  /** Validated structured output when the session produced one (get/list). */
  readonly structuredOutput?: unknown;
  readonly apiVersion: DevinCloudApiVersion;
}

export interface DevinCloudCreateInput {
  readonly prompt: string;
  /** Local repository root; its declared `.srp/` context joins the prompt. */
  readonly repositoryRoot?: string | undefined;
  readonly title?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  /** Repositories for the cloud session to work on (v3 `repos`). */
  readonly repos?: ReadonlyArray<string> | undefined;
  readonly maxAcuLimit?: number | undefined;
  readonly devinMode?: string | undefined;
}

export class DevinCloudNotConfiguredError extends Schema.TaggedError<DevinCloudNotConfiguredError>()(
  "DevinCloudNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Devin Cloud is not configured: set the Devin API key (and organization id for v3) in T3 settings. No request was sent.";
  }
}

/** An operation the confirmed API surface does not offer; a formal unknown, not a guess. */
export class DevinCloudUnsupportedError extends Schema.TaggedError<DevinCloudUnsupportedError>()(
  "DevinCloudUnsupportedError",
  { operation: Schema.String, apiVersion: Schema.Literals(["v3", "v1"]) },
) {
  override get message(): string {
    return `Devin Cloud ${this.operation} is not available on the ${this.apiVersion} API as confirmed in the official docs; use a v3 service-user/PAT credential with an organization id. No request was sent.`;
  }
}

export class DevinCloudError extends Schema.TaggedError<DevinCloudError>()("DevinCloudError", {
  operation: Schema.String,
  status: Schema.optional(Schema.Number),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `Devin Cloud ${this.operation} failed${status}: ${this.detail}`;
  }
}

export type DevinCloudFailure =
  | DevinCloudNotConfiguredError
  | DevinCloudUnsupportedError
  | DevinCloudError;

export class DevinCloudService extends Context.Service<
  DevinCloudService,
  {
    /** Which API the current T3 settings select; fails when no key is set. */
    readonly apiVersion: Effect.Effect<DevinCloudApiVersion, DevinCloudFailure>;
    readonly createSession: (
      input: DevinCloudCreateInput,
    ) => Effect.Effect<DevinCloudSession, DevinCloudFailure>;
    readonly getSession: (sessionId: string) => Effect.Effect<DevinCloudSession, DevinCloudFailure>;
    readonly listSessions: (input?: {
      readonly first?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<DevinCloudSession>, DevinCloudFailure>;
    /** v3 only; resumes a suspended session. */
    readonly sendMessage: (input: {
      readonly sessionId: string;
      readonly message: string;
    }) => Effect.Effect<DevinCloudSession, DevinCloudFailure>;
    /** v3 only; a terminated session cannot be resumed. */
    readonly terminateSession: (input: {
      readonly sessionId: string;
      readonly archive?: boolean | undefined;
    }) => Effect.Effect<DevinCloudSession, DevinCloudFailure>;
  }
>()("t3/devin-cloud/DevinCloudService") {}

/**
 * Structured output the session must report, so the result returns as
 * evidence (summary, touched paths, unknowns, verification) instead of
 * a completion claim. Both API versions document this parameter.
 */
export const DEVIN_CLOUD_STRUCTURED_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changed_paths: { type: "array", items: { type: "string" } },
    pull_request_url: { type: "string" },
    unknowns: { type: "array", items: { type: "string" } },
    verification: { type: "string" },
  },
  required: ["summary", "changed_paths"],
} as const;

/**
 * The session prompt: the task, the SRP contract block when the
 * repository declares `.srp/`, and the return-as-proposal rule. The
 * cloud agent discovers; it does not authorize, merge, or approve.
 * Governance only: imported DeepWiki documentation is a mirror for
 * agents without Devin and is never loaded into a Devin prompt, since
 * the cloud agent already runs Devin's harness and wiki.
 */
export const buildDevinCloudPrompt = (input: DevinCloudCreateInput): string => {
  const sections = [input.prompt.trim()];
  if (input.repositoryRoot !== undefined) {
    const context = buildAgentContext(input.repositoryRoot, {
      includeImportedDocumentation: false,
    });
    if (context.status === "declared") sections.push(context.text);
  }
  sections.push(
    [
      "Return contract (SRP): your result comes back as a proposal, not an accepted change.",
      "- Do not merge anything; open a pull request or report the diff and stop there.",
      "- Report structured output with summary, changed_paths, pull_request_url when there is one, formal unknowns you could not resolve, and the verification you actually ran (or say plainly it was not run).",
      "- A declared contract may only change with a System Change and human approval; if the task needs that, record the unknown instead of guessing.",
    ].join("\n"),
  );
  return sections.join("\n\n");
};

const SessionResponse = Schema.Struct({
  session_id: Schema.String,
  url: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  status_detail: Schema.optional(Schema.NullOr(Schema.String)),
  acus_consumed: Schema.optional(Schema.Number),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  is_archived: Schema.optional(Schema.Boolean),
  pull_requests: Schema.optional(
    Schema.Array(
      Schema.Struct({
        pr_url: Schema.optional(Schema.String),
        pr_state: Schema.optional(Schema.String),
      }),
    ),
  ),
  structured_output: Schema.optional(Schema.Unknown),
});
type SessionResponse = typeof SessionResponse.Type;

const decodeSession = Schema.decodeUnknownEffect(SessionResponse);
const decodeJsonUnknown = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const toSession = (raw: SessionResponse, apiVersion: DevinCloudApiVersion): DevinCloudSession => ({
  sessionId: raw.session_id,
  ...(raw.url === undefined ? {} : { url: raw.url }),
  status: raw.status ?? "unknown",
  ...(raw.status_detail == null ? {} : { statusDetail: raw.status_detail }),
  ...(raw.acus_consumed === undefined ? {} : { acusConsumed: raw.acus_consumed }),
  ...(raw.title == null ? {} : { title: raw.title }),
  ...(raw.is_archived === undefined ? {} : { isArchived: raw.is_archived }),
  pullRequests: (raw.pull_requests ?? []).map((pr) => ({
    ...(pr.pr_url === undefined ? {} : { url: pr.pr_url }),
    ...(pr.pr_state === undefined ? {} : { state: pr.pr_state }),
  })),
  ...(raw.structured_output === undefined ? {} : { structuredOutput: raw.structured_output }),
  apiVersion,
});

/** RFC 9457 `detail`/`title` (v3) or legacy `detail` (v1); never echoes credentials. */
const errorDetail = (body: string): string => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["detail", "title", "error_code"]) {
        if (typeof record[key] === "string" && record[key].length > 0) return record[key];
      }
    }
  } catch {
    // Fall through to the truncated raw body.
  }
  return body.slice(0, 300) || "empty response body";
};

const versionOf = (config: DevinCloudConfig): DevinCloudApiVersion =>
  config.organizationId !== undefined && config.organizationId.length > 0 ? "v3" : "v1";

const baseUrlOf = (config: DevinCloudConfig): string =>
  (config.baseUrl ?? DEVIN_CLOUD_DEFAULT_BASE_URL).replace(/\/+$/, "");

/** Configuration is resolved per operation, so a settings edit applies at once. */
const make = Effect.fn("DevinCloudService.make")(function* (
  configSource: Effect.Effect<DevinCloudConfig | undefined, DevinCloudFailure>,
) {
  const httpClient = yield* HttpClient.HttpClient;

  const requireConfig = Effect.fn("DevinCloudService.requireConfig")(function* () {
    const config = yield* configSource;
    if (config === undefined || Redacted.value(config.apiKey).length === 0) {
      return yield* new DevinCloudNotConfiguredError();
    }
    return config;
  });

  const orgSessionsPath = (resolved: DevinCloudConfig): string =>
    `${baseUrlOf(resolved)}/v3/organizations/${encodeURIComponent(resolved.organizationId ?? "")}/sessions`;

  const execute = Effect.fn("DevinCloudService.execute")(function* (
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const response = yield* httpClient.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({
            operation,
            detail: `transport error: ${cause.message}`,
          }),
      ),
    );
    const body = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({ operation, status: response.status, detail: cause.message }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new DevinCloudError({
        operation,
        status: response.status,
        detail: errorDetail(body),
      });
    }
    return yield* decodeJsonUnknown(body).pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({
            operation,
            status: response.status,
            detail: "response was not JSON",
            cause,
          }),
      ),
    );
  });

  const authorized = (resolved: DevinCloudConfig, request: HttpClientRequest.HttpClientRequest) =>
    request.pipe(HttpClientRequest.bearerToken(Redacted.value(resolved.apiKey)));

  const sessionFrom = Effect.fn("DevinCloudService.sessionFrom")(function* (
    operation: string,
    payload: unknown,
    apiVersion: DevinCloudApiVersion,
  ) {
    const raw = yield* decodeSession(payload).pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({
            operation,
            detail: "response did not match the documented session shape",
            cause,
          }),
      ),
    );
    return toSession(raw, apiVersion);
  });

  const createSession: DevinCloudService["Service"]["createSession"] = Effect.fn(
    "DevinCloudService.createSession",
  )(function* (input) {
    const resolved = yield* requireConfig();
    const apiVersion = versionOf(resolved);
    const prompt = buildDevinCloudPrompt(input);
    if (prompt.length > DEVIN_CLOUD_MAX_PROMPT_CHARS) {
      return yield* new DevinCloudError({
        operation: "createSession",
        detail: `prompt is ${prompt.length} characters, over the ${DEVIN_CLOUD_MAX_PROMPT_CHARS} limit; shorten the task instead of truncating the SRP context silently`,
      });
    }
    const body: Record<string, unknown> = {
      prompt,
      structured_output_schema: DEVIN_CLOUD_STRUCTURED_OUTPUT_SCHEMA,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.tags === undefined ? {} : { tags: [...input.tags] }),
      ...(apiVersion === "v3" && input.repos !== undefined ? { repos: [...input.repos] } : {}),
      ...(apiVersion === "v3" && input.maxAcuLimit !== undefined
        ? { max_acu_limit: input.maxAcuLimit }
        : {}),
      ...(apiVersion === "v3" && input.devinMode !== undefined
        ? { devin_mode: input.devinMode }
        : {}),
    };
    const url =
      apiVersion === "v3" ? orgSessionsPath(resolved) : `${baseUrlOf(resolved)}/v1/sessions`;
    const request = yield* HttpClientRequest.post(url).pipe(
      (req) => authorized(resolved, req),
      HttpClientRequest.bodyJson(body),
      Effect.mapError(
        (cause) => new DevinCloudError({ operation: "createSession", detail: cause.message }),
      ),
    );
    return yield* sessionFrom(
      "createSession",
      yield* execute("createSession", request),
      apiVersion,
    );
  });

  const getSession: DevinCloudService["Service"]["getSession"] = Effect.fn(
    "DevinCloudService.getSession",
  )(function* (sessionId) {
    const resolved = yield* requireConfig();
    const apiVersion = versionOf(resolved);
    const url =
      apiVersion === "v3"
        ? `${orgSessionsPath(resolved)}/${encodeURIComponent(sessionId)}`
        : `${baseUrlOf(resolved)}/v1/session/${encodeURIComponent(sessionId)}`;
    const request = authorized(resolved, HttpClientRequest.get(url));
    return yield* sessionFrom("getSession", yield* execute("getSession", request), apiVersion);
  });

  const listSessions: DevinCloudService["Service"]["listSessions"] = Effect.fn(
    "DevinCloudService.listSessions",
  )(function* (input) {
    const resolved = yield* requireConfig();
    const apiVersion = versionOf(resolved);
    const listUrl =
      apiVersion === "v3"
        ? `${orgSessionsPath(resolved)}${input?.first === undefined ? "" : `?first=${input.first}`}`
        : `${baseUrlOf(resolved)}/v1/sessions`;
    const request = authorized(resolved, HttpClientRequest.get(listUrl));
    const payload = yield* execute("listSessions", request);
    // v3 documents `{ items, end_cursor }`; the v1 list shape was not
    // confirmed, so accept a bare array or an `items`/`sessions` field
    // and fail loudly on anything else.
    const items: unknown = Array.isArray(payload)
      ? payload
      : typeof payload === "object" && payload !== null
        ? ((payload as Record<string, unknown>)["items"] ??
          (payload as Record<string, unknown>)["sessions"])
        : undefined;
    if (!Array.isArray(items)) {
      return yield* new DevinCloudError({
        operation: "listSessions",
        detail: "response did not contain a session list",
      });
    }
    return yield* Effect.forEach(items, (item) => sessionFrom("listSessions", item, apiVersion));
  });

  const sendMessage: DevinCloudService["Service"]["sendMessage"] = Effect.fn(
    "DevinCloudService.sendMessage",
  )(function* (input) {
    const resolved = yield* requireConfig();
    const apiVersion = versionOf(resolved);
    if (apiVersion !== "v3") {
      // The v1 endpoint exists in the migration guide, but its request
      // body was not confirmed in the official docs; do not guess it.
      return yield* new DevinCloudUnsupportedError({
        operation: "sendMessage",
        apiVersion,
      });
    }
    const request = yield* HttpClientRequest.post(
      `${orgSessionsPath(resolved)}/${encodeURIComponent(input.sessionId)}/messages`,
    ).pipe(
      (req) => authorized(resolved, req),
      HttpClientRequest.bodyJson({ message: input.message }),
      Effect.mapError(
        (cause) => new DevinCloudError({ operation: "sendMessage", detail: cause.message }),
      ),
    );
    return yield* sessionFrom("sendMessage", yield* execute("sendMessage", request), apiVersion);
  });

  const terminateSession: DevinCloudService["Service"]["terminateSession"] = Effect.fn(
    "DevinCloudService.terminateSession",
  )(function* (input) {
    const resolved = yield* requireConfig();
    const apiVersion = versionOf(resolved);
    if (apiVersion !== "v3") {
      // The migration guide lists no v1 delete/terminate endpoint.
      return yield* new DevinCloudUnsupportedError({
        operation: "terminateSession",
        apiVersion,
      });
    }
    const request = authorized(
      resolved,
      HttpClientRequest.delete(
        `${orgSessionsPath(resolved)}/${encodeURIComponent(input.sessionId)}${input.archive === undefined ? "" : `?archive=${input.archive}`}`,
      ),
    );
    return yield* sessionFrom(
      "terminateSession",
      yield* execute("terminateSession", request),
      apiVersion,
    );
  });

  return DevinCloudService.of({
    apiVersion: requireConfig().pipe(Effect.map(versionOf)),
    createSession,
    getSession,
    listSessions,
    sendMessage,
    terminateSession,
  });
});

/** Service with an explicitly injected configuration, for tests and the demo. */
export const layer = (config: DevinCloudConfig) =>
  Layer.effect(DevinCloudService, make(Effect.succeed(config)));

/**
 * Settings credential source shared by cloud sessions and wiki import:
 * resolved per operation; no key means `undefined` and nothing is sent.
 */
export const configSourceFromSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  return Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({
            operation: "configure",
            detail: "could not read T3 settings",
            cause,
          }),
      ),
    );
    const { apiKey, organizationId } = current.devinCloud;
    if (typeof apiKey === "string" && apiKey.trim().length === 0) return undefined;
    const key = yield* requireSettingsSecret(resolver, apiKey).pipe(
      Effect.mapError(
        (cause) =>
          new DevinCloudError({
            operation: "configure",
            detail: "the Devin API key in T3 settings could not be read",
            cause,
          }),
      ),
    );
    if (key.trim().length === 0) return undefined;
    return {
      apiKey: Redacted.make(key),
      organizationId: organizationId.length > 0 ? organizationId : undefined,
    } satisfies DevinCloudConfig;
  });
});

export const layerFromSettings = Layer.effect(
  DevinCloudService,
  Effect.gen(function* () {
    return yield* make(yield* configSourceFromSettings);
  }),
);
