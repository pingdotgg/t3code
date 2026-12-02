import {
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  type PeerLinkError,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
  type PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";

/**
 * The linked environment sends a heartbeat every 20 seconds, so a stream this quiet has lost its
 * connection without closing it.
 */
const SILENT_STREAM_TIMEOUT = Duration.seconds(75);

/**
 * Relays a linked environment's thread to a client of this environment, over the link this
 * environment already holds. The stream is the linked environment's own thread subscription,
 * passed on item by item. A copy of the thread is kept here until the link goes (see `capture`),
 * and is what a reader sees while the machine is stopped or deleted.
 */
export class PeerThreadRelay extends Context.Service<
  PeerThreadRelay,
  {
    /** A snapshot of the thread, then its live items, until the client or the peer ends it. */
    readonly subscribe: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
    /** The turns before a snapshot's window, as the owner's client pages them. */
    readonly historyPage: (
      input: PeerLinkThreadHistoryInput,
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, PeerLinkThreadReadError>;
    /**
     * Copies the whole thread (its snapshot and every earlier page) into this environment, so it
     * still opens once the linked machine is stopped or gone. Called as work there ends a turn,
     * whether or not anyone reads it. Never fails: a copy that cannot be taken keeps the last one.
     */
    readonly capture: (input: PeerLinkThreadInput) => Effect.Effect<void>;
    /** One item in full, for a row the reader opens. */
    readonly item: (
      input: PeerLinkThreadItemInput,
    ) => Effect.Effect<OrchestrationV2GetTurnItemResult, PeerLinkThreadReadError>;
  }
>()("t3/peer/PeerThreadRelay") {}

const decodeStreamItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const HistoryPageJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeHistoryPageJson = Schema.encodeEffect(HistoryPageJson);
const decodeHistoryPageJson = Schema.decodeUnknownEffect(HistoryPageJson);
/** A copy stops here, so a peer that pages forever cannot hold the capture. */
const MAX_CAPTURED_PAGES = 1_000;
/** How long a capture waits for the snapshot that opens the thread's stream. */
const CAPTURE_SNAPSHOT_TIMEOUT = Duration.seconds(30);
const decodeItem = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const ItemJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const encodeItemJson = Schema.encodeEffect(ItemJson);
const decodeItemJson = Schema.decodeUnknownEffect(ItemJson);
/** A capture fetches at most this many rows in full, so a huge thread cannot hold it. */
const MAX_CAPTURED_ITEMS = 500;

/**
 * Rows whose full body a reader fetches on demand because the wire form leaves it out; mirrors
 * the client's `turnItemNeedsDetailFetch`, so the copy can answer those reads.
 */
const hasOmittedDetail = (item: OrchestrationV2TurnItem): boolean => {
  switch (item.type) {
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return true;
    case "notification":
      return item.detailTruncated === true || item.source.kind === "command";
    default:
      return false;
  }
};

/** Reads that the copy kept here answers when the linked machine cannot. */
const answersFromCopy = (error: PeerLinkThreadReadError) =>
  // A deleted worker's link is removed or expires; its threads are still this environment's.
  error.reason === "unreachable" || error.reason === "expired" || error.reason === "unknown_link";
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
  const sql = yield* SqlClient.SqlClient;

  /** Replaces the copy of a thread with `snapshot` and the pages before it. */
  const replaceCopy = (
    input: PeerLinkThreadInput,
    snapshot: { readonly sequence: number; readonly json: string },
    pages: ReadonlyArray<{ readonly cursor: string; readonly json: string }>,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        // Removes the events and pages of the copy before, by cascade.
        yield* sql`
          DELETE FROM peer_linked_thread_snapshots
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        `;
        yield* sql`
          INSERT INTO peer_linked_thread_snapshots
            (environment_id, thread_id, snapshot_sequence, item_json)
          VALUES (${input.environmentId}, ${input.threadId}, ${snapshot.sequence}, ${snapshot.json})
        `;
        for (const page of pages) {
          yield* sql`
            INSERT OR REPLACE INTO peer_linked_thread_history_pages
              (environment_id, thread_id, cursor, page_json)
            VALUES (${input.environmentId}, ${input.threadId}, ${page.cursor}, ${page.json})
          `;
        }
      }),
    );

  /**
   * Adds what a reader is shown live to the copy: each event after its snapshot, and a snapshot
   * only when it holds the whole thread, since a window would drop the copy's earlier pages.
   */
  const keep = Effect.fn("PeerThreadRelay.keep")(
    function* (input: PeerLinkThreadInput, item: OrchestrationV2ThreadStreamItem) {
      if (item.kind === "event") {
        const json = yield* encodeStreamItem(item);
        yield* sql`
          INSERT OR IGNORE INTO peer_linked_thread_events
            (environment_id, thread_id, sequence, item_json)
          SELECT environment_id, thread_id, ${item.sequence}, ${json}
          FROM peer_linked_thread_snapshots
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
            AND snapshot_sequence < ${item.sequence}
        `;
        return;
      }
      if (item.kind !== "snapshot" || item.hasMoreHistory === true) return;
      const json = yield* encodeStreamItem(item);
      yield* replaceCopy(input, { sequence: item.snapshotSequence, json }, []);
    },
    // A copy that cannot be written leaves the live read as it was.
    Effect.catchCause((cause) => Effect.logWarning("Could not keep a linked thread", cause)),
  );

  /** The copy's page that `cursor` continues to, for a reader whose machine does not answer. */
  const keptPage = (input: PeerLinkThreadHistoryInput) =>
    sql<{ readonly page_json: string }>`
      SELECT page_json FROM peer_linked_thread_history_pages
      WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        AND cursor = ${input.cursor}
    `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.succeedNone
          : decodeHistoryPageJson(rows[0].page_json).pipe(Effect.asSome),
      ),
      Effect.orElseSucceed(() => Option.none<OrchestrationV2ThreadHistoryPage>()),
    );

  /** This environment's copy of the thread: its last snapshot, then the items relayed since. */
  const kept = (input: PeerLinkThreadInput) =>
    Stream.unwrap(
      sql<{ readonly item_json: string }>`
        SELECT item_json FROM (
          SELECT item_json, -1 AS sequence FROM peer_linked_thread_snapshots
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
          UNION ALL
          SELECT item_json, sequence FROM peer_linked_thread_events
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        ) ORDER BY sequence
      `.pipe(
        Effect.map((rows) =>
          Stream.fromIterable(rows).pipe(
            Stream.filterMap((row) => {
              const item = decodeStreamItem(row.item_json);
              return Option.isSome(item) ? Result.succeed(item.value) : Result.failVoid;
            }),
          ),
        ),
        Effect.orElseSucceed(() => Stream.empty),
      ),
    );

  /**
   * Asks the linked environment for `route` of the thread. The response stays open until the
   * scope closes, which is what ends a stream the client stopped listening to.
   */
  const open = Effect.fn("PeerThreadRelay.open")(function* (
    input: PeerLinkThreadInput,
    route: string,
    params: Record<string, string>,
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
      .pipe(Effect.mapError((error) => fromLinkError(error, label)));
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

  const relay = (input: PeerLinkThreadInput) =>
    Stream.unwrap(
      open(input, PEER_LINK_THREAD_STREAM_ROUTE, {}).pipe(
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
    );

  const subscribe: PeerThreadRelay["Service"]["subscribe"] = (input) =>
    Stream.suspend(() => {
      let relayed = false;
      return relay(input).pipe(
        Stream.tap((item) => {
          relayed = true;
          return keep(input, item);
        }),
        // A machine that does not answer shows the copy kept here, then is asked again.
        Stream.catch((error) =>
          answersFromCopy(error) && !relayed
            ? kept(input).pipe(Stream.concat(Stream.fail(error)))
            : Stream.fail(error),
        ),
      );
    }).pipe(Stream.withSpan("PeerThreadRelay.subscribe"));

  const fetchPage = (input: PeerLinkThreadHistoryInput) =>
    readJson(
      open(input, PEER_LINK_THREAD_HISTORY_ROUTE, { cursor: input.cursor }),
      decodeHistoryPage,
    );

  const fetchItem = (input: PeerLinkThreadItemInput) =>
    readJson(open(input, PEER_LINK_THREAD_ITEM_ROUTE, { item: input.itemId }), decodeItem);

  const keptItem = (input: PeerLinkThreadItemInput) =>
    sql<{ readonly item_json: string }>`
      SELECT item_json FROM peer_linked_thread_items
      WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        AND item_id = ${input.itemId}
    `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.succeedNone
          : decodeItemJson(rows[0].item_json).pipe(Effect.asSome),
      ),
      Effect.orElseSucceed(() => Option.none<OrchestrationV2GetTurnItemResult>()),
    );

  /** Keeps in full the rows a reader would fetch on demand, once each: a row ended stays as it is. */
  const captureItems = Effect.fn("PeerThreadRelay.captureItems")(function* (
    environmentId: PeerLinkThreadInput["environmentId"],
    rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ) {
    const wanted = rows.filter((row) => hasOmittedDetail(row.item));
    let fetched = 0;
    for (const row of wanted) {
      if (fetched >= MAX_CAPTURED_ITEMS) return;
      const target = { environmentId, threadId: row.sourceThreadId, itemId: row.sourceItemId };
      if (Option.isSome(yield* keptItem(target))) continue;
      fetched += 1;
      const json = yield* encodeItemJson(yield* fetchItem(target));
      yield* sql`
        INSERT OR REPLACE INTO peer_linked_thread_items
          (environment_id, thread_id, item_id, item_json)
        VALUES (${environmentId}, ${target.threadId}, ${target.itemId}, ${json})
      `;
    }
  });

  const capture: PeerThreadRelay["Service"]["capture"] = Effect.fn("PeerThreadRelay.capture")(
    function* (input) {
      const first = yield* relay(input).pipe(
        Stream.filter((item) => item.kind === "snapshot"),
        Stream.runHead,
        Effect.timeoutOption(CAPTURE_SNAPSHOT_TIMEOUT),
        Effect.map(Option.flatten),
      );
      if (Option.isNone(first) || first.value.kind !== "snapshot") return;
      const snapshot = first.value;
      const pages: Array<{ cursor: string; json: string }> = [];
      const rows = [...boundedSnapshotProjection(snapshot).visibleTurnItems];
      let cursor = snapshot.hasMoreHistory === true ? (snapshot.historyCursor ?? null) : null;
      while (cursor !== null && pages.length < MAX_CAPTURED_PAGES) {
        const page = yield* fetchPage({ ...input, cursor });
        pages.push({ cursor, json: yield* encodeHistoryPageJson(page) });
        rows.push(...page.items);
        cursor = page.hasMoreHistory && page.nextCursor !== cursor ? page.nextCursor : null;
      }
      yield* replaceCopy(
        input,
        { sequence: snapshot.snapshotSequence, json: yield* encodeStreamItem(snapshot) },
        pages,
      );
      // After the thread itself, so a row that fails to load leaves the transcript kept.
      yield* captureItems(input.environmentId, rows);
    },
    Effect.catchCause((cause) => Effect.logWarning("Could not copy a linked thread", cause)),
  );

  return PeerThreadRelay.of({
    subscribe,
    capture,
    historyPage: Effect.fn("PeerThreadRelay.historyPage")((input) =>
      fetchPage(input).pipe(
        // A machine that does not answer pages through the copy kept here.
        Effect.catchIf(answersFromCopy, (error) =>
          keptPage(input).pipe(
            Effect.flatMap(
              Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed }),
            ),
          ),
        ),
      ),
    ),
    item: Effect.fn("PeerThreadRelay.item")((input) =>
      fetchItem(input).pipe(
        Effect.catchIf(answersFromCopy, (error) =>
          keptItem(input).pipe(
            Effect.flatMap(
              Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed }),
            ),
          ),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(PeerThreadRelay, make);
