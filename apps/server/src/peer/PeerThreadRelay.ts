import {
  type EnvironmentId,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  type PeerLinkError,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
  type PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
  type PeerLinkThreadSubscribeInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeerLinks from "./PeerLinks.ts";

/**
 * The linked environment sends a heartbeat every 20 seconds, so a stream this quiet has lost its
 * connection without closing it.
 */
const SILENT_STREAM_TIMEOUT = Duration.seconds(75);
const WAKE_COMMAND_TIMEOUT = Duration.minutes(2);
/** How long a machine whose wake command succeeded is shown as starting before it counts as not answering. */
const WAKE_BOOT_GRACE = Duration.minutes(3);

type WakeState =
  | { readonly state: "waking"; readonly until: number | null }
  | { readonly state: "failed"; readonly message: string };

// The command's output stays on this machine: a reader of the thread sees only how it failed.
const wakeFailureMessage = (failure: ProcessRunner.ProcessRunError | number) =>
  typeof failure === "number"
    ? `The wake command exited with code ${failure}.`
    : failure._tag === "ProcessTimeoutError"
      ? `The wake command did not finish within ${Duration.toMinutes(WAKE_COMMAND_TIMEOUT)} minutes.`
      : failure._tag === "ProcessSpawnError"
        ? "The wake command could not be started."
        : "The wake command failed.";

/**
 * Relays a linked environment's thread to a client of this environment, over the link this
 * environment already holds. The stream is the linked environment's own thread subscription,
 * passed on item by item; nothing is held here once the client stops listening.
 */
export class PeerThreadRelay extends Context.Service<
  PeerThreadRelay,
  {
    /** A snapshot of the thread, then its live items, until the client or the peer ends it. */
    readonly subscribe: (
      input: PeerLinkThreadSubscribeInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
    /** The turns before a snapshot's window, as the owner's client pages them. */
    readonly historyPage: (
      input: PeerLinkThreadHistoryInput,
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, PeerLinkThreadReadError>;
    /** One item in full, for a row the reader opens. */
    readonly item: (
      input: PeerLinkThreadItemInput,
    ) => Effect.Effect<OrchestrationV2GetTurnItemResult, PeerLinkThreadReadError>;
  }
>()("t3/peer/PeerThreadRelay") {}

const decodeStreamItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeItem = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const unreachable = (label: string, cause?: unknown) =>
  new PeerLinkThreadReadError({
    reason: "unreachable",
    label,
    message: `${label} did not answer.`,
    ...(cause === undefined ? {} : { cause }),
  });

/** A link that cannot be used, as the client that asked hears it. */
const fromLinkError = (error: PeerLinkError, label: string) =>
  new PeerLinkThreadReadError({
    reason:
      error.reason === "unknown_link" ||
      error.reason === "expired" ||
      error.reason === "incompatible"
        ? error.reason
        : "unreachable",
    label,
    message: error.message,
    cause: error,
  });

/** The linked environment's refusal, as the client that asked hears it. */
const fromStatus = (status: number, code: string | undefined, label: string) => {
  if (status === 404 && code === "thread_not_found") {
    return new PeerLinkThreadReadError({
      reason: "thread_not_found",
      label,
      message: `That thread is no longer on ${label}.`,
    });
  }
  // An address that stopped serving the route, as after a downgrade there.
  if (status === 404) {
    return new PeerLinkThreadReadError({
      reason: "incompatible",
      label,
      message: `${label} runs a T3 Code version that does not share its threads over a link. Update it to read its threads from here.`,
    });
  }
  if (status === 401 || status === 403) {
    return new PeerLinkThreadReadError({
      reason: "rejected",
      label,
      message:
        code === "linked_environments_off"
          ? `${label} has Linked environments turned off. Turn it on in its Settings → Labs.`
          : `${label} refused the read. Its link may have been revoked there; link it again.`,
    });
  }
  return unreachable(label, `HTTP ${status}`);
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  // A wake outlives the read that started it, so the next read finds it under way.
  const wakeScope = yield* Effect.scope;
  const wakes = new Map<EnvironmentId, WakeState>();

  const runWake = (environmentId: EnvironmentId, command: string) =>
    processRunner
      .run({
        ...(platform === "win32"
          ? { command: "cmd.exe", args: ["/d", "/s", "/c", command] }
          : { command: "/bin/sh", args: ["-c", command] }),
        timeout: WAKE_COMMAND_TIMEOUT,
        maxOutputBytes: 4_096,
        outputMode: "truncate",
      })
      .pipe(
        Effect.flatMap((output) =>
          output.code === 0
            ? // A machine that comes back at a new address prints it, one per line.
              links
                .addUrls(
                  environmentId,
                  output.stdout.split("\n").flatMap((line) => {
                    const url = URL.parse(line.trim());
                    return url?.protocol === "https:" || url?.protocol === "http:"
                      ? [url.href]
                      : [];
                  }),
                )
                .pipe(Effect.as(null))
            : Effect.succeed(wakeFailureMessage(Number(output.code))),
        ),
        Effect.catch((error) =>
          Effect.logWarning("A linked environment's wake command failed", {
            environmentId,
            failure: error._tag,
          }).pipe(Effect.as(wakeFailureMessage(error))),
        ),
        Effect.flatMap((failure) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              wakes.set(
                environmentId,
                failure === null
                  ? { state: "waking", until: now + Duration.toMillis(WAKE_BOOT_GRACE) }
                  : { state: "failed", message: failure },
              );
            }),
          ),
        ),
        Effect.withSpan("PeerThreadRelay.wake"),
        Effect.forkIn(wakeScope, { startImmediately: true }),
      );

  /**
   * No address of the link answers. Only a read the user asked for (`wakeRequested`) runs the
   * wake command, and not while an earlier wake is still starting the machine: each start counts
   * against the host's allowance. Other reads only report how the last wake went.
   */
  const notAnswering = Effect.fn("PeerThreadRelay.notAnswering")(function* (
    environmentId: EnvironmentId,
    label: string,
    error: PeerLinkError,
    wakeRequested: boolean,
  ): Effect.fn.Return<never, PeerLinkThreadReadError> {
    const command = yield* links
      .wakeCommand(environmentId)
      .pipe(Effect.orElseSucceed(() => Option.none<string>()));
    const fail = (wake: "waking" | "failed" | "none", message: string) =>
      new PeerLinkThreadReadError({ reason: "unreachable", label, message, wake, cause: error });
    if (Option.isNone(command)) return yield* fail("none", error.message);
    const current = wakes.get(environmentId);
    const now = yield* Clock.currentTimeMillis;
    const starting = current?.state === "waking" && (current.until === null || current.until > now);
    if (!starting && wakeRequested) {
      wakes.set(environmentId, { state: "waking", until: null });
      yield* runWake(environmentId, command.value);
    } else if (!starting) {
      if (current?.state === "failed") return yield* fail("failed", current.message);
      return yield* fromLinkError(error, label);
    }
    return yield* fail("waking", `${label} is starting.`);
  });

  /**
   * Asks the linked environment for `route` of the thread. The response stays open until the
   * scope closes, which is what ends a stream the client stopped listening to.
   */
  const open = Effect.fn("PeerThreadRelay.open")(function* (
    input: PeerLinkThreadInput,
    route: string,
    params: Record<string, string>,
    wakeRequested = false,
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      /** How long the peer may take over the rest of an answer that is not a stream. */
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    if (!(yield* links.enabled)) {
      return yield* new PeerLinkThreadReadError({
        reason: "disabled",
        label: null,
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const link = yield* links.get(input.environmentId).pipe(
      Effect.mapError(
        (error) =>
          new PeerLinkThreadReadError({
            reason: "unreachable",
            label: null,
            message: "This environment could not read its links.",
            cause: error,
          }),
      ),
    );
    if (Option.isNone(link)) {
      return yield* new PeerLinkThreadReadError({
        reason: "unknown_link",
        label: null,
        message: "This environment is no longer linked to the one this thread is on.",
      });
    }
    const { label } = link.value;
    const resolved = yield* links
      .resolve(input.environmentId)
      .pipe(
        Effect.catch((error) =>
          error.reason === "unreachable"
            ? notAnswering(input.environmentId, label, error, wakeRequested)
            : Effect.fail(fromLinkError(error, label)),
        ),
      );
    wakes.delete(input.environmentId);
    if (resolved.capabilities.linkThreadStream !== true) {
      return yield* fromStatus(404, undefined, label);
    }
    const timeout = PeerLinks.probeTimeout(resolved.url);
    const query = new URLSearchParams({ thread: input.threadId, ...params });
    const response = yield* HttpClient.withScope(httpClient)
      .execute(
        HttpClientRequest.get(`${resolved.url}${route}?${query}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
        ),
      )
      .pipe(
        // Bounds the headers only: an open stream stays quiet for as long as the thread does.
        Effect.timeout(timeout),
        // Not recorded: listing checks again whether the peer answers.
        Effect.mapError((error) => unreachable(label, error)),
      );
    if (response.status !== 200) {
      // A refusal whose body never arrives is still the refusal its status names.
      const refusal = yield* response.json.pipe(
        Effect.timeout(timeout),
        Effect.map(decodeRefusal),
        Effect.orElseSucceed(() => Option.none()),
      );
      const failure = fromStatus(response.status, Option.getOrUndefined(refusal)?.error, label);
      // A refusal is still an answer: the link reached the peer, except where it was turned away.
      yield* links.recordOutcome(input.environmentId, {
        error: failure.reason === "thread_not_found" ? null : failure.message,
      });
      return yield* failure;
    }
    yield* links.recordOutcome(input.environmentId, { error: null });
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(input.environmentId, renewed.value);
    return { label, response, timeout };
  });

  const readJson = <A>(
    opened: ReturnType<typeof open>,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    opened.pipe(
      Effect.flatMap(({ label, response, timeout }) =>
        response.json.pipe(
          // A peer that sends headers and then stalls must not leave the read waiting.
          Effect.timeout(timeout),
          Effect.flatMap(decode),
          Effect.mapError((error) => unreachable(label, error)),
        ),
      ),
      Effect.scoped,
    );

  const subscribe: PeerThreadRelay["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      open(input, PEER_LINK_THREAD_STREAM_ROUTE, {}, input.wake === true).pipe(
        Effect.map(({ label, response }) =>
          response.stream.pipe(
            Stream.timeoutOrElse({
              duration: SILENT_STREAM_TIMEOUT,
              orElse: () => Stream.fail(unreachable(label)),
            }),
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            // An item this version cannot read is skipped, as the owner's own client skips it.
            // That includes an event type from a newer peer, which cannot be encoded again.
            Stream.filterMap((event) => {
              const item = decodeStreamItem(event.data);
              return Option.isSome(item) && item.value.kind !== "unknown-event"
                ? Result.succeed(item.value)
                : Result.failVoid;
            }),
            Stream.mapError((error) =>
              error._tag === "PeerLinkThreadReadError" ? error : unreachable(label, error),
            ),
            // The peer closed the stream: the client hears it and asks again.
            Stream.concat(Stream.fail(unreachable(label))),
          ),
        ),
      ),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribe"));

  return PeerThreadRelay.of({
    subscribe,
    historyPage: Effect.fn("PeerThreadRelay.historyPage")((input) =>
      readJson(
        open(input, PEER_LINK_THREAD_HISTORY_ROUTE, { cursor: input.cursor }),
        decodeHistoryPage,
      ),
    ),
    item: Effect.fn("PeerThreadRelay.item")((input) =>
      readJson(open(input, PEER_LINK_THREAD_ITEM_ROUTE, { item: input.itemId }), decodeItem),
    ),
  });
});

export const layer = Layer.effect(PeerThreadRelay, make);
