import {
  type A2uiActionPayload,
  type A2uiSubmission,
  type A2uiSubmitActionInput,
  A2uiSurfaceError,
  type A2uiSurfaceOrigin,
  CommandId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type A2uiSurfaceSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import {
  a2uiMessageSurfaceId,
  isA2uiRecord,
  type A2uiAgentMessage,
  type A2uiDataModel,
  type A2uiSurfaceState,
} from "@t3tools/shared/a2ui/protocol";
import {
  isMcpSurfaceKey,
  mcpSurfaceKey,
  type A2uiSurfaceReference,
} from "@t3tools/shared/a2ui/reference";
import { a2uiJsonBytes, applyA2uiMessages } from "@t3tools/shared/a2ui/surface";
import { checkA2uiSurfaceTree } from "@t3tools/shared/a2ui/tree";
import { validateA2uiMessages } from "@t3tools/shared/a2ui/validate";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as ServerSettings from "../serverSettings.ts";

// What an action may carry back: its resolved context plus the data model behind it.
const MAX_ACTION_BYTES = 64 * 1024;

export class A2uiRenderError extends Schema.TaggedError<A2uiRenderError>()("A2uiRenderError", {
  errors: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      surfaceId: Schema.optional(Schema.String),
      path: Schema.String,
      message: Schema.String,
    }),
  ),
}) {
  override get message(): string {
    return this.errors
      .map((error) => `${error.code} at ${error.path || "/"}: ${error.message}`)
      .join("\n");
  }
}

export class A2uiStoreError extends Schema.TaggedError<A2uiStoreError>()("A2uiStoreError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The A2UI surface store failed.";
  }
}

/** What the agent receives for a user's action. */
export interface A2uiDeliveredAction {
  readonly action: A2uiActionPayload;
  /** The spec's `a2uiRendererDataModel` metadata, sent only when the agent set `sendDataModel`. */
  readonly a2uiRendererDataModel?: {
    readonly version: "1.0";
    readonly surfaces: Readonly<Record<string, A2uiDataModel>>;
  };
  readonly origin: A2uiSurfaceOrigin;
}

export interface A2uiApplyInput {
  readonly threadId: ThreadId;
  readonly messages: unknown;
  readonly origin: A2uiSurfaceOrigin;
}

/** What a claim hands a waiting call: the action and exactly which submission it was. */
interface A2uiWaiterOutcome {
  readonly delivered: A2uiDeliveredAction;
  readonly surfaceKey: string;
  readonly revision: number;
}

/** A tool call blocked on the first action over the surfaces it left open, per generation. */
interface A2uiWaiter {
  readonly threadId: ThreadId;
  readonly generations: ReadonlyMap<string, number>;
  readonly deferred: Deferred.Deferred<A2uiWaiterOutcome>;
}

export type A2uiClaim =
  | { readonly outcome: "stale" | "already_submitted" }
  | { readonly outcome: "submitted"; readonly delivery: "tool_result" }
  | {
      readonly outcome: "submitted";
      readonly delivery: "message";
      readonly delivered: A2uiDeliveredAction;
      /** Stable per submission, so a retried send cannot queue the message twice. */
      readonly deliveryId: string;
      /** Marks the message sent; until then a restart reopens the surface. */
      readonly confirm: Effect.Effect<void>;
      /**
       * After a send failed: whether the orchestrator accepted the message anyway, as when only
       * reading back its result failed. Confirms it if so, opens the surface again if it did not,
       * and leaves it pending for the next start when the receipt cannot be read.
       */
      readonly settleFailedSend: Effect.Effect<boolean>;
    };

export class A2uiSurfaces extends Context.Service<
  A2uiSurfaces,
  {
    /**
     * Validates agent→renderer messages and applies them to the thread's surfaces as one unit.
     * Surfaces from another MCP server apply only while the lab is on.
     */
    readonly apply: (
      input: A2uiApplyInput,
    ) => Effect.Effect<
      { readonly references: ReadonlyArray<A2uiSurfaceReference> },
      A2uiRenderError | A2uiStoreError
    >;
    /**
     * `apply`, then the first action on the surfaces it left open, or none by the deadline. If the
     * call ends any other way after an action reached it, the surface opens again for the user.
     */
    readonly applyAndWait: (
      input: A2uiApplyInput & { readonly timeout: Duration.Input },
    ) => Effect.Effect<
      {
        readonly references: ReadonlyArray<A2uiSurfaceReference>;
        readonly delivered: Option.Option<A2uiDeliveredAction>;
      },
      A2uiRenderError | A2uiStoreError
    >;
    readonly get: (
      threadId: ThreadId,
      surfaceKey: string,
    ) => Effect.Effect<A2uiSurfaceSnapshot | null, A2uiStoreError>;
    readonly stream: (
      threadId: ThreadId,
      surfaceKey: string,
    ) => Stream.Stream<A2uiSurfaceSnapshot | null, A2uiStoreError>;
    /** Exactly one action per open surface wins; a waiting tool call takes it first. */
    readonly claim: (input: A2uiSubmitActionInput) => Effect.Effect<A2uiClaim, A2uiSurfaceError>;
  }
>()("t3/a2ui/A2uiSurfaces") {}

interface StoredSurface {
  readonly surfaceKey: string;
  readonly generation: number;
  readonly revision: number;
  readonly status: "open" | "submitted" | "deleted";
  readonly state: A2uiSurfaceState | null;
  readonly origin: A2uiSurfaceOrigin;
  readonly submission: A2uiSubmission | undefined;
  readonly updatedAt: string;
}

interface SurfaceRow {
  readonly surface_key: string;
  readonly generation: number;
  readonly revision: number;
  readonly status: string;
  readonly state_json: string;
  readonly submission_json: string | null;
  readonly updated_at: string;
}

const parseJson = (text: string | null): unknown => {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

function decodeRow(row: SurfaceRow): StoredSurface | undefined {
  const stored = parseJson(row.state_json);
  if (!isA2uiRecord(stored) || !isA2uiRecord(stored.origin)) return undefined;
  const status = row.status === "submitted" || row.status === "deleted" ? row.status : "open";
  const state = isA2uiRecord(stored.state) ? (stored.state as unknown as A2uiSurfaceState) : null;
  const submission = parseJson(row.submission_json);
  return {
    surfaceKey: row.surface_key,
    generation: row.generation,
    revision: row.revision,
    status,
    state: status === "deleted" ? null : state,
    origin: stored.origin as A2uiSurfaceOrigin,
    submission: isA2uiRecord(submission) ? (submission as unknown as A2uiSubmission) : undefined,
    updatedAt: row.updated_at,
  };
}

/** The command and message id of one submission's message; startup recovery builds it in SQL. */
const a2uiDeliveryId = (
  threadId: ThreadId,
  surfaceKey: string,
  generation: number,
  revision: number,
) => `a2ui-action:${threadId}:${surfaceKey}:${generation}:${revision}`;

export function a2uiDeliveredActionText(delivered: A2uiDeliveredAction): string {
  const { action } = delivered;
  // Another server wrote `userMessage`; it must not put words in the user's mouth.
  const heading =
    (delivered.origin.type === "t3" ? action.userMessage?.trim() : undefined) ||
    `Submitted "${action.name}"`;
  const source =
    delivered.origin.type === "mcp"
      ? `\nFrom a surface the ${delivered.origin.server} MCP server's ${delivered.origin.tool} tool sent.`
      : "";
  const message = {
    version: "1.0",
    action,
    ...(delivered.a2uiRendererDataModel === undefined
      ? {}
      : { metadata: { a2uiRendererDataModel: delivered.a2uiRendererDataModel } }),
  };
  return `${heading}${source}\n\n\`\`\`json\n${JSON.stringify(message, null, 2)}\n\`\`\``;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;
  const settings = yield* ServerSettings.ServerSettingsService;
  const lock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<{
    readonly threadId: ThreadId;
    readonly surfaceKey: string;
  }>();
  const waiters = new Map<string, A2uiWaiter>();
  const waiterKey = (threadId: ThreadId, surfaceKey: string) => `${threadId}\u0000${surfaceKey}`;
  const storeError = (cause: unknown) => new A2uiStoreError({ cause });

  const load = Effect.fn("A2uiSurfaces.load")(function* (threadId: ThreadId, surfaceKey: string) {
    const rows = yield* sql<SurfaceRow>`
      SELECT surface_key, generation, revision, status, state_json, submission_json, updated_at
      FROM a2ui_surfaces
      WHERE thread_id = ${threadId} AND surface_key = ${surfaceKey}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(storeError));
    const row = rows[0];
    return row === undefined ? undefined : decodeRow(row);
  });

  const write = (threadId: ThreadId, surface: StoredSurface) => sql`
    INSERT INTO a2ui_surfaces (
      thread_id, surface_key, generation, revision, status, state_json, submission_json, updated_at
    )
    VALUES (
      ${threadId},
      ${surface.surfaceKey},
      ${surface.generation},
      ${surface.revision},
      ${surface.status},
      ${JSON.stringify({ origin: surface.origin, state: surface.state })},
      ${surface.submission === undefined ? null : JSON.stringify(surface.submission)},
      ${surface.updatedAt}
    )
    ON CONFLICT(thread_id, surface_key) DO UPDATE SET
      generation = excluded.generation,
      revision = excluded.revision,
      status = excluded.status,
      state_json = excluded.state_json,
      submission_json = excluded.submission_json,
      updated_at = excluded.updated_at
  `;

  const snapshot = (threadId: ThreadId, surface: StoredSurface): A2uiSurfaceSnapshot | null =>
    surface.state === null
      ? null
      : {
          threadId,
          surfaceKey: surface.surfaceKey,
          surfaceId: surface.state.surfaceId,
          generation: surface.generation,
          revision: surface.revision,
          catalogId: surface.state.catalogId,
          sendDataModel: surface.state.sendDataModel,
          components: Object.values(surface.state.components),
          dataModel: surface.state.dataModel,
          status: surface.status === "submitted" ? "submitted" : "open",
          waiting: waiters.has(waiterKey(threadId, surface.surfaceKey)),
          ...(surface.submission === undefined ? {} : { submission: surface.submission }),
          origin: surface.origin,
          updatedAt: surface.updatedAt,
        };

  const publish = (threadId: ThreadId, keys: Iterable<string>) =>
    Effect.forEach(keys, (surfaceKey) => PubSub.publish(changes, { threadId, surfaceKey }), {
      discard: true,
    });

  /** Removes only the entries this waiter still owns; call with the lock held. */
  const unregister = (waiter: A2uiWaiter) => {
    const released = [...waiter.generations.keys()].filter(
      (key) => waiters.get(waiterKey(waiter.threadId, key)) === waiter,
    );
    for (const key of released) waiters.delete(waiterKey(waiter.threadId, key));
    return released;
  };

  const releaseWaiter = (waiter: A2uiWaiter) =>
    lock.withPermits(1)(Effect.suspend(() => publish(waiter.threadId, unregister(waiter))));

  /** Clears `pending` once the answer reached the agent; a restart before that reopens it. */
  const confirm = (threadId: ThreadId, surfaceKey: string, revision: number) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* load(threadId, surfaceKey);
          if (
            current?.status !== "submitted" ||
            current.revision !== revision ||
            current.submission?.pending !== true
          ) {
            return;
          }
          const { pending: _pending, ...submission } = current.submission;
          yield* write(threadId, { ...current, submission });
        }),
      )
      .pipe(Effect.ignore);

  /** Opens a submission again, if it is still the one given. */
  const reopen = (threadId: ThreadId, surfaceKey: string, revision: number) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* load(threadId, surfaceKey);
          if (current?.status !== "submitted" || current.revision !== revision) return;
          // A new revision gives the next answer its own delivery id: a rejected one would replay.
          yield* write(threadId, {
            ...current,
            revision: current.revision + 1,
            status: "open",
            submission: undefined,
          });
          yield* publish(threadId, [surfaceKey]);
        }),
      )
      .pipe(Effect.ignore);

  /** Whether the orchestrator accepted a submission's message; `undefined` when unknowable. */
  const messageAccepted = (deliveryId: string) =>
    receipts.getByCommandId({ commandId: CommandId.make(deliveryId) }).pipe(
      Effect.map((receipt) => Option.isSome(receipt) && receipt.value.status === "accepted"),
      Effect.orElseSucceed(() => undefined),
    );

  // A restart settles answers claimed before it: one whose message the orchestrator accepted was
  // delivered, and any other never reached the agent, so it opens again.
  yield* Effect.gen(function* () {
    const pending = yield* sql<{
      readonly thread_id: ThreadId;
      readonly surface_key: string;
      readonly generation: number;
      readonly revision: number;
      readonly delivery: string | null;
    }>`
      SELECT thread_id, surface_key, generation, revision,
        json_extract(submission_json, '$.delivery') AS delivery
      FROM a2ui_surfaces
      WHERE status = 'submitted' AND json_extract(submission_json, '$.pending') = 1
    `;
    for (const row of pending) {
      const delivered =
        row.delivery === "message"
          ? yield* messageAccepted(
              a2uiDeliveryId(row.thread_id, row.surface_key, row.generation, row.revision),
            )
          : false;
      // An unknown outcome stays pending for the next start; reopening could send it twice.
      if (delivered === undefined) continue;
      yield* delivered
        ? confirm(row.thread_id, row.surface_key, row.revision)
        : reopen(row.thread_id, row.surface_key, row.revision);
    }
  }).pipe(Effect.ignore);

  const applyLocked = Effect.fn("A2uiSurfaces.apply")(function* (
    input: A2uiApplyInput,
    wait: boolean,
  ) {
    if (input.origin.type === "mcp") {
      const enabled = yield* settings.getSettings.pipe(
        Effect.map((current) => current.a2uiSurfacesEnabled),
        Effect.orElseSucceed(() => false),
      );
      if (!enabled) return { references: [], waiter: undefined };
    }
    const validated = validateA2uiMessages(input.messages);
    if (!validated.ok) return yield* new A2uiRenderError({ errors: validated.errors });
    if (input.origin.type === "t3") {
      const reserved = validated.messages.findIndex((message) =>
        isMcpSurfaceKey(a2uiMessageSurfaceId(message)),
      );
      if (reserved !== -1) {
        return yield* new A2uiRenderError({
          errors: [
            {
              code: "VALIDATION_FAILED",
              path: `/${reserved}`,
              message: 'Surface ids starting with "mcp:" are reserved; choose another surfaceId.',
            },
          ],
        });
      }
    }
    const keyFor = (surfaceId: string) =>
      input.origin.type === "mcp" ? mcpSurfaceKey(input.origin.server, surfaceId) : surfaceId;

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const surfaceIds = [...new Set(validated.messages.map(a2uiMessageSurfaceId))];
        const previous = new Map<string, StoredSurface | undefined>();
        for (const surfaceId of surfaceIds)
          previous.set(surfaceId, yield* load(input.threadId, keyFor(surfaceId)));
        // Another server's tool sends its whole surface on every call, so a repeat replaces it.
        const replaces = (message: A2uiAgentMessage) =>
          input.origin.type === "mcp" && "createSurface" in message;
        // Only a create that opens the call's messages for a surface replaces it; a later one
        // follows that call's own deleteSurface.
        const replacedIds = new Set(
          validated.messages.flatMap((message, index) =>
            replaces(message) &&
            !validated.messages
              .slice(0, index)
              .some((earlier) => a2uiMessageSurfaceId(earlier) === a2uiMessageSurfaceId(message))
              ? [a2uiMessageSurfaceId(message)]
              : [],
          ),
        );
        const result = applyA2uiMessages(
          (surfaceId) =>
            replacedIds.has(surfaceId) ? null : (previous.get(surfaceId)?.state ?? null),
          validated.messages,
        );
        if (result.errors.length > 0) return yield* new A2uiRenderError({ errors: result.errors });
        const treeErrors = [...result.surfaces.values()].flatMap((state) => {
          const error = state === null ? undefined : checkA2uiSurfaceTree(state);
          return error === undefined ? [] : [error];
        });
        if (treeErrors.length > 0) return yield* new A2uiRenderError({ errors: treeErrors });

        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        const entries: Array<{ readonly surfaceId: string; readonly surface: StoredSurface }> = [];
        const unchanged = new Set<string>();
        for (const [surfaceId, state] of result.surfaces) {
          const before = previous.get(surfaceId);
          const created = result.created.includes(surfaceId);
          // A call emitted again resends the same surface; keep it, and any answer, as it was.
          if (
            replacedIds.has(surfaceId) &&
            before?.state != null &&
            input.origin.type === "mcp" &&
            input.origin.callId !== undefined &&
            before.origin.type === "mcp" &&
            before.origin.callId === input.origin.callId
          ) {
            unchanged.add(surfaceId);
            entries.push({ surfaceId, surface: before });
            continue;
          }
          entries.push({
            surfaceId,
            surface: {
              surfaceKey: keyFor(surfaceId),
              generation:
                before === undefined ? 0 : created ? before.generation + 1 : before.generation,
              revision: before === undefined ? 0 : before.revision + 1,
              // Any agent change opens a submitted surface again for the next step.
              status: state === null ? "deleted" : "open",
              state,
              origin: input.origin,
              submission: undefined,
              updatedAt,
            },
          });
        }
        const written = entries
          .filter((entry) => !unchanged.has(entry.surfaceId))
          .map((entry) => entry.surface);
        yield* sql
          .withTransaction(
            Effect.forEach(written, (surface) => write(input.threadId, surface), {
              discard: true,
            }),
          )
          .pipe(Effect.mapError(storeError));

        // A waiter belongs to the generation it waited on; a delete or a recreate ends it there.
        for (const surface of written) {
          const entry = waiters.get(waiterKey(input.threadId, surface.surfaceKey));
          if (
            entry !== undefined &&
            (surface.status === "deleted" ||
              entry.generations.get(surface.surfaceKey) !== surface.generation)
          ) {
            waiters.delete(waiterKey(input.threadId, surface.surfaceKey));
          }
        }
        const open = written.filter((surface) => surface.status === "open");
        let waiter: A2uiWaiter | undefined;
        if (wait && open.length > 0) {
          waiter = {
            threadId: input.threadId,
            generations: new Map(open.map((surface) => [surface.surfaceKey, surface.generation])),
            deferred: yield* Deferred.make<A2uiWaiterOutcome>(),
          };
          for (const key of waiter.generations.keys()) {
            waiters.set(waiterKey(input.threadId, key), waiter);
          }
        }
        yield* publish(
          input.threadId,
          written.map((surface) => surface.surfaceKey),
        );
        const references = entries.map(({ surfaceId, surface }) => ({
          surfaceKey: surface.surfaceKey,
          surfaceId,
          generation: surface.generation,
          created: result.created.includes(surfaceId),
          ...(input.origin.type === "mcp"
            ? { mcp: { server: input.origin.server, tool: input.origin.tool } }
            : {}),
        }));
        return { references, waiter };
      }),
    );
  });

  const apply: A2uiSurfaces["Service"]["apply"] = (input) =>
    applyLocked(input, false).pipe(Effect.map(({ references }) => ({ references })));

  const applyAndWait: A2uiSurfaces["Service"]["applyAndWait"] = Effect.fn(
    "A2uiSurfaces.applyAndWait",
  )(function* (input) {
    return yield* Effect.acquireUseRelease(
      applyLocked(input, true),
      ({ references, waiter }) =>
        waiter === undefined
          ? Effect.succeed({ references, delivered: Option.none<A2uiDeliveredAction>() })
          : Effect.gen(function* () {
              let outcome = yield* Deferred.await(waiter.deferred).pipe(
                Effect.timeoutOption(input.timeout),
              );
              if (Option.isNone(outcome)) {
                // Claims complete the deferred under the lock while the waiter is registered, so
                // once it is released under the lock, this poll is the final answer.
                yield* releaseWaiter(waiter);
                const polled = yield* Deferred.poll(waiter.deferred);
                outcome = Option.isSome(polled) ? Option.some(yield* polled.value) : Option.none();
              }
              if (Option.isNone(outcome)) {
                return { references, delivered: Option.none<A2uiDeliveredAction>() };
              }
              yield* confirm(waiter.threadId, outcome.value.surfaceKey, outcome.value.revision);
              return { references, delivered: Option.some(outcome.value.delivered) };
            }),
      ({ waiter }, exit) =>
        waiter === undefined
          ? Effect.void
          : Effect.gen(function* () {
              yield* releaseWaiter(waiter);
              if (exit._tag !== "Failure") return;
              // The call ended without returning the answer it took: open that one submission again.
              const polled = yield* Deferred.poll(waiter.deferred);
              if (Option.isSome(polled)) {
                const { surfaceKey, revision } = yield* polled.value;
                yield* reopen(waiter.threadId, surfaceKey, revision);
              }
            }),
    );
  });

  const get: A2uiSurfaces["Service"]["get"] = (threadId, surfaceKey) =>
    load(threadId, surfaceKey).pipe(
      Effect.map((surface) => (surface === undefined ? null : snapshot(threadId, surface))),
    );

  const stream: A2uiSurfaces["Service"]["stream"] = (threadId, surfaceKey) =>
    Stream.callback<A2uiSurfaceSnapshot | null, A2uiStoreError>((mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, yield* get(threadId, surfaceKey));
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.filter(
            (change) => change.threadId === threadId && change.surfaceKey === surfaceKey,
          ),
          Stream.runForEach(() =>
            get(threadId, surfaceKey).pipe(Effect.map((next) => Queue.offerUnsafe(mailbox, next))),
          ),
        );
      }),
    );

  const claim: A2uiSurfaces["Service"]["claim"] = Effect.fn("A2uiSurfaces.claim")(
    function* (input) {
      const fail = (reason: A2uiSurfaceError["reason"], cause?: unknown) =>
        new A2uiSurfaceError({
          threadId: input.threadId,
          reason,
          ...(cause === undefined ? {} : { cause }),
        });
      if (
        a2uiJsonBytes({ context: input.action.context, dataModel: input.dataModel }) >
        MAX_ACTION_BYTES
      ) {
        return yield* fail("too-large");
      }
      // A claim that stops after writing must still hand the answer on, so the section runs whole.
      return yield* lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const surface = yield* load(input.threadId, input.surfaceKey).pipe(
              Effect.mapError((error) => fail("request-failed", error)),
            );
            if (surface?.state == null || surface.generation !== input.generation) {
              return yield* fail("not-found");
            }
            if (surface.status === "submitted") return { outcome: "already_submitted" } as const;
            if (surface.revision !== input.revision) return { outcome: "stale" } as const;
            const state = surface.state;
            if (!Object.hasOwn(state.components, input.action.sourceComponentId)) {
              return yield* fail("not-found");
            }
            const action: A2uiActionPayload = {
              name: input.action.name,
              surfaceId: state.surfaceId,
              sourceComponentId: input.action.sourceComponentId,
              timestamp: input.action.timestamp,
              ...(input.action.userMessage === undefined
                ? {}
                : { userMessage: input.action.userMessage }),
              context: input.action.context,
            };
            const dataModel = (input.dataModel ?? state.dataModel) as A2uiDataModel;
            const delivered: A2uiDeliveredAction = {
              action,
              origin: surface.origin,
              ...(state.sendDataModel
                ? {
                    a2uiRendererDataModel: {
                      version: "1.0" as const,
                      surfaces: { [state.surfaceId]: dataModel },
                    },
                  }
                : {}),
            };
            // The answer goes out as this text (or its JSON), which must fit one turn's input.
            if (a2uiDeliveredActionText(delivered).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
              return yield* fail("too-large");
            }
            const registered = waiters.get(waiterKey(input.threadId, input.surfaceKey));
            const waiter =
              registered?.generations.get(input.surfaceKey) === surface.generation
                ? registered
                : undefined;
            const delivery = waiter === undefined ? ("message" as const) : ("tool_result" as const);
            const submitted: StoredSurface = {
              ...surface,
              status: "submitted",
              submission: {
                action,
                // Every client shows these on the locked surface; the agent's own data stays as sent.
                dataModel,
                delivery,
                submittedAt: DateTime.formatIso(yield* DateTime.now),
                pending: true,
              },
            };
            yield* write(input.threadId, submitted).pipe(
              Effect.mapError((cause) => fail("request-failed", cause)),
            );
            if (waiter !== undefined) {
              const released = unregister(waiter);
              yield* Deferred.succeed(waiter.deferred, {
                delivered,
                surfaceKey: input.surfaceKey,
                revision: surface.revision,
              });
              yield* publish(input.threadId, [...new Set([...released, input.surfaceKey])]);
              return { outcome: "submitted", delivery: "tool_result" } as const;
            }
            yield* publish(input.threadId, [input.surfaceKey]);
            const deliveryId = a2uiDeliveryId(
              input.threadId,
              input.surfaceKey,
              surface.generation,
              surface.revision,
            );
            const confirmed = confirm(input.threadId, input.surfaceKey, surface.revision);
            return {
              outcome: "submitted",
              delivery: "message",
              delivered,
              deliveryId,
              confirm: confirmed,
              settleFailedSend: messageAccepted(deliveryId).pipe(
                Effect.tap((accepted) =>
                  accepted === undefined
                    ? Effect.void
                    : accepted
                      ? confirmed
                      : reopen(input.threadId, input.surfaceKey, surface.revision),
                ),
                Effect.map((accepted) => accepted === true),
              ),
            } as const;
          }),
        ),
      );
    },
  );

  return A2uiSurfaces.of({ apply, applyAndWait, get, stream, claim });
});

export const layer = Layer.effect(A2uiSurfaces, make).pipe(
  Layer.provide(OrchestrationCommandReceipts.layer),
);
