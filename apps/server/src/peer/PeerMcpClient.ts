import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLinkError,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a T3 Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's T3 MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      /**
       * The link session (`PeerLinks.tokenSessionId`) the call must leave under. Linking again
       * makes another session there, which would run a repeated call a second time, so a call
       * whose link was removed or replaced since fails with `linkChanged` and nothing is sent.
       */
      readonly sessionId?: string | undefined;
      /**
       * The limits a tool request carries, read as it is about to leave; `limits` is then the
       * handshake's alone. Resolving the link and starting a session can take long enough for
       * the caller to be lowered meanwhile. A failure sends nothing.
       */
      readonly limitsAtSend?: Effect.Effect<PeerCallLimits, OrchestratorMcpFailure> | undefined;
      /**
       * How long a tool request that left may wait for its answer; unset, as long as the peer
       * takes, which a thread wait needs. Run out, the call may still have run there.
       */
      readonly replyTimeout?: Duration.Duration | undefined;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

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
const decodeToolCallResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCallResponse));
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String }),
  ),
);

const NOTHING_SENT =
  "The call did not run there. Retry once in a moment; if it fails again, tell the user instead of retrying.";
const OUTCOME_UNKNOWN =
  "The call may still have run there. Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown.";

/**
 * A tool request that left with no answer this side can read, so the call may have run there.
 * To the agent it is the failure it always was; `RemoteDelegation` asks again for a launch
 * that ends this way.
 */
class OutcomeUnknown extends OrchestratorMcpFailure.extend<OutcomeUnknown>("PeerOutcomeUnknown")(
  {},
) {}
// Typed as a plain test: the class adds no field, so a type guard would narrow every failure away.
export const isOutcomeUnknown: (failure: OrchestratorMcpFailure) => boolean =
  Schema.is(OutcomeUnknown);

/**
 * A failure the tool there returned as its result, so the call ran there and this is its answer.
 * Every other failure is this side's or the route's. `RemoteDelegation` tells the two apart for
 * an `orchestration_error`, which both can carry.
 */
class ReturnedThere extends OrchestratorMcpFailure.extend<ReturnedThere>("PeerReturnedFailure")(
  {},
) {}
// Typed as a plain test, as `isOutcomeUnknown` is.
export const isReturnedThere: (failure: OrchestratorMcpFailure) => boolean =
  Schema.is(ReturnedThere);

/** A call bound to a link session found another link, or none. Nothing was sent. */
const linkChanged = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "The link to the environment was removed or replaced, so the call was not sent.",
});

/**
 * A lost transport, as the agent that asked hears it: what kind of failure it
 * was, whether the call can have run there, and whether to retry. All stay
 * `orchestration_error`, which `RemoteDelegation` already follows again.
 */
export const transportFailure = {
  /** No address answered as this peer, so the token never left. */
  unreachable: (didNotAnswer: string) =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `${didNotAnswer} It may be offline or asleep, or its address may have changed, and the call did not run there. Retrying right away rarely helps: go on with other work and try again later, or tell the user it is unreachable.`,
    }),
  /** The peer answered the reachability check, then no session started. */
  sessionNotStarted: new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOTHING_SENT}`,
  }),
  /** The tool request left and no reply came back. */
  replyLost: new OutcomeUnknown({
    code: "orchestration_error",
    message: `The connection to the linked environment dropped before its reply arrived. ${OUTCOME_UNKNOWN}`,
  }),
  /** The tool request left and its reply did not come within the caller's `replyTimeout`. */
  replyTimedOut: new OutcomeUnknown({
    code: "orchestration_error",
    message: `The linked environment did not answer in time. ${OUTCOME_UNKNOWN}`,
  }),
  /** A proxy can time out after the peer has accepted a tool request. */
  gateway: (status: number, toolRequestSent: boolean) =>
    new (toolRequestSent ? OutcomeUnknown : OrchestratorMcpFailure)({
      code: "orchestration_error",
      message: `The linked environment's address answered HTTP ${status} instead of T3 Code. That is usually a tunnel or proxy in front of it reporting that T3 Code there is down, restarting, or took too long. ${toolRequestSent ? OUTCOME_UNKNOWN : NOTHING_SENT}`,
    }),
};

/** The handshake's own transport failure, kept apart from one after the tool request left. */
class PeerSessionNotStarted extends Schema.TaggedError<PeerSessionNotStarted>()(
  "PeerSessionNotStarted",
  { cause: Schema.Defect() },
) {}

/** A timeout or server error at the peer's address says nothing lasting about the link. */
class PeerGatewayError extends Schema.TaggedError<PeerGatewayError>()("PeerGatewayError", {
  status: Schema.Number,
  toolRequestSent: Schema.Boolean,
}) {}

/** A tool request that left got no reply within `replyTimeout`. It says nothing about the link. */
class PeerReplyTimedOut extends Schema.TaggedError<PeerReplyTimedOut>()("PeerReplyTimedOut", {}) {}

/** `limitsAtSend` failed, so nothing was sent. It says nothing about the link. */
class PeerCallHeld extends Schema.TaggedError<PeerCallHeld>()("PeerCallHeld", {
  failure: OrchestratorMcpFailure,
}) {}

/** A peer link problem, as the agent that asked hears it. */
export const fromLinkError = (error: PeerLinkError) =>
  error.reason === "unreachable"
    ? transportFailure.unreachable(error.message)
    : new OrchestratorMcpFailure({
        code:
          error.reason === "unknown_link"
            ? "invalid_request"
            : error.reason === "expired" || error.reason === "incompatible"
              ? "capability_denied"
              : "orchestration_error",
        message: error.message,
      });

/** A peer whose links are off, by policy or an older one's Labs beta. Not final: a task there resumes once they are on. */
const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message:
    "The linked environment has linked environments turned off, by its organization's policy or, on an older version, in its Settings → Labs.",
});

/** The body of an MCP response: JSON, or a single server-sent event carrying JSON. */
const responseJson = (contentType: string | undefined, text: string) =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const post = (url: string, token: string, body: unknown, headers: Record<string, string>) =>
    httpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...headers,
        }),
        HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
      ),
    );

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
    function* (
      { link, url, token }: PeerLinks.ResolvedPeerLink,
      limitHeader: Record<string, string>,
    ) {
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
        limitHeader,
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      if (initialized.status >= 500) {
        return yield* new PeerGatewayError({ status: initialized.status, toolRequestSent: false });
      }
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: initialized.status === 401 ? "capability_denied" : "orchestration_error",
          message:
            initialized.status === 401
              ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
              : `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
        });
      }
      yield* recordLinkExpiry(link, initialized.headers);
      const notified = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...limitHeader, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      if (notified.status >= 500) {
        return yield* new PeerGatewayError({ status: notified.status, toolRequestSent: false });
      }
      return sessionId;
    },
    // The handshake is always bounded. A forwarded tool call may wait for minutes, so only its
    // caller's `replyTimeout` bounds it.
    (effect, { url }) =>
      effect.pipe(
        Effect.timeout(PeerLinks.probeTimeout(url)),
        Effect.catchTags({
          HttpClientError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
          TimeoutError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
        }),
      ),
  );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(
    function* (input) {
      const resolved = yield* links.resolve(input.environmentId).pipe(
        Effect.catchIf(
          (error) => input.sessionId !== undefined && error.reason === "unknown_link",
          () => Effect.fail(linkChanged),
        ),
      );
      // Checked on the token this call sends, so no link made in between can carry it.
      if (
        input.sessionId !== undefined &&
        PeerLinks.tokenSessionId(resolved.token) !== input.sessionId
      ) {
        return yield* linkChanged;
      }
      // What the next request carries: a later handshake never asks for more than a tool request did.
      let limits = input.limits;
      const limitHeader = () => ({
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${limits.runtimeMode}/${limits.interactionMode}`,
      });
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      // The peer keeps the name this environment paired with; this one follows a rename.
      const labelHeader = {
        [McpInvocationContext.LINK_LABEL_HEADER]: encodeURIComponent(
          `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${(yield* environment.getDescriptor).label}`.toWellFormed(),
        ),
      };
      const sessionKey = `${input.environmentId} ${resolved.url}`;
      // Bounds each wait on the tool request's reply: its headers, then its body, which an
      // event-stream reply holds until the tool ends.
      const awaitReply = <A, E, R>(reply: Effect.Effect<A, E, R>) =>
        input.replyTimeout === undefined
          ? reply
          : reply.pipe(
              Effect.timeout(input.replyTimeout),
              Effect.catchTags({ TimeoutError: () => Effect.fail(new PeerReplyTimedOut()) }),
            );
      const callOnce = Effect.fnUntraced(function* (sessionId: string) {
        if (input.limitsAtSend !== undefined) {
          limits = yield* input.limitsAtSend.pipe(
            Effect.mapError((failure) => new PeerCallHeld({ failure })),
          );
        }
        return yield* awaitReply(
          post(
            resolved.url,
            resolved.token,
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: input.tool, arguments: input.arguments },
            },
            {
              ...limitHeader(),
              ...senderHeader,
              ...labelHeader,
              "mcp-session-id": sessionId,
              "mcp-protocol-version": PROTOCOL_VERSION,
            },
          ),
        );
      });
      const existing = (yield* Ref.get(sessions)).get(sessionKey);
      const sessionId = existing ?? (yield* openSession(resolved, limitHeader()));
      // The initialized session outlives a tool request, including a long wait or cancellation.
      if (existing === undefined) {
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, sessionId));
      }
      let response = yield* callOnce(sessionId);
      if (response.status === 404) {
        const renewed = yield* openSession(resolved, limitHeader());
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, renewed));
        response = yield* callOnce(renewed);
      }
      if (response.status === 401) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        });
      }
      if (response.status === 403) return yield* linkedEnvironmentsOffThere;
      if (response.status === 408 || response.status >= 500) {
        return yield* new PeerGatewayError({ status: response.status, toolRequestSent: true });
      }
      // A successful HTTP response without an MCP result is a lost reply. Decode
      // all 2xx responses below so an empty 202 or 204 keeps the launch recoverable.
      if (response.status < 200 || response.status >= 300) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The linked environment answered HTTP ${response.status}.`,
        });
      }
      yield* recordLinkExpiry(resolved.link, response.headers);
      const body = yield* decodeToolCallResponse(
        responseJson(response.headers["content-type"], yield* awaitReply(response.text)),
      ).pipe(
        // Cut short or mangled on the way back: the call may have run there all the same.
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the peer's malformed answer is not relayed to the agent
            new OutcomeUnknown({
              code: "orchestration_error",
              message: "The linked environment answered in an unexpected shape.",
            }),
        ),
      );
      if (body.error !== undefined) {
        return Result.fail(
          // An internal error can follow a call that ran there, where every other JSON-RPC error
          // turns the request away before it runs.
          body.error.code === McpSchema.INTERNAL_ERROR_CODE
            ? new OutcomeUnknown({
                code: "orchestration_error",
                message: `The linked environment answered with an internal error. ${OUTCOME_UNKNOWN}`,
              })
            : new OrchestratorMcpFailure({ code: "invalid_request", message: body.error.message }),
        );
      }
      if (body.result === undefined) {
        return yield* new OutcomeUnknown({
          code: "orchestration_error",
          message: "The linked environment returned no result.",
        });
      }
      const text = body.result.content.map((part) => part.text ?? "").join("");
      if (body.result.isError === true) {
        // A refusal keeps the peer's own code, so the agent sees why it was refused.
        const refused = decodeFailure(text);
        return Result.fail(
          new ReturnedThere(
            refused._tag === "Some"
              ? { code: refused.value.code, message: refused.value.message }
              : {
                  code: "orchestration_error",
                  message: text || "The linked environment refused the call.",
                },
          ),
        );
      }
      const success = Schema.fromJsonString(input.success);
      return yield* Schema.decodeEffect(success)(text).pipe(
        Effect.map(Result.succeed),
        // The call ran there; only its answer cannot be read here.
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the peer's malformed answer is not relayed to the agent
            new OutcomeUnknown({
              code: "orchestration_error",
              message:
                "The linked environment's answer did not match this version. Update both environments.",
            }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          // Listing checks again whether the peer answers, so a stored
          // "did not answer" would only outlast the peer waking up.
          error === linkChanged ||
          error._tag === "PeerCallHeld" ||
          error._tag === "PeerReplyTimedOut" ||
          error._tag === "HttpClientError" ||
          error._tag === "PeerSessionNotStarted" ||
          error._tag === "PeerGatewayError" ||
          (error._tag === "PeerLinkError" && error.reason === "unreachable")
            ? Effect.void
            : links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        Effect.catchTags({
          PeerLinkError: (error) => Effect.fail(fromLinkError(error)),
          PeerCallHeld: ({ failure }) => Effect.fail(failure),
          PeerReplyTimedOut: () => Effect.fail(transportFailure.replyTimedOut),
          PeerSessionNotStarted: () => Effect.fail(transportFailure.sessionNotStarted),
          PeerGatewayError: (error) =>
            Effect.fail(transportFailure.gateway(error.status, error.toolRequestSent)),
          // Past the handshake, so the tool request left before the transport dropped.
          HttpClientError: () => Effect.fail(transportFailure.replyLost),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
