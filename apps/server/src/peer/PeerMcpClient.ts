import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { LINKED_ENVIRONMENTS_SETTINGS_PATH, type PeerLinkError } from "@t3tools/contracts/peerLink";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { unknownArgumentDetails } from "../mcp/advertisedJsonSchema.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  classifyPeerFailure,
  isPeerOfflineLinkError,
  isPeerRelayFailure,
  PEER_OFFLINE_MESSAGE,
  peerVersionOrder,
  peerVersionSkewMessage,
} from "./PeerFailure.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a T3.CodeShip `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/** For the server's own background reads of a link: a supervised plan-mode caller. */
export const READ_ONLY_PEER_LIMITS: PeerCallLimits = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

/** How long a background read waits for a linked machine before treating it as unreachable. */
export const PEER_READ_TIMEOUT = Duration.seconds(20);

/**
 * A peer's `/mcp` holds a wait open for its whole timeout without sending
 * anything, and T3 Connect's edge drops a request idle for about 100 s, so a
 * forwarded wait goes out in pieces no longer than this.
 */
export const FORWARDED_WAIT_CHUNK_MS = 50_000;
/**
 * What a request may take beyond its wait piece, a terminal's startup included, while the whole
 * stays under the relay's idle drop of about 100 s.
 */
const PEER_REQUEST_OVERHEAD_MS = 25_000;
const PEER_REQUEST_DEADLINE = Duration.millis(FORWARDED_WAIT_CHUNK_MS + PEER_REQUEST_OVERHEAD_MS);
// Shutdown gets one budget across all peers, even if a link vanished after the call.
const CLOSE_SESSIONS_TIMEOUT = Duration.seconds(2);

interface PeerRequestOptions {
  /** Tool-specific budget when the receiving handler can legitimately outlast the default. */
  readonly deadline?: Duration.Duration | undefined;
  /** The most the tool's result may take as JSON; a larger answer is refused, never read whole. */
  readonly maxResultBytes?: number;
}

/**
 * Calls a linked environment's T3 MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
interface PeerCallInput<S extends Schema.Decoder<unknown>> extends PeerRequestOptions {
  readonly environmentId: EnvironmentId;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly limits: PeerCallLimits;
  /** The demand the calling agent's run serves, so the work it starts there is charged to it. */
  readonly demandId?: string;
  readonly success: S;
  readonly sender?: OrchestrationV2LinkedSender;
  /**
   * Top-level arguments a peer may lack because its version already does what they ask; a peer
   * that lacks one is called without it. Any other argument its tool's schema lacks, and any
   * nested one, refuses the call here, naming the peer's version.
   */
  readonly ignorableArguments?: ReadonlyArray<string>;
}

export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(
      input: PeerCallInput<S>,
    ) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
    /**
     * `call` for the server's own background work, which skips a peer that does not have `tool`,
     * such as one running an older version: none then, and the link counts as answering.
     */
    readonly callIfAvailable: <S extends Schema.Decoder<unknown>>(
      input: PeerCallInput<S>,
    ) => Effect.Effect<Option.Option<S["Type"]>, OrchestratorMcpFailure>;
    /** Records a result defect detected by a caller that decodes a portion of the result itself. */
    readonly recordResultSchemaFailure: (
      environmentId: EnvironmentId,
      tool: string,
      schemaPath: string,
    ) => Effect.Effect<{
      readonly failure: OrchestratorMcpFailure;
      readonly peerVersionMatches: boolean;
    }>;
  }
>()("t3/peer/PeerMcpClient") {}

/** JSON-RPC's invalid params, which an MCP server answers for a tool it does not have. */
const INVALID_PARAMS = -32602;
const JSON_RPC_REQUEST_ID = 1;

const ToolCallResponse = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
      structuredContent: Schema.optional(Schema.Unknown),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const ToolsListResponse = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Unknown })),
    }),
  ),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});
const decodeToolCallResponse = Schema.decodeUnknownEffect(ToolCallResponse);
const decodeToolsListResponse = Schema.decodeUnknownEffect(ToolsListResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.String, message: Schema.String }),
);
const decodeKnownFailure = Schema.decodeUnknownOption(OrchestratorMcpFailure);
const isKnownFailureCode = Schema.is(OrchestratorMcpFailure.fields.code);

/** Only a decoded tool refusal can authorize cleanup of the first launch. */
const peerRefusal = Symbol("PeerRefused");
export type PeerRefused = OrchestratorMcpFailure & {
  readonly [peerRefusal]: true;
  readonly executed?: undefined;
};
export const isPeerRefused = (failure: OrchestratorMcpFailure): failure is PeerRefused =>
  peerRefusal in failure;

const refusedByPeer = (text: string): OrchestratorMcpFailure => {
  const payload = Option.getOrUndefined(decodeJson(text));
  const refusal = decodeRefusal(payload);
  if (Option.isNone(refusal)) {
    // MCP also returns isError for a handler defect, possibly after the side effect.
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      executed: "unknown",
      message: "The linked environment returned an unreadable tool error.",
    });
  }
  const { code, message } = refusal.value;
  const decoded = decodeKnownFailure({
    ...(Predicate.isReadonlyObject(payload) ? payload : {}),
    _tag: "OrchestratorMcpFailure",
  });
  if (Option.isNone(decoded))
    return new OrchestratorMcpFailure({
      code: isKnownFailureCode(code) ? code : "orchestration_error",
      executed: "unknown",
      message,
    });
  const failure = decoded.value;
  return failure.executed === undefined &&
    classifyPeerFailure(failure).linkHealthClass === "refused"
    ? Object.assign(failure, { [peerRefusal]: true as const })
    : failure;
};

/** A peer link problem, as the agent that asked hears it. */
const fromLinkError = (error: PeerLinkError, tool: string) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unknown_link"
        ? // A missing link revokes access to cached capacity, even if it was just listed.
          tool === "orchestrator_capabilities"
          ? "capability_denied"
          : "invalid_request"
        : error.reason === "expired" || error.reason === "incompatible"
          ? "capability_denied"
          : isPeerOfflineLinkError(error)
            ? "peer_offline"
            : error.reason === "unreachable"
              ? "unreachable"
              : "orchestration_error",
    executed: "no",
    message: error.message,
  });

type Execution = NonNullable<OrchestratorMcpFailure["executed"]>;

const schemaFailure = (tool: string, schemaPath: string, executed: Execution) =>
  new OrchestratorMcpFailure({
    code: "peer_schema_error",
    executed,
    tool,
    schemaPath,
    message: `The linked environment returned an invalid ${tool} result at ${schemaPath}. Report the tool and schema path to CodeShip support.`,
  });

const framingFailure = (executed: Execution) =>
  new OrchestratorMcpFailure({
    code: "peer_framing_error",
    executed,
    message:
      "The linked environment's MCP reply contained malformed or truncated JSON. Retry with the same request ID if the tool accepts one.",
  });

const envelopeFailure = (executed: Execution) =>
  new OrchestratorMcpFailure({
    code: "peer_envelope_error",
    executed,
    message:
      "The linked environment did not send a valid MCP response for this request. Retry with the same request ID if the tool accepts one.",
  });

const noAnswer = (executed: Execution, message: string) =>
  new OrchestratorMcpFailure({ code: "no_answer", executed, message });

const relayOffline = (executed: Execution) =>
  new OrchestratorMcpFailure({ code: "peer_offline", executed, message: PEER_OFFLINE_MESSAGE });

const handshakeNoAnswer = noAnswer(
  "no",
  "The linked environment did not complete the MCP handshake. Check that its T3.CodeShip app is online, then retry.",
);

// Only declared fields and array positions are safe to echo. A record key can contain peer data.
const schemaIssuePath = (issue: SchemaIssue.Issue): string => {
  switch (issue._tag) {
    case "Composite": {
      const first = issue.issues[0];
      if (first._tag !== "Pointer") return schemaIssuePath(first);
      const ast = issue.ast;
      const path = first.path.map((key) =>
        ast._tag === "Objects" &&
        typeof key === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) &&
        ast.propertySignatures.some((field) => field.name === key)
          ? `.${key}`
          : "[*]",
      );
      return path.join("") + schemaIssuePath(first.issue);
    }
    case "Encoding":
    case "Filter":
    case "Pointer":
      return schemaIssuePath(issue.issue);
    case "AnyOf":
      return issue.issues[0] === undefined ? "" : schemaIssuePath(issue.issues[0]);
    default:
      return "";
  }
};

/** Not final, so a task already running there resumes once the beta is on there again. */
export const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  code: "orchestration_error",
  executed: "no",
  message: `The linked environment has Linked environments turned off. Turn it on in its ${LINKED_ENVIRONMENTS_SETTINGS_PATH}.`,
});

/** One linked environment at the address it answered on, for one call. */
interface Peer {
  readonly link: PeerLinks.ResolvedPeerLink["link"];
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly label: string;
  readonly url: string;
  readonly token: string;
  readonly serverVersion: string;
  readonly callHeaders: Record<string, string>;
}

/**
 * An MCP answer carries its result twice, as escaped text and as structured content, so its body
 * takes up to about three times the result's size.
 */
const ANSWER_BYTES_PER_RESULT_BYTE = 4;

const answerTooLarge = (maxResultBytes: number) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    executed: "unknown",
    message: `The linked environment's answer is larger than the ${maxResultBytes} bytes this call takes.`,
  });

/** The body as text, read no further than `maxResultBytes` allows when it is set. */
const readBody = (response: HttpClientResponse.HttpClientResponse, maxResultBytes?: number) => {
  if (maxResultBytes === undefined) return response.text;
  const maxBodyBytes = maxResultBytes * ANSWER_BYTES_PER_RESULT_BYTE;
  return Stream.runFoldEffect(
    response.stream,
    (): { readonly chunks: Array<Uint8Array>; size: number } => ({ chunks: [], size: 0 }),
    (read, chunk) => {
      read.size += chunk.byteLength;
      if (read.size > maxBodyBytes) return Effect.fail(answerTooLarge(maxResultBytes));
      read.chunks.push(chunk);
      return Effect.succeed(read);
    },
  ).pipe(Effect.map(({ chunks }) => Buffer.concat(chunks).toString("utf8")));
};

const isEventStream = (contentType: string | undefined) =>
  (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase() === "text/event-stream";

const sseEventPayloads = (text: string): ReadonlyArray<string> => {
  const payloads: Array<string> = [];
  let dataLines: Array<string> = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    payloads.push(dataLines.join("\n"));
    dataLines = [];
  };
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line.length === 0) {
      flush();
    } else if (line.startsWith("data:")) {
      const value = line.slice("data:".length);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  flush();
  return payloads;
};

const isJsonRpcResponseFor = (value: unknown, requestId: number) =>
  Predicate.isReadonlyObject(value) &&
  value.jsonrpc === "2.0" &&
  value.id === requestId &&
  !("method" in value) &&
  "result" in value !== "error" in value;

/** SSE may carry server notices alongside the response. */
const responsePayload = (
  contentType: string | undefined,
  text: string,
  requestId: number,
  executed: Execution,
): Effect.Effect<unknown, OrchestratorMcpFailure> => {
  const sse = isEventStream(contentType);
  const payloads = sse ? sseEventPayloads(text) : [text];
  let malformed = payloads.length === 0;
  for (const payload of payloads) {
    const parsed = decodeJson(payload);
    if (Option.isNone(parsed)) {
      malformed = true;
    } else if (isJsonRpcResponseFor(parsed.value, requestId)) {
      return Effect.succeed(parsed.value);
    }
  }
  return Effect.fail(malformed ? framingFailure(executed) : envelopeFailure(executed));
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  // Each peer's tool input schemas, as listed in one session of one version.
  const inputSchemas = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly sessionId: string;
        readonly serverVersion: string;
        readonly schemas: ReadonlyMap<string, unknown>;
      }
    >
  >(new Map());

  const scopedHttp = HttpClient.withScope(httpClient);
  // A concurrent handshake can replace the cached session. Keep ownership separate, and never
  // keep a bearer or send one to an address that may have changed hands since the last call.
  const owned = new Map<EnvironmentId, Set<string>>();
  const closeSession = Effect.fnUntraced(function* (
    { url, token }: PeerLinks.ResolvedPeerLink,
    sessionId: string,
  ) {
    const response = yield* scopedHttp.del(`${url}/mcp`, {
      headers: {
        authorization: `Bearer ${token}`,
        "mcp-session-id": sessionId,
        "mcp-protocol-version": PROTOCOL_VERSION,
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${READ_ONLY_PEER_LIMITS.runtimeMode}/${READ_ONLY_PEER_LIMITS.interactionMode}`,
      },
    });
    if (response.status !== 404 && (response.status < 200 || response.status >= 300))
      yield* Effect.logWarning("The peer refused MCP session cleanup", { status: response.status });
  });
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      owned,
      ([environmentId, ids]) =>
        links.resolve(environmentId).pipe(
          Effect.flatMap((peer) =>
            Effect.forEach(
              ids,
              (id) =>
                closeSession(peer, id).pipe(
                  Effect.scoped,
                  Effect.catch(() => Effect.logWarning("Could not close the peer MCP session")),
                ),
              { concurrency: 4, discard: true },
            ),
          ),
          Effect.catch(() => Effect.logWarning("Peer unavailable during MCP session cleanup")),
        ),
      { concurrency: 4, discard: true },
    ).pipe(
      Effect.interruptible,
      Effect.timeout(CLOSE_SESSIONS_TIMEOUT),
      Effect.catch(() => Effect.logWarning("Peer MCP session cleanup timed out")),
    ),
  );
  const post = (
    url: string,
    token: string,
    body: unknown,
    headers: Record<string, string>,
    options?: PeerRequestOptions & { readonly initializing?: EnvironmentId },
  ) => {
    const request = HttpClientRequest.post(`${url}/mcp`).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...headers,
      }),
      HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
    );
    return scopedHttp.execute(request).pipe(
      Effect.flatMap((response) => {
        // A peer allocates its session before sending the body. A stalled body or a failed
        // notification must not keep that session alive after the client exits.
        const environmentId = options?.initializing;
        const sessionId = response.headers["mcp-session-id"];
        if (environmentId !== undefined && response.status === 200 && sessionId !== undefined) {
          const ids = owned.get(environmentId) ?? new Set<string>();
          ids.add(sessionId);
          owned.set(environmentId, ids);
        }
        return Effect.all({
          body:
            response.status === 200
              ? readBody(response, options?.maxResultBytes)
              : Effect.succeed(""),
          offline: isPeerRelayFailure(response),
        }).pipe(
          Effect.map(({ body, offline }) => ({
            status: response.status,
            headers: response.headers,
            body,
            offline,
          })),
        );
      }),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: options?.deadline ?? PEER_REQUEST_DEADLINE,
        orElse: () =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "Peer MCP request deadline exceeded",
              }),
            }),
          ),
      }),
    );
  };

  // A peer that renews a used link says when it now ends; one that does not sends nothing.
  const recordLinkExpiry = (
    link: PeerLinks.ResolvedPeerLink["link"],
    headers: Readonly<Record<string, string>>,
  ) =>
    Option.match(
      Option.filter(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        (expiresAt) => !DateTime.Equivalence(expiresAt, link.expiresAt),
      ),
      {
        onNone: () => Effect.void,
        onSome: (expiresAt) => links.recordExpiry(link.environmentId, expiresAt),
      },
    );

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* ({ link, url, token, callHeaders }: Peer) {
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer", version: "1" },
          },
        },
        callHeaders,
        { initializing: link.environmentId },
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      if (initialized.status === 401) yield* links.recordRejected(link.environmentId);
      if (initialized.offline) return yield* relayOffline("no");
      if (initialized.status >= 500) return yield* handshakeNoAnswer;
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: initialized.status === 401 ? "capability_denied" : "orchestration_error",
          executed: "no",
          message:
            initialized.status === 401
              ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
              : `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
        });
      }
      yield* recordLinkExpiry(link, initialized.headers);
      const notification = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...callHeaders, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      if (notification.offline) return yield* relayOffline("no");
      if (notification.status >= 500) return yield* handshakeNoAnswer;
      return sessionId;
    },
    (effect, { url }) =>
      effect.pipe(
        Effect.timeout(PeerLinks.probeTimeout(url)),
        Effect.catchTags({
          TimeoutError: () => Effect.fail(handshakeNoAnswer),
          HttpClientError: () => Effect.fail(handshakeNoAnswer),
        }),
      ),
  );

  const resultSchemaFailure = Effect.fnUntraced(function* (
    peer: Pick<Peer, "environmentId" | "label" | "serverVersion"> | undefined,
    tool: string,
    schemaPath: string,
  ) {
    if (peer !== undefined) {
      const message = peerVersionSkewMessage(peer);
      if (message !== undefined) {
        yield* links.recordUnreadable(peer.environmentId, peer.serverVersion);
        return new OrchestratorMcpFailure({
          code: "version_mismatch",
          executed: "unknown",
          tool,
          schemaPath,
          message,
        });
      }
    }
    return schemaFailure(tool, schemaPath, "unknown");
  });

  const startSession = Effect.fnUntraced(function* (peer: Peer) {
    const sessionId = yield* openSession(peer);
    // The initialized session outlives a request, including a long wait or cancellation.
    yield* Ref.update(sessions, (current) => new Map(current).set(peer.key, sessionId));
    return sessionId;
  });

  const currentSession = (peer: Peer) =>
    Ref.get(sessions).pipe(
      Effect.flatMap((current) => {
        const sessionId = current.get(peer.key);
        return sessionId === undefined ? startSession(peer) : Effect.succeed(sessionId);
      }),
    );

  /**
   * Posts the body `prepared` gives in its session, and once more after starting a new one when the
   * peer lost it. The peer may run other code then, so `prepared` runs again for the new one.
   */
  const send = Effect.fnUntraced(function* (
    peer: Peer,
    prepared: Effect.Effect<
      { readonly sessionId: string; readonly body: unknown },
      OrchestratorMcpFailure
    >,
    executed: Execution,
    options?: PeerRequestOptions,
  ) {
    const attempt = Effect.flatMap(prepared, ({ sessionId, body }) =>
      post(
        peer.url,
        peer.token,
        body,
        {
          ...peer.callHeaders,
          "mcp-session-id": sessionId,
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
        options,
      ).pipe(
        Effect.catchTags({
          HttpClientError: () =>
            Effect.fail(noAnswer(executed, "The linked environment stopped answering.")),
        }),
        Effect.map((response) => ({ sessionId, response })),
      ),
    );
    let sent = yield* attempt;
    if (sent.response.status === 404) {
      owned.get(peer.environmentId)?.delete(sent.sessionId);
      yield* startSession(peer);
      sent = yield* attempt;
    }
    const { response } = sent;
    if (response.status === 401) {
      yield* links.recordRejected(peer.link.environmentId);
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        executed: "no",
        message:
          "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      });
    }
    if (response.status === 403) return yield* linkedEnvironmentsOffThere;
    if (response.offline) return yield* relayOffline(executed);
    // A server error comes from the machine or a gateway on its route, after the call may have run.
    if (response.status >= 500) {
      return yield* new OrchestratorMcpFailure({
        code: "no_answer",
        executed,
        message:
          executed === "unknown"
            ? `The linked environment's address answered HTTP ${response.status}, so whether it acted is unknown.`
            : `The linked environment's address answered HTTP ${response.status} before the tool call. Try again.`,
      });
    }
    if (response.status !== 200) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        executed,
        message: `The linked environment answered HTTP ${response.status}.`,
      });
    }
    yield* recordLinkExpiry(peer.link, response.headers);
    return sent;
  });

  const decodeResponse = <A>(
    response: {
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly body: string;
    },
    decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
    executed: Execution,
  ) =>
    responsePayload(
      response.headers["content-type"],
      response.body,
      JSON_RPC_REQUEST_ID,
      executed,
    ).pipe(
      Effect.flatMap((payload) =>
        decode(payload).pipe(Effect.mapError(() => envelopeFailure(executed))),
      ),
    );

  const listInputSchemas = Effect.fnUntraced(function* (peer: Peer) {
    const { sessionId, response } = yield* send(
      peer,
      Effect.map(currentSession(peer), (sessionId) => ({
        sessionId,
        body: { jsonrpc: "2.0", id: JSON_RPC_REQUEST_ID, method: "tools/list" },
      })),
      "no",
    );
    const listed = yield* decodeResponse(response, decodeToolsListResponse, "no");
    if (listed.error !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        executed: "no",
        message: listed.error.message,
      });
    }
    if (listed.result === undefined) return yield* envelopeFailure("no");
    const schemas = new Map(listed.result.tools.map((tool) => [tool.name, tool.inputSchema]));
    const stillCurrent = (yield* Ref.get(sessions)).get(peer.key) === sessionId;
    if (stillCurrent) {
      yield* Ref.update(inputSchemas, (current) =>
        new Map(current).set(peer.key, { sessionId, serverVersion: peer.serverVersion, schemas }),
      );
    }
    return { sessionId, schemas, stillCurrent };
  });

  /**
   * The session to call in and the arguments to send there, once the peer's tool takes them all.
   * Ignorable arguments it lacks are left out, since its server refuses or drops arguments it
   * does not list. A peer without the tool is left to say so.
   */
  const checkedCall = Effect.fnUntraced(function* (
    peer: Peer,
    input: PeerCallInput<Schema.Decoder<unknown>>,
  ) {
    // This one-minute read has exactly one required argument in every version that serves it.
    // Older peers refuse the tool itself. Other calls still check the peer's advertised inputs.
    const fixedActivityRead =
      input.tool === "t3_shared_task_activity" &&
      Object.keys(input.arguments).length === 1 &&
      typeof input.arguments.scheduledTaskId === "string";
    if (fixedActivityRead || Object.values(input.arguments).every((value) => value === undefined)) {
      return { sessionId: yield* currentSession(peer), toolArguments: input.arguments };
    }
    const ignorable = new Set(input.ignorableArguments);
    const fitTo = (schemas: ReadonlyMap<string, unknown>) => {
      const lacked = schemas.has(input.tool)
        ? unknownArgumentDetails(schemas.get(input.tool), input.arguments)
        : [];
      // Only a whole top-level argument can be left out: a nested one would reach the peer.
      const leftOut = new Set(
        lacked.flatMap((entry) =>
          entry.parentPath === "" && ignorable.has(entry.key) ? [entry.key] : [],
        ),
      );
      return {
        unknown: lacked.flatMap((entry) =>
          entry.parentPath === "" && leftOut.has(entry.key) ? [] : [entry.path],
        ),
        toolArguments: Object.fromEntries(
          Object.entries(input.arguments).filter(([key]) => !leftOut.has(key)),
        ),
      };
    };
    // A pass ends without an answer only when another call started a new session while it listed.
    while (true) {
      const sessionId = (yield* Ref.get(sessions)).get(peer.key);
      const cached = (yield* Ref.get(inputSchemas)).get(peer.key);
      if (
        cached !== undefined &&
        cached.sessionId === sessionId &&
        cached.serverVersion === peer.serverVersion
      ) {
        const fit = fitTo(cached.schemas);
        if (fit.unknown.length === 0) {
          return { sessionId: cached.sessionId, toolArguments: fit.toolArguments };
        }
      }
      // Listed again before a refusal, since the peer may have restarted since.
      const listed = yield* listInputSchemas(peer);
      const { unknown, toolArguments } = fitTo(listed.schemas);
      if (unknown.length === 0) return { sessionId: listed.sessionId, toolArguments };
      if (!listed.stillCurrent) continue;
      const them = unknown.length === 1 ? "it" : "them";
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        executed: "no",
        message: `${peer.label} runs T3.CodeShip ${peer.serverVersion}, whose ${input.tool} does not take ${unknown.join(", ")}. Update T3.CodeShip on ${peer.label} to use ${them}, or leave ${them} out.`,
      });
    }
  });

  /**
   * The peer's result decoded with `success`, or none when the peer has no such tool. Its callers
   * own the span and record the outcome on the link.
   */
  const request = Effect.fnUntraced(function* (input: PeerCallInput<Schema.Decoder<unknown>>) {
    const resolved = yield* links
      .resolve(input.environmentId)
      .pipe(Effect.mapError((error) => fromLinkError(error, input.tool)));
    const peer: Peer = {
      link: resolved.link,
      environmentId: input.environmentId,
      key: `${input.environmentId} ${resolved.url}`,
      label: resolved.link.label,
      url: resolved.url,
      token: resolved.token,
      serverVersion: resolved.serverVersion,
      callHeaders: {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
        ...(input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
              ...(input.sender.drains === true
                ? { [McpInvocationContext.SENDER_DRAINS_HEADER]: "1" }
                : {}),
            }),
        ...(input.demandId === undefined
          ? {}
          : { [McpInvocationContext.DEMAND_HEADER]: input.demandId }),
      },
    };
    const { response } = yield* send(
      peer,
      Effect.map(checkedCall(peer, input), ({ sessionId, toolArguments }) => ({
        sessionId,
        body: {
          jsonrpc: "2.0",
          id: JSON_RPC_REQUEST_ID,
          method: "tools/call",
          params: { name: input.tool, arguments: toolArguments },
        },
      })),
      "unknown",
      input,
    );
    const body = yield* decodeResponse(response, decodeToolCallResponse, "unknown");
    if (
      body.error?.code === INVALID_PARAMS &&
      body.error.message === `Tool '${input.tool}' not found`
    ) {
      return Result.succeed(Option.none<unknown>());
    }
    if (body.error !== undefined)
      return Result.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: body.error.message,
          executed: body.error.code === INVALID_PARAMS ? "no" : "unknown",
        }),
      );
    if (body.result === undefined) {
      return yield* envelopeFailure("unknown");
    }
    const text = body.result.content.map((part) => part.text ?? "").join("");
    if (
      input.maxResultBytes !== undefined &&
      Buffer.byteLength(text, "utf8") > input.maxResultBytes
    ) {
      return yield* answerTooLarge(input.maxResultBytes);
    }
    if (body.result.isError === true) return Result.fail(refusedByPeer(text));
    const value = yield* Effect.fromOption(decodeJson(text)).pipe(
      Effect.mapError(() => framingFailure("unknown")),
    );
    return Result.succeed(
      Option.some(
        yield* SchemaParser.decodeUnknownEffect(input.success)(value).pipe(
          Effect.catch((error) =>
            resultSchemaFailure(peer, input.tool, `$${schemaIssuePath(error)}`).pipe(
              Effect.flatMap(Effect.fail),
            ),
          ),
        ),
      ),
    );
  });

  const recorded = <A>(
    effect: Effect.Effect<A, OrchestratorMcpFailure>,
    input: { readonly environmentId: EnvironmentId },
  ) =>
    effect.pipe(
      Effect.tapError((error) =>
        links.recordOutcome(input.environmentId, { error: error.message }),
      ),
      Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
    );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(function* (input) {
    const result = yield* recorded(request(input), input).pipe(Effect.flatMap(Effect.fromResult));
    if (Option.isNone(result)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Tool '${input.tool}' not found`,
      });
    }
    return result.value;
  });

  const callIfAvailable: PeerMcpClient["Service"]["callIfAvailable"] = Effect.fn(
    "PeerMcpClient.callIfAvailable",
  )(function* (input) {
    return yield* recorded(request(input), input).pipe(Effect.flatMap(Effect.fromResult));
  });

  const recordResultSchemaFailure: PeerMcpClient["Service"]["recordResultSchemaFailure"] =
    Effect.fn("PeerMcpClient.recordResultSchemaFailure")(
      function* (environmentId, tool, schemaPath) {
        const resolved = yield* links.resolve(environmentId).pipe(Effect.option);
        const peer = Option.map(resolved, ({ link, serverVersion }) => ({
          label: link.label,
          serverVersion,
          environmentId,
        }));
        const failure = yield* resultSchemaFailure(Option.getOrUndefined(peer), tool, schemaPath);
        yield* links.recordOutcome(environmentId, { error: failure.message });
        return {
          failure,
          peerVersionMatches:
            Option.isSome(peer) && peerVersionOrder(peer.value.serverVersion) === 0,
        };
      },
    );

  return PeerMcpClient.of({ call, callIfAvailable, recordResultSchemaFailure });
});

export const layer = Layer.effect(PeerMcpClient, make);
