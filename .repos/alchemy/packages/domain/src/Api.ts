import type { HttpEffect } from "alchemy/Http";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Exit from "effect/Exit";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import type * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type * as Aggregate from "./Aggregate.ts";
import type { Annotations } from "./Annotations.ts";
import * as Command from "./Command.ts";
import { DefinitionError, NotInModel, UnroutedCommand } from "./DefinitionError.ts";
import { type Filter, matches } from "./Filter.ts";
import { internalError, redactCause } from "./internal.ts";
import * as Key from "./Key.ts";
import * as Middleware from "./Middleware.ts";
import * as Model from "./Model.ts";
import {
  captureContext,
  REAUTHORIZE_CLOSE_CODE,
  type StreamStore,
  type Subscription,
  type ViewStore,
} from "./Platform.ts";
import * as Query from "./Query.ts";
import type * as Read from "./Read.ts";
import { nameOf, readRpcs } from "./ReadRpcs.ts";
import { ReceiptKey } from "./ReceiptKey.ts";
import * as RequestContext from "./RequestContext.ts";
import type * as DomainStream from "./Stream.ts";
import { isThunk, memo, type Thunk, withLateClass } from "./Thunk.ts";
import type * as View from "./View.ts";
import * as Watch from "./Watch.ts";

/**
 * What an Api exposes: commands (writes); views and streams (reads of one
 * key); queries (reads across keys). An aggregate is never read directly: a
 * view projects what clients may see of it.
 */
export type Servable = Command.Any | View.Any | DomainStream.Any | Query.Any;

/** The names of the commands a model holds: their tags. */
export type CommandName<M extends Model.Any> = M["commands"][number]["tag"];
/** The names of the views a model holds. */
export type ViewName<M extends Model.Any> = M["views"][number]["viewName"];
/** The names of the streams a model holds. */
export type StreamName<M extends Model.Any> = M["streams"][number]["streamName"];
/** The names of the queries a model holds. */
export type QueryName<M extends Model.Any> = M["queries"][number]["queryName"];

/**
 * What {@link make} takes: the model, and the names of what of it the Api
 * serves. A kind it does not list is served whole: every command, view,
 * stream and query of the model. `[]` serves none of a kind.
 */
export interface Options<
  M extends Model.Any,
  C extends ReadonlyArray<CommandName<M>>,
  V extends ReadonlyArray<ViewName<M>>,
  S extends ReadonlyArray<StreamName<M>>,
  Q extends ReadonlyArray<QueryName<M>> = ReadonlyArray<QueryName<M>>,
> {
  /** The model the Api is over. */
  readonly model: M;
  /** The commands a client may send. Every command of the model by default. */
  readonly commands?: C;
  /** The views a client may read. Every view of the model by default. */
  readonly views?: V;
  /** The streams a client may read. Every stream of the model by default. */
  readonly streams?: S;
  /** The queries a client may ask. Every query of the model by default. */
  readonly queries?: Q;
}

/** What an Api over `M` serves, from the names it lists. */
export type ServedBy<
  M extends Model.Any,
  C extends ReadonlyArray<string>,
  V extends ReadonlyArray<string>,
  S extends ReadonlyArray<string>,
  Q extends ReadonlyArray<string> = ReadonlyArray<string>,
> =
  | Extract<M["commands"][number], { readonly tag: C[number] }>
  | Extract<M["views"][number], { readonly viewName: V[number] }>
  | Extract<M["streams"][number], { readonly streamName: S[number] }>
  | Extract<M["queries"][number], { readonly queryName: Q[number] }>;

type Commands<E extends Servable> = Extract<E, Command.Any>;
type Views<E extends Servable> = Extract<E, View.Any>;
type Streams<E extends Servable> = Extract<E, DomainStream.Any>;
type Queries<E extends Servable> = Extract<E, Query.Any>;

// ---------------------------------------------------------------- client types

type ContractOf<D> = D extends Read.AnyContract ? D : never;
type RejectionOf<D> = Aggregate.InstanceOf<NonNullable<ContractOf<D>["rejects"]>[number]>;
type MiddlewareOf<D> = NonNullable<ContractOf<D>["middleware"]>;

/** Everything a read can fail with: the declared rejections, the middleware's errors, transport. */
export type ReadError<D> =
  | RejectionOf<D>
  | Middleware.Errors<MiddlewareOf<D>>
  | RpcClientError.RpcClientError;

interface CallOptions {
  readonly headers?: Headers.Input;
}

/** The typed client of a view exposed in an Api. */
export interface ViewClient<V extends View.Any> {
  /** The key's current state (`null` if it does not exist or the filter excludes it). */
  readonly get: (
    key: Key.IdOf<View.KeyOf<V>>,
    options?: CallOptions & {
      /**
       * Wait until the view has applied these writes (commands' receipts).
       * Left out, or `[]`, the read answers at once.
       * The read waits up to 10 seconds, then fails with
       * `ConsistencyTimeout`. A caller `validate` refuses waits only for
       * writes the Api signed (`Domain.ReceiptKey`), which it made, and is
       * refused at once without one. Bound it with `Effect.timeout`:
       * interrupting the read also stops the server's wait.
       */
      readonly atLeast?: Query.AtLeastInput;
      readonly where?: Filter<View.StateOf<V>>;
    },
  ) => Effect.Effect<View.StateOf<V> | null, ReadError<V["definition"]> | View.ConsistencyTimeout>;
  /**
   * The key's state with its cursor and `position`, then every change, each
   * frame read from one stored snapshot like {@link ViewClient.snapshot}'s.
   * Ends with a rejection when `validate` stops allowing it.
   */
  readonly watch: (
    key: Key.IdOf<View.KeyOf<V>>,
    options?: CallOptions & { readonly where?: Filter<View.StateOf<V>> },
  ) => Stream.Stream<Read.ViewSnapshot<View.StateOf<V> | null>, ReadError<V["definition"]>>;
  /**
   * The events the key emitted, each with the state after it: history from
   * `after` (a cursor), a {@link Read.CaughtUp} frame, then live events.
   */
  readonly events: (
    key: Key.IdOf<View.KeyOf<V>>,
    options?: CallOptions & {
      readonly after?: number;
      readonly where?: Filter<View.EventOf<V>>;
    },
  ) => Stream.Stream<
    View.Entry<View.StateOf<V>, View.EventOf<V>, Key.IdOf<View.KeyOf<V>>> | Read.CaughtUp,
    ReadError<V["definition"]>
  >;
  /** A page of the key's emitted events. */
  readonly list: (
    key: Key.IdOf<View.KeyOf<V>>,
    options?: CallOptions & {
      /**
       * Wait until the view has applied these writes (commands' receipts).
       * Left out, or `[]`, the read answers at once.
       * The read waits up to 10 seconds, then fails with
       * `ConsistencyTimeout`. A caller `validate` refuses waits only for
       * writes the Api signed (`Domain.ReceiptKey`), which it made, and is
       * refused at once without one. Bound it with `Effect.timeout`:
       * interrupting the read also stops the server's wait.
       */
      readonly atLeast?: Query.AtLeastInput;
      readonly where?: Filter<View.EventOf<V>>;
      readonly order?: "asc" | "desc";
      readonly take?: number;
      readonly after?: number;
    },
  ) => Effect.Effect<
    View.Page<View.Entry<View.StateOf<V>, View.EventOf<V>, Key.IdOf<View.KeyOf<V>>>>,
    ReadError<V["definition"]> | View.ConsistencyTimeout
  >;
  /**
   * The key's state and the cursor it is valid at, read together. Render the
   * state, then follow `events(key, { after: cursor })`: every later change
   * arrives once, and none is missed. `position` is the address of the last
   * fact the key applied, read with the state (`null` before it applied one);
   * each `watch` frame carries it too.
   *
   * **Example:** Say which fact a balance reflects
   * ```typescript
   * const { state, position } = yield* bank.AccountSummary.snapshot(accountId);
   * return { accountId, balance: state?.balance ?? 0, asOf: position };
   * ```
   */
  readonly snapshot: (
    key: Key.IdOf<View.KeyOf<V>>,
    options?: CallOptions & {
      /**
       * Wait until the view has applied these writes (commands' receipts).
       * Left out, or `[]`, the read answers at once.
       * The read waits up to 10 seconds, then fails with
       * `ConsistencyTimeout`. A caller `validate` refuses waits only for
       * writes the Api signed (`Domain.ReceiptKey`), which it made, and is
       * refused at once without one. Bound it with `Effect.timeout`:
       * interrupting the read also stops the server's wait.
       */
      readonly atLeast?: Query.AtLeastInput;
      readonly where?: Filter<View.StateOf<V>>;
    },
  ) => Effect.Effect<
    Read.ViewSnapshot<View.StateOf<V> | null>,
    ReadError<V["definition"]> | View.ConsistencyTimeout
  >;
}

/** The typed client of a stream exposed in an Api. */
export interface StreamClient<S extends DomainStream.Any> {
  /** The key's latest entry, or `null` if nothing was appended. */
  readonly peek: (
    key: Key.IdOf<DomainStream.KeyOf<S>>,
    options?: CallOptions & {
      /**
       * Wait until the stream's writers have handled these writes (commands'
       * receipts). Left out, or `[]`, the read answers at once.
       * The read waits up to 10 seconds, then fails with
       * `ConsistencyTimeout`. A caller `validate` refuses waits only for
       * writes the Api signed (`Domain.ReceiptKey`), which it made, and is
       * refused at once without one. Bound it with `Effect.timeout`:
       * interrupting the read also stops the server's wait.
       */
      readonly atLeast?: Query.AtLeastInput;
    },
  ) => Effect.Effect<
    DomainStream.Entry<DomainStream.EventOf<S>, Key.IdOf<DomainStream.KeyOf<S>>> | null,
    ReadError<S["definition"]> | View.ConsistencyTimeout
  >;
  /**
   * The key's latest entry (`null` before any) with its cursor, then each new
   * one. Ends with a rejection when `validate` stops allowing it.
   */
  readonly watch: (
    key: Key.IdOf<DomainStream.KeyOf<S>>,
    options?: CallOptions,
  ) => Stream.Stream<
    Read.Snapshot<DomainStream.Entry<
      DomainStream.EventOf<S>,
      Key.IdOf<DomainStream.KeyOf<S>>
    > | null>,
    ReadError<S["definition"]>
  >;
  /** The key's entries from `after` (a cursor), a {@link Read.CaughtUp} frame, then live ones. */
  readonly events: (
    key: Key.IdOf<DomainStream.KeyOf<S>>,
    options?: CallOptions & {
      readonly after?: number;
      readonly where?: Filter<DomainStream.EventOf<S>>;
    },
  ) => Stream.Stream<
    DomainStream.Entry<DomainStream.EventOf<S>, Key.IdOf<DomainStream.KeyOf<S>>> | Read.CaughtUp,
    ReadError<S["definition"]>
  >;
  /** A page of the key's entries. */
  readonly list: (
    key: Key.IdOf<DomainStream.KeyOf<S>>,
    options?: CallOptions & {
      /**
       * Wait until the stream's writers have handled these writes (commands'
       * receipts). Left out, or `[]`, the read answers at once.
       * The read waits up to 10 seconds, then fails with
       * `ConsistencyTimeout`. A caller `validate` refuses waits only for
       * writes the Api signed (`Domain.ReceiptKey`), which it made, and is
       * refused at once without one. Bound it with `Effect.timeout`:
       * interrupting the read also stops the server's wait.
       */
      readonly atLeast?: Query.AtLeastInput;
      readonly where?: Filter<DomainStream.EventOf<S>>;
      readonly order?: "asc" | "desc";
      readonly take?: number;
      readonly after?: number;
    },
  ) => Effect.Effect<
    View.Page<DomainStream.Entry<DomainStream.EventOf<S>, Key.IdOf<DomainStream.KeyOf<S>>>>,
    ReadError<S["definition"]> | View.ConsistencyTimeout
  >;
}

/** A committed event of an aggregate, as a client receives it. */
export interface Recorded<E, Id> {
  readonly event: E;
  readonly envelope: Aggregate.Envelope<Id>;
}

/** How a command is sent: its idempotency key and the call's headers. */
export interface CommandOptions extends CallOptions {
  /**
   * A resend with the same id returns the first receipt instead of deciding
   * again. A resend with the same id and another input fails with
   * `CommandIdReused`.
   */
  readonly commandId?: string;
  /**
   * When the command answers. `"eventual"` answers as soon as the events are
   * committed. `"strong"` answers once every view its events reach has
   * applied them: any read of a view after the answer includes the command.
   * If a view takes longer than 10 seconds the call fails with
   * `ConsistencyTimeout`, though the command is committed.
   * @default the client's `Domain.DefaultConsistency`, which is `"eventual"`
   */
  readonly consistency?: Command.Consistency;
}

/** A command's input and options. The input may be left out when it has no required field. */
type CommandArgs<Input> = {} extends Input
  ? [input?: Input, options?: CommandOptions]
  : [input: Input, options?: CommandOptions];

/** The typed client of a command exposed in an Api: `bank.WithdrawMoney(input, options)`. */
export type CommandClient<C extends Command.Any> =
  C["rpc"] extends Rpc.Rpc<
    infer _Tag,
    infer Payload,
    infer Success,
    infer Error,
    infer Middleware,
    infer _Requires
  >
    ? Payload["Type"] extends { readonly input: infer Input }
      ? (
          ...args: CommandArgs<Input>
        ) => Effect.Effect<
          Success["Type"],
          | Error["Type"]
          | Middleware["error"]["Type"]
          | Middleware["~ClientError"]
          | RpcClientError.RpcClientError,
          | Payload["EncodingServices"]
          | Success["DecodingServices"]
          | Error["DecodingServices"]
          | Middleware["error"]["DecodingServices"]
        >
      : never
    : never;

/**
 * Everything a query can fail with: its rejections, `ConsistencyTimeout` when
 * it has `waitsFor`, its middleware's errors, transport.
 */
export type QueryError<Q extends Query.Any> =
  | Query.FailureOf<Q>
  | Middleware.Errors<Q["middleware"]>
  | RpcClientError.RpcClientError;

/** How a client asks a query. */
export interface QueryOptions extends CallOptions {
  /**
   * Wait until the query's projections have handled this write (a
   * command's receipt), or each of these writes, one receipt per command.
   * Left out, or `[]`, the query answers at once.
   */
  readonly atLeast?: Query.AtLeastInput;
  /** The cursor of the previous page, for a paged query. */
  readonly after?: string;
  /** Rows per page, for a paged query; capped by the query Layer's `take.max`. */
  readonly take?: number;
}

/** One entry of a paged query's pages. */
export type EntryOf<Q extends Query.Any> =
  Query.ResultOf<Q> extends Query.Page<infer Row> ? Row : never;

/**
 * The typed client of a query exposed in an Api: one method. A paged query's
 * method also streams its pages (`pages`) or its entries (`entries`), following
 * each cursor until the last page.
 */
export type QueryClient<Q extends Query.Any> = ((
  input: Query.InputOf<Q>,
  options?: QueryOptions,
) => Effect.Effect<Query.ResultOf<Q>, QueryError<Q>>) &
  (NonNullable<Q["definition"]["paged"]> extends true ? PagedQueryClient<Q> : {});

/** A paged query's Streams. `after` starts mid-way; `atLeast` waits before the first page. */
export interface PagedQueryClient<Q extends Query.Any> {
  /** Every page, from `after` (or the first) to the last. */
  readonly pages: (
    input: Query.InputOf<Q>,
    options?: QueryOptions,
  ) => Stream.Stream<Query.ResultOf<Q>, QueryError<Q>>;
  /** Every entry of every page, in order. */
  readonly entries: (
    input: Query.InputOf<Q>,
    options?: QueryOptions,
  ) => Stream.Stream<EntryOf<Q>, QueryError<Q>>;
}

/**
 * The typed client of an Api: commands and queries as methods
 * (`bank.WithdrawMoney(...)`, `bank.AccountLedger(...)`), views and
 * streams as namespaces (`bank.AccountSummary.watch(...)`).
 */
export type ApiClient<E extends Servable> = {
  readonly [C in Commands<E> as C["tag"]]: CommandClient<C>;
} & {
  readonly [Q in Queries<E> as Q["queryName"]]: QueryClient<Q>;
} & {
  readonly [V in Views<E> as V["viewName"]]: ViewClient<V>;
} & {
  readonly [S in Streams<E> as S["streamName"]]: StreamClient<S>;
};

/** Type-level identity of an Api's client service. */
export interface ClientKey<Name extends string> {
  readonly "~alchemy/Domain/Api/Client": Name;
}

/** What `yield* MyApi` gives a Worker: the Api served over HTTP. */
export interface ApiServer {
  /** Use as the Worker's `fetch`. Commands and reads over HTTP; live reads over WebSockets. */
  readonly fetch: HttpEffect;
}

/**
 * The class type returned by {@link make}. The class is itself an Effect:
 * `yield* MyApi` serves it, requiring the hosted Domain and the Layers of every
 * middleware what it serves declares.
 */
export interface ApiClass<
  Name extends string,
  Serves extends ReadonlyArray<Servable>,
> extends Effect.Effect<ApiServer, never, Model.Internals | MiddlewareServices<Serves>> {
  new (_: never): {};
  readonly kind: "Api";
  readonly annotations: Annotations;
  readonly apiName: Name;
  /** The model this Api is over. */
  readonly model: Model.Any;
  /** The commands, views, streams and queries this Api serves. */
  readonly serves: Serves;
  /** The command classes this Api exposes, in the order it lists them. */
  readonly commands: ReadonlyArray<Commands<Serves[number]>>;
  /**
   * One Schema for every rejection this Api's commands declare: a union of the
   * rejection classes, each once, decoding to class instances as the client
   * fails with them. `Schema.Never` when no command rejects.
   */
  readonly rejections: RejectionUnion<Commands<Serves[number]>["rejects"][number]>;
  /** The underlying Effect RPC group. */
  readonly group: RpcGroup.RpcGroup<Rpc.Any>;
  /**
   * A typed client. Provide a protocol: {@link protocolHttp},
   * {@link protocolWebSocket} or {@link protocolInProcess}.
   */
  readonly client: Effect.Effect<
    ApiClient<Serves[number]>,
    never,
    Scope.Scope | RpcClient.Protocol | MiddlewareClients<Serves>
  >;
  /** The client as a service, for code that uses it without owning the connection. */
  readonly Client: Context.Service<ClientKey<Name>, ApiClient<Serves[number]>>;
  /** Build {@link Client} for the life of the Layer, over the protocol provided to it. */
  readonly layerClient: Layer.Layer<
    ClientKey<Name>,
    never,
    RpcClient.Protocol | MiddlewareClients<Serves>
  >;
  /** {@link client} over {@link protocolHttp}. */
  readonly clientHttp: (
    url: string,
  ) => Effect.Effect<
    ApiClient<Serves[number]>,
    never,
    Scope.Scope | HttpClient.HttpClient | MiddlewareClients<Serves>
  >;
  /** {@link layerClient} over {@link protocolHttp}. */
  readonly layerClientHttp: (
    url: string,
  ) => Layer.Layer<ClientKey<Name>, never, HttpClient.HttpClient | MiddlewareClients<Serves>>;
  /** {@link client} over {@link protocolWebSocket}. */
  readonly clientWebSocket: (
    url: string,
  ) => Effect.Effect<
    ApiClient<Serves[number]>,
    never,
    Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor | MiddlewareClients<Serves>
  >;
  /** {@link layerClient} over {@link protocolWebSocket}. */
  readonly layerClientWebSocket: (
    url: string,
  ) => Layer.Layer<
    ClientKey<Name>,
    never,
    HttpClient.HttpClient | Socket.WebSocketConstructor | MiddlewareClients<Serves>
  >;
  /** {@link client} over {@link protocolInProcess}. In a Worker, build it per request. */
  readonly clientInProcess: Effect.Effect<
    ApiClient<Serves[number]>,
    never,
    Scope.Scope | Model.Internals | MiddlewareServices<Serves> | MiddlewareClients<Serves>
  >;
  /** {@link layerClient} over {@link protocolInProcess}. */
  readonly layerClientInProcess: Layer.Layer<
    ClientKey<Name>,
    never,
    Model.Internals | MiddlewareServices<Serves> | MiddlewareClients<Serves>
  >;
}

type EntryMiddleware<E> = E extends Command.Any | Query.Any
  ? E["middleware"][number]
  : E extends View.Any | DomainStream.Any
    ? NonNullable<E["definition"]["middleware"]>[number]
    : never;

/** The middleware services the server needs for every entry. */
type MiddlewareServices<Serves extends ReadonlyArray<Servable>> =
  EntryMiddleware<Serves[number]> extends infer M
    ? M extends RpcMiddleware.AnyService
      ? M["Identifier"]
      : never
    : never;

/** The client-side middleware every entry needs (e.g. attaching a session token). */
type MiddlewareClients<Serves extends ReadonlyArray<Servable>> =
  EntryMiddleware<Serves[number]> extends infer M
    ? M extends RpcMiddleware.AnyService
      ? M extends { readonly requiredForClient: true }
        ? RpcMiddleware.ForClient<M["Identifier"]>
        : never
      : never
    : never;

const rpcsOf = (entry: Servable): ReadonlyArray<Rpc.Any> =>
  entry.kind === "Command" || entry.kind === "Query" ? [entry.rpc] : Object.values(readRpcs(entry));

// ---------------------------------------------------------------- handlers

/**
 * Only an entry's declared errors are public. Anything else (a defect, an
 * infrastructure error, an undeclared rejection) is logged here, with its
 * full cause, and reaches the client as one generic defect.
 */
const declaredOnly = (rpc: Rpc.Any) => {
  const props = rpc as Rpc.AnyWithProps;
  const isDeclared = Schema.is(props.errorSchema);
  const success = props.successSchema as Schema.Top & { readonly error?: Schema.Top };
  const isDeclaredInStream = success.error ? Schema.is(success.error) : isDeclared;
  const redactEffect = redactCause(isDeclared, props._tag);
  const redactStream = redactCause(isDeclaredInStream, props._tag);
  return {
    effect: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.catchCause(effect, redactEffect),
    stream: <A, E, R>(stream: Stream.Stream<A, E, R>) =>
      Stream.catchCause(stream, (cause) => cause.pipe(redactStream, Stream.fromEffect)),
  };
};

/** Whether an error is one a call may fail with: its own, its stream's, or its middleware's. */
const declaredByCall = new WeakMap<Rpc.AnyWithProps, (error: unknown) => boolean>();
const declaredBy = (rpc: Rpc.AnyWithProps) => {
  const cached = declaredByCall.get(rpc);
  if (cached) return cached;
  const success = rpc.successSchema as Schema.Top & { readonly error?: Schema.Top };
  const errors = [
    rpc.errorSchema,
    ...(success.error ? [success.error] : []),
    ...[...rpc.middlewares].map((middleware) => middleware.error as Schema.Top),
  ];
  const declared = Schema.is(Schema.Union(errors));
  declaredByCall.set(rpc, declared);
  return declared;
};

type MiddlewareFn = (
  effect: Effect.Effect<unknown, unknown>,
  options: { readonly rpc: Rpc.AnyWithProps },
) => Effect.Effect<unknown, unknown>;

/**
 * The group's middleware services in `context`, each wrapped so that what it
 * fails or dies with reaches the client only as a declared error or one
 * generic defect: a middleware's defect (an auth adapter's) is logged, never
 * sent. Middleware runs outside each handler's own redaction.
 */
const redactMiddleware = (
  group: RpcGroup.RpcGroup<Rpc.Any>,
  context: Context.Context<never>,
): Context.Context<never> => {
  const services = new Set<Context.Key<any, any>>();
  for (const rpc of group.requests.values()) {
    for (const middleware of (rpc as Rpc.AnyWithProps).middlewares) services.add(middleware);
  }
  let redacted = Context.empty();
  for (const key of services) {
    const service = Context.getOption(context, key);
    if (Option.isNone(service)) continue;
    const run = service.value as MiddlewareFn;
    const wrapped: MiddlewareFn = (effect, options) =>
      Effect.catchCause(
        run(effect, options),
        redactCause(declaredBy(options.rpc), options.rpc._tag),
      );
    redacted = Context.add(redacted, key, wrapped);
  }
  return redacted;
};

/** The wire payload of a command: an optional command id, and its input. */
interface CommandPayload {
  readonly commandId?: string;
  readonly input: object;
  readonly consistency?: Command.Consistency;
}

/** The wire payload of a query: its input, and the page and write to read at least. */
interface QueryPayload extends Query.RunOptions {
  readonly input: unknown;
}

interface ReadPayload {
  readonly key: string;
  readonly where?: unknown;
  readonly atLeast?: Query.AtLeastInput;
  readonly after?: number;
  readonly order?: "asc" | "desc";
  readonly take?: number;
}

const caughtUpAt = (seq: number): Read.CaughtUp => ({ _tag: "CaughtUp", cursor: seq });

/** How a read judges a key's state, and what of an event it filters on. */
interface Judge<A> {
  /** `validate` on a state of the key. */
  readonly judge: (state: unknown) => Effect.Effect<void, unknown>;
  /** The key's state once `event` applied, as `validate` sees it. */
  readonly stateOf: (event: A) => unknown;
  /** Whether the read's `where` keeps `event`. */
  readonly keeps: (event: A) => boolean;
}

/**
 * A key's events from `start`, with a `CaughtUp` frame after its history: the
 * events up to `end`, the key's `seq` when the read began, whose state is
 * `endState`. Every event the filter keeps is judged before it is sent, and
 * the `CaughtUp` frame is judged like an event: against the state the
 * history ends at. So a caller `validate` refuses is refused the same way
 * whether the key has history or none (#3060).
 */
const withCaughtUp = <A>(
  start: number,
  end: number,
  endState: unknown,
  events: Stream.Stream<A, unknown>,
  seqOf: (event: A) => number,
  { judge, stateOf, keeps }: Judge<A>,
): Stream.Stream<unknown, unknown> => {
  let sent = start >= end;
  const rest = events.pipe(
    Stream.mapEffect(
      Effect.fn(function* (event: A) {
        const kept = keeps(event);
        const ends = !sent && seqOf(event) >= end;
        // A kept event is judged before it is sent; one that ends the history is judged for the marker.
        if (kept || ends) yield* judge(stateOf(event));
        const out: Array<unknown> = kept ? [event] : [];
        if (ends) {
          sent = true;
          out.push(caughtUpAt(seqOf(event)));
        }
        return out;
      }),
    ),
    Stream.flatMap((out) => Stream.fromIterable(out)),
  );
  return start >= end
    ? Stream.concat(Stream.fromEffect(Effect.as(judge(endState), caughtUpAt(start))), rest)
    : rest;
};

/** How long a read waits for its `atLeast`, as a command's own wait does. */
const WAIT_TIMEOUT = Duration.seconds(10);

/** A read's wait for some of its `atLeast`, failing with `ConsistencyTimeout` after `timeout`. */
type WaitFn = (timeout: Duration.Duration) => Effect.Effect<void, unknown>;

/** What a read's `atLeast` asks it to wait for. */
interface Wait {
  /** Every write it names. */
  readonly all: WaitFn;
  /** The writes it names whose receipts this Api signed, or `undefined` when there are none. */
  readonly signed: Effect.Effect<WaitFn | undefined>;
}

/**
 * Read a key for a caller, judged before anything the caller asked for
 * reaches it: `validate` judges the key's current state, then, if the read
 * waits for `atLeast`, the state after the wait (only if it moved).
 *
 * A caller `validate` refuses now may be let in by the write it waits for
 * (it just got access). It waits only for writes whose receipts this Api
 * signed, which it made, and is judged again on the state after them. With
 * no such write, it is refused at once. A receipt the Api can't vouch for
 * names a write anyone may have made, and how long its wait took would tell
 * the caller when that write reached a key it may not read (#2906).
 */
const judgedRead = Effect.fn(function* <A>(
  read: Effect.Effect<A, unknown>,
  judge: (value: A) => Effect.Effect<void, unknown>,
  versionOf: (value: A) => number,
  wait: Wait | undefined,
) {
  const current = yield* read;
  if (wait === undefined) {
    yield* judge(current);
    return current;
  }
  const verdict = yield* Effect.exit(judge(current));
  if (Exit.isSuccess(verdict)) {
    yield* wait.all(WAIT_TIMEOUT);
    const waited = yield* read;
    if (versionOf(waited) !== versionOf(current)) yield* judge(waited);
    return waited;
  }
  const signed = yield* wait.signed;
  if (signed === undefined) return yield* Effect.failCause(verdict.cause);
  yield* signed(WAIT_TIMEOUT);
  const waited = yield* read;
  yield* judge(waited);
  return waited;
});

/**
 * The wait a read's `atLeast` asks for: until the view has applied each of
 * those commands' events on `key`, or the stream's writers have handled
 * them. A command whose events never reach the key costs one read of its
 * events and no wait, so a client can send every receipt it holds with
 * every read.
 */
const waitFor = (
  caughtUp: Query.CaughtUp | undefined,
  atLeast: Query.AtLeastInput | undefined,
  receiptKey: ReceiptKey["Service"] | undefined,
  key?: string,
): Wait | undefined => {
  const receipts = Query.receiptsOf(atLeast);
  if (caughtUp === undefined || receipts.length === 0) return undefined;
  const on =
    (writes: ReadonlyArray<Query.AtLeast>): WaitFn =>
    (timeout) =>
      Effect.forEach(writes, (write) => caughtUp(write, { key, timeout }), {
        concurrency: "unbounded",
        discard: true,
      });
  return {
    all: on(receipts),
    signed: Effect.suspend(() => {
      if (receiptKey === undefined) return Effect.succeed(undefined);
      return Effect.filter(receipts, (receipt) =>
        receipt.sig === undefined
          ? Effect.succeed(false)
          : // A signature the key can't check is not one it made.
            receiptKey.verify(receipt, receipt.sig).pipe(Effect.orElseSucceed(() => false)),
      ).pipe(
        Effect.map((writes) => (writes.length === 0 ? undefined : on(writes))),
        // The Api runs inside its runtime, which provides RuntimeContext.
        (effect) => effect as unknown as Effect.Effect<WaitFn | undefined>,
      );
    }),
  };
};

/** Sign each commit of a command's receipt, or leave them unsigned without a key or when signing fails. */
const signCommits = (
  receiptKey: ReceiptKey["Service"] | undefined,
  commits: ReadonlyArray<Command.Commit>,
): Effect.Effect<ReadonlyArray<Command.Commit>> =>
  receiptKey === undefined
    ? Effect.succeed(commits)
    : // The Api runs inside its runtime, which provides RuntimeContext.
      (Effect.forEach(commits, (commit) =>
        receiptKey.sign(commit).pipe(
          Effect.map((sig): Command.Commit => ({
            stream: commit.stream,
            version: commit.version,
            sig,
          })),
          // An unsigned receipt still serves a caller that may read the key.
          Effect.orElseSucceed(() => commit),
        ),
      ) as unknown as Effect.Effect<ReadonlyArray<Command.Commit>>);

type Handler = (input: never) => unknown;

/**
 * Why an Api cannot serve something it lists: a name its model does not
 * hold. The type of the options rules it out; this catches a model typed as
 * `Model.Any`.
 */
type Unservable = NotInModel;

const notInModel = (
  _apiModel: Model.Any,
  unresolved: ReadonlyArray<Unservable>,
): DefinitionError | undefined =>
  unresolved.length === 0 ? undefined : new DefinitionError({ reason: unresolved[0]! });

const handlersOf = (
  apiModel: Model.Any,
  entries: ReadonlyArray<Servable>,
  unresolved: ReadonlyArray<Unservable>,
): Effect.Effect<Record<string, Handler>, never, Model.Internals> =>
  Effect.gen(function* () {
    const problem = notInModel(apiModel, unresolved);
    if (problem) return yield* Effect.die(problem);
    const internals = yield* Model.Internals;
    const receiptKey = Option.getOrUndefined(yield* Effect.serviceOption(ReceiptKey));
    const handlers: Record<string, Handler> = {};
    for (const entry of entries) {
      if (entry.kind === "Command") {
        const aggregate = internals.commands.get(entry.tag);
        if (!aggregate) {
          return yield* Effect.die(
            new DefinitionError({ reason: new UnroutedCommand({ command: entry.tag }) }),
          );
        }
        const declared = declaredOnly(entry.rpc);
        // Runs inside the command's middleware, so the context it provides
        // (the session's actor) travels with the command to its aggregate.
        handlers[entry.tag] = ({ commandId, input, consistency }: CommandPayload) =>
          declared.effect(
            // oxlint-disable-next-line effecttsgo/new-schema-class -- `make` on a generic command class loses its instance type
            aggregate.send(new entry(input), { commandId }).pipe(
              // The events are committed. When asked to, answer once the views
              // have them, so a read after the answer includes the command.
              Effect.tap((receipt) =>
                consistency === "strong" ? internals.applied(receipt) : Effect.void,
              ),
              Effect.flatMap((receipt) =>
                Effect.map(signCommits(receiptKey, receipt.commits), (commits) => ({
                  reply: receipt.reply,
                  stream: receipt.stream,
                  version: receipt.version,
                  // `stream` and `version` are the first commit's.
                  ...(commits[0]?.sig === undefined ? {} : { sig: commits[0].sig }),
                  commits,
                })),
              ),
            ),
          );
        continue;
      }
      if (entry.kind === "Query") {
        const query = internals.queries.get(entry.queryName);
        if (!query) {
          return yield* Effect.die(
            new DefinitionError({
              reason: new NotInModel({ entity: entry.queryName, model: apiModel.modelName }),
            }),
          );
        }
        const declared = declaredOnly(entry.rpc);
        // Runs inside the query's middleware, so the handler reads the context it provides.
        handlers[entry.queryName] = ({ input, after, take, atLeast }: QueryPayload) =>
          declared.effect(query.run(input, { after, take, atLeast }));
        continue;
      }
      const name = nameOf(entry);
      const rpcs = readRpcs(entry);
      const validate = internals.validators.get(name);
      const caughtUp = internals.caughtUp.get(name);
      const check = (mode: Read.Mode, key: unknown) => (state: unknown) =>
        validate ? validate({ mode, key }, state) : Effect.void;
      const effect =
        (rpc: Rpc.Any, handle: (payload: ReadPayload) => Effect.Effect<unknown, unknown>) =>
        (payload: ReadPayload) =>
          declaredOnly(rpc).effect(handle(payload));
      const stream =
        (rpc: Rpc.Any, handle: (payload: ReadPayload) => Stream.Stream<unknown, unknown>) =>
        (payload: ReadPayload) =>
          declaredOnly(rpc).stream(handle(payload));

      if (entry.kind === "Stream") {
        const host = internals.streamHosts.get(name)!;
        const key = entry.definition.key;
        const refOf = (id: string) => Key.refOf(key, id);
        const latest = (id: string) =>
          host.peek(refOf(id)).pipe(Effect.orDie, Effect.map(Option.getOrNull));
        handlers[`${name}.peek`] = effect(rpcs.get, ({ key: id, atLeast }) =>
          judgedRead(
            host.peek(refOf(id)).pipe(Effect.map(Option.getOrNull)),
            check("get", refOf(id)),
            (entry) => entry?.envelope.seq ?? 0,
            waitFor(caughtUp, atLeast, receiptKey),
          ),
        );
        handlers[`${name}.watch`] = stream(rpcs.watch, ({ key: id }) =>
          host.watch(refOf(id)).pipe(
            Stream.mapEffect((found) => {
              const entry = Option.getOrNull(found);
              return check(
                "watch",
                refOf(id),
              )(entry).pipe(Effect.as({ state: entry, cursor: entry?.envelope.seq ?? 0 }));
            }),
          ),
        );
        handlers[`${name}.events`] = stream(rpcs.events, ({ key: id, after, where }) => {
          const start = after ?? 0;
          return Stream.unwrap(
            latest(id).pipe(
              Effect.map((last) =>
                withCaughtUp(
                  start,
                  last?.envelope.seq ?? 0,
                  last,
                  host.events(refOf(id), { after: start }),
                  (entry) => entry.envelope.seq,
                  {
                    judge: check("events", refOf(id)),
                    // Each entry is judged as the key's latest entry at that point.
                    stateOf: (entry) => entry,
                    keeps: (entry) => matches(where as Filter<unknown> | undefined, entry.event),
                  },
                ),
              ),
            ),
          );
        });
        handlers[`${name}.list`] = effect(
          rpcs.list!,
          ({ key: id, atLeast, where, order, take, after }) =>
            judgedRead(
              latest(id),
              check("list", refOf(id)),
              (entry) => entry?.envelope.seq ?? 0,
              waitFor(caughtUp, atLeast, receiptKey),
            ).pipe(
              Effect.andThen(
                host.list(refOf(id), {
                  where: where as Filter<unknown> | undefined,
                  order,
                  take,
                  after,
                }),
              ),
            ),
        );
        continue;
      }

      if (entry.kind === "View") {
        const host = internals.viewHosts.get(name)!;
        const key = entry.definition.key;
        const refOf = (id: string) => Key.refOf(key, id);
        const visible = (state: unknown, where: unknown) =>
          state !== null && matches(where as Filter<unknown> | undefined, state) ? state : null;
        // The key's state with its cursor, judged before and after the read waits for `atLeast`.
        const judgedSnapshot = (
          id: string,
          mode: Read.Mode,
          atLeast: Query.AtLeastInput | undefined,
        ) =>
          judgedRead(
            host.snapshot(refOf(id)),
            (snapshot) => check(mode, refOf(id))(snapshot.state),
            (snapshot) => snapshot.cursor,
            waitFor(caughtUp, atLeast, receiptKey, id),
          );
        handlers[`${name}.get`] = effect(rpcs.get, ({ key: id, atLeast, where }) =>
          (Query.receiptsOf(atLeast).length === 0
            ? host.get(refOf(id)).pipe(
                Effect.map(Option.getOrNull),
                Effect.tap((state) => check("get", refOf(id))(state)),
              )
            : Effect.map(judgedSnapshot(id, "get", atLeast), (snapshot) => snapshot.state)
          ).pipe(Effect.map((state) => visible(state, where))),
        );
        const viewStore = internals.views.get(name)!;
        // From the stored snapshots, so each state comes with the seq it is valid at.
        handlers[`${name}.watch`] = stream(rpcs.watch, ({ key: id, where }) =>
          viewStore.changes(id).pipe(
            Stream.mapEffect((snapshot) => {
              const state =
                snapshot.state === null
                  ? null
                  : internals.kernel.decodeViewState(entry, snapshot.state);
              return check(
                "watch",
                refOf(id),
              )(state).pipe(
                Effect.map(() => ({
                  state: visible(state, where),
                  cursor: snapshot.seq,
                  position: snapshot.last ?? null,
                })),
              );
            }),
          ),
        );
        handlers[`${name}.events`] = stream(rpcs.events, ({ key: id, after, where }) => {
          const start = after ?? 0;
          return Stream.unwrap(
            viewStore.read(id).pipe(
              Effect.map((snapshot) =>
                withCaughtUp(
                  start,
                  snapshot.seq,
                  snapshot.state === null
                    ? null
                    : internals.kernel.decodeViewState(entry, snapshot.state),
                  host.events(refOf(id), { after: start }),
                  (event) => event.envelope.seq,
                  {
                    judge: check("events", refOf(id)),
                    stateOf: (event) => event.state,
                    keeps: (event) => matches(where as Filter<unknown> | undefined, event.event),
                  },
                ),
              ),
            ),
          );
        });
        handlers[`${name}.snapshot`] = effect(rpcs.snapshot!, ({ key: id, atLeast, where }) =>
          judgedSnapshot(id, "get", atLeast).pipe(
            Effect.map(({ state, cursor, position }) => ({
              state: visible(state, where),
              cursor,
              position,
            })),
          ),
        );
        handlers[`${name}.list`] = effect(
          rpcs.list!,
          ({ key: id, atLeast, where, order, take, after }) =>
            judgedSnapshot(id, "list", atLeast).pipe(
              Effect.andThen(
                host.list(refOf(id), {
                  where: where as Filter<unknown> | undefined,
                  order,
                  take,
                  after,
                }),
              ),
            ),
        );
      }
    }
    return handlers;
  });

// ---------------------------------------------------------------- live reads

/** The query parameter carrying a live read's request (a WebSocket upgrade cannot carry a body). */
const LIVE_PARAM = "read";

/**
 * A live read as the client sends it: the Effect RPC request's id, tag and
 * payload, plus the cursor to resume from after a reconnect. Never headers:
 * a URL ends up in logs, so a live read authenticates with what its upgrade
 * request carries (in a browser, its cookies).
 */
const LiveRequest = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  tag: Schema.String,
  payload: Schema.Unknown,
  cursor: Schema.optional(Schema.Number),
  /** The client's span, as the RPC protocol carries it, so the read joins the caller's trace. */
  traceId: Schema.optional(Schema.String),
  spanId: Schema.optional(Schema.String),
  sampled: Schema.optional(Schema.Boolean),
});
type LiveRequest = typeof LiveRequest.Type;

const decodeLiveRequest = Schema.decodeUnknownOption(Schema.fromJsonString(LiveRequest));

/** The live read the current request asks for, if its query parameter decodes. */
const liveRequestOf = (request: { readonly url: string }): LiveRequest | undefined => {
  const raw = new URL(request.url, "http://localhost").searchParams.get(LIVE_PARAM);
  return raw === null ? undefined : Option.getOrUndefined(decodeLiveRequest(raw));
};

/** The shortest a live read stays open on one verdict (see `Domain.setExpiry`). */
const MIN_VERDICT_MILLIS = 1_000;

/**
 * Serve live reads (`watch` and `events`) as WebSockets. The read's
 * middleware runs here, in the Worker, against the upgrade request's own
 * headers (cookies, in a browser); the context it provides travels with
 * the subscription to the object that owns the key, which pushes to the
 * socket on every commit. A refused read still connects, to deliver its
 * typed rejection. When the middleware says how long its verdict holds
 * (`Domain.setExpiry`), the subscription carries it, and the platform closes
 * the read then so the client reconnects through the middleware again.
 */
const liveReads = (
  entries: ReadonlyArray<Servable>,
  internals: Model.Internals["Service"],
  middleware: Context.Context<never>,
) => {
  const reads = new Map<
    string,
    {
      readonly rpc: Rpc.AnyWithProps;
      readonly mode: "watch" | "events";
      readonly store?: ViewStore | StreamStore;
    }
  >();
  for (const entry of entries) {
    if (entry.kind === "Command" || entry.kind === "Query") continue;
    const name = nameOf(entry);
    const store = entry.kind === "View" ? internals.views.get(name) : internals.streams.get(name);
    const rpcs = readRpcs(entry);
    reads.set(`${name}.watch`, { rpc: rpcs.watch as Rpc.AnyWithProps, mode: "watch", store });
    reads.set(`${name}.events`, { rpc: rpcs.events as Rpc.AnyWithProps, mode: "events", store });
  }
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const live = liveRequestOf(request);
    const read = live && reads.get(live.tag);
    if (!live || !read) return HttpServerResponse.text("Unknown live read", { status: 400 });
    if (!read.store?.connect) {
      return HttpServerResponse.text("This platform streams live reads as responses", {
        status: 501,
      });
    }
    const payload = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(read.rpc.payloadSchema))(
      live.payload,
    ).pipe(Effect.option);
    if (Option.isNone(payload))
      return HttpServerResponse.text("Invalid live read", { status: 400 });
    const { key, where, after } = payload.value as ReadPayload;
    yield* Effect.annotateCurrentSpan({ "domain.read": live.tag, "domain.key": String(key) });
    // Run the read's middleware, as the RPC server would, around capturing what it provides.
    let authorized: Effect.Effect<RequestContext.Json, unknown> = RequestContext.capture;
    for (const service of read.rpc.middlewares) {
      const run = Context.getUnsafe(middleware, service) as unknown as (
        effect: Effect.Effect<RequestContext.Json, unknown>,
        options: unknown,
      ) => Effect.Effect<RequestContext.Json, unknown>;
      authorized = run(authorized, {
        rpc: read.rpc,
        client: new Rpc.ServerClient(0),
        requestId: RpcMessage.RequestId(live.id),
        headers: request.headers,
        payload: payload.value,
      });
    }
    const connectedAt = yield* Clock.currentTimeMillis;
    const subscription: Subscription = {
      requestId: live.id,
      mode: read.mode,
      where: where as Subscription["where"],
      context: {},
      cursor: live.cursor ?? (read.mode === "watch" ? -1 : (after ?? 0)),
    };
    // Where the middleware set its verdict's expiry (`Domain.setExpiry`), read once they all ran.
    const expiry: RequestContext.Expiry = { at: undefined };
    const judged = yield* authorized.pipe(
      Effect.provideService(RequestContext.CurrentExpiry, expiry),
      Effect.map((context): Subscription => ({
        ...subscription,
        context,
        // At least a second: a verdict already out can't make a client reconnect in a loop.
        ...(expiry.at === undefined
          ? {}
          : { validUntil: Math.max(expiry.at, connectedAt + MIN_VERDICT_MILLIS) }),
      })),
      // A refusal, or a defect (already logged and redacted by the middleware), ends the read.
      Effect.catchCause((cause) =>
        Watch.refuse(
          read.rpc,
          Option.match(Cause.findErrorOption(cause), {
            onSome: (error) => Exit.fail(error),
            onNone: () => Exit.die(internalError()),
          }),
        ).pipe(
          Effect.orDie,
          Effect.map((refused): Subscription => ({ ...subscription, refused })),
        ),
      ),
    );
    return yield* read.store.connect(String(key), judged);
  }).pipe(
    // A live read continues the trace of the client that opened it, like an RPC call.
    (effect) =>
      Effect.flatMap(HttpServerRequest, (request) => {
        const live = liveRequestOf(request);
        return effect.pipe(
          Effect.withSpan(`Domain.read ${live?.tag ?? "unknown"}`, {
            kind: "server",
            ...(live?.traceId && live.spanId
              ? {
                  parent: Tracer.externalSpan({
                    traceId: live.traceId,
                    spanId: live.spanId,
                    sampled: live.sampled ?? true,
                  }),
                }
              : {}),
          }),
        );
      }),
  );
};

// ---------------------------------------------------------------- client

type Flat = Record<string, (payload: unknown, options?: CallOptions) => unknown>;

/** Shape the flat Effect RPC client into commands and queries, plus view and stream namespaces. */
const nest = (
  entries: ReadonlyArray<Servable>,
  flat: Flat,
  defaultConsistency: Command.Consistency,
): unknown => {
  const client: Record<string, unknown> = {};
  for (const entry of entries) {
    if (entry.kind === "Command") {
      const send = flat[entry.tag]!;
      client[entry.tag] = (
        input: object = {},
        { commandId, consistency = defaultConsistency, ...options }: CommandOptions = {},
      ) => send({ commandId, input, consistency }, options);
      continue;
    }
    if (entry.kind === "Query") {
      const name = entry.queryName;
      const ask = (input: unknown, options: QueryOptions = {}) => {
        const { headers, ...rest } = options;
        return flat[name]!({ input, ...rest }, { headers }) as Effect.Effect<unknown, unknown>;
      };
      if (!entry.definition.paged) {
        client[name] = ask;
        continue;
      }
      const pages = (input: unknown, { after, atLeast, ...options }: QueryOptions = {}) =>
        Stream.unfold({ after, atLeast, done: false }, (state) =>
          state.done
            ? Effect.succeed(undefined)
            : Effect.map(
                ask(input, { ...options, after: state.after, atLeast: state.atLeast }),
                (result) => {
                  const page = result as Query.Page<unknown>;
                  // The first page already waited for `atLeast`; later pages read the same store.
                  const next = {
                    after: page.cursor ?? undefined,
                    atLeast: undefined,
                    done: page.cursor === null,
                  };
                  return [page, next] as const;
                },
              ),
        );
      client[name] = Object.assign(ask, {
        pages,
        entries: (input: unknown, options?: QueryOptions) =>
          Stream.flatMap(pages(input, options), (page) => Stream.fromIterable(page.entries)),
      });
      continue;
    }
    const name = nameOf(entry);
    const call =
      (method: string) =>
      (key: unknown, options: CallOptions & Record<string, unknown> = {}) => {
        const { headers, ...rest } = options;
        return flat[`${name}.${method}`]!({ key, ...rest }, { headers });
      };
    client[name] =
      entry.kind === "View"
        ? {
            get: call("get"),
            watch: call("watch"),
            events: call("events"),
            list: call("list"),
            snapshot: call("snapshot"),
          }
        : { peek: call("peek"), watch: call("watch"), events: call("events"), list: call("list") };
  }
  return client;
};

/**
 * Serves an Api in the caller's process and connects a client to it. Messages
 * are encoded as on the wire but never leave memory.
 */
const makeProtocolInProcess = (
  model: Model.Any,
  entries: ReadonlyArray<Servable>,
  unresolved: ReadonlyArray<Unservable>,
  group: RpcGroup.RpcGroup<Rpc.Any>,
): Layer.Layer<RpcClient.Protocol, never, Model.Internals> =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.gen(function* () {
      const codecFor = Schema.toCodecJson as RpcSerialization.CodecFor;
      const disconnects = yield* Queue.unbounded<number>();
      const clientIds = new Set<number>();
      let toServer = (_: number, __: RpcMessage.FromClientEncoded): Effect.Effect<void> =>
        Effect.void;
      let toClient = (_: number, __: RpcMessage.FromServerEncoded): Effect.Effect<void> =>
        Effect.void;
      const server = yield* RpcServer.Protocol.make((write) => {
        toServer = write;
        return Effect.succeed({
          disconnects,
          send: (clientId: number, response: RpcMessage.FromServerEncoded) =>
            toClient(clientId, response),
          end: () => Effect.void,
          clientIds: Effect.sync(() => new Set(clientIds) as ReadonlySet<number>),
          initialMessage: Effect.succeedNone,
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: false,
          codecFor,
        });
      });
      const protocol = yield* RpcClient.Protocol.make((write) => {
        toClient = write;
        return Effect.succeed({
          send: (clientId: number, request: RpcMessage.FromClientEncoded) =>
            toServer(clientId, request),
          supportsAck: true,
          supportsTransferables: false,
          codecFor,
        });
      });
      const handlers = yield* handlersOf(model, entries, unresolved);
      // The middleware services in the caller's scope run for every request.
      const middleware = redactMiddleware(group, yield* captureContext());
      yield* RpcServer.make(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RpcServer.Protocol, server),
            group.toLayer(handlers as never) as Layer.Layer<never>,
            Layer.succeedContext(middleware),
          ),
        ),
        Effect.forkScoped,
      );
      return RpcClient.Protocol.of({
        ...protocol,
        run: (clientId, write) =>
          Effect.suspend(() => {
            clientIds.add(clientId);
            return protocol.run(clientId, write);
          }).pipe(
            Effect.onExit(() => {
              clientIds.delete(clientId);
              return Queue.offer(disconnects, clientId);
            }),
          ),
      });
    }),
  );

// The names an Api lists that its model does not hold.
const Unresolved = Symbol.for("alchemy/Domain/Api/Unresolved");

// A class so `class BankApi extends Domain.Api(...) {}` works.
const build = (
  name: string,
  model: Model.Any,
  entries: ReadonlyArray<Servable>,
  unresolved: ReadonlyArray<Unservable>,
  group: RpcGroup.RpcGroup<Rpc.Any>,
  annotations: Annotations,
): unknown => {
  const client = Effect.gen(function* () {
    // Read once, here: the consistency of every command sent without one.
    const consistency = yield* Command.DefaultConsistency;
    return nest(entries, (yield* RpcClient.make(group)) as unknown as Flat, consistency);
  });
  const Client = Context.Service<ClientKey<string>, unknown>()(`alchemy/Domain/Api/${name}/Client`);
  const commands = entries.filter((entry): entry is Command.Any => entry.kind === "Command");
  const rejectionClasses = [...new Set(commands.flatMap((command) => command.rejects))];
  const rejections = rejectionClasses.length === 0 ? Schema.Never : Schema.Union(rejectionClasses);
  // Serve the Api over HTTP (Effect RPC, NDJSON), with live reads over WebSockets.
  const serve = Effect.gen(function* () {
    const handlers = yield* handlersOf(model, entries, unresolved);
    // The middleware services (declared in the Api's requirements), for every request.
    const middleware = redactMiddleware(group, yield* captureContext());
    const layer = Layer.mergeAll(
      group.toLayer(handlers as never),
      RpcSerialization.layerNdjson,
      Layer.succeedContext(middleware),
    );
    // One server per request: Workers forbid sharing I/O objects across requests.
    const rpc = RpcServer.toHttpEffect(group).pipe(Effect.flatten, Effect.provide(layer));
    const live = liveReads(entries, yield* Model.Internals, middleware);
    const fetch = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      return request.headers.upgrade?.toLowerCase() === "websocket" ? yield* live : yield* rpc;
    }) as unknown as HttpEffect;
    return { fetch };
  });
  // The client for the life of the caller's scope, over the given protocol.
  const clientOver = <R>(protocol: Layer.Layer<RpcClient.Protocol, never, R>) =>
    Effect.flatMap(Layer.build(protocol), (context) => Effect.provide(client, context));
  const layerClient = Layer.effect(Client, client);
  const inProcess = makeProtocolInProcess(model, entries, unresolved, group);
  return Object.assign(
    class {},
    // The class is an Effect: `yield* MyApi` serves it.
    Effectable.Prototype({ label: `alchemy/Domain/Api<${name}>`, evaluate: () => serve }),
    {
      kind: "Api" as const,
      annotations,
      apiName: name,
      model,
      serves: entries,
      [Unresolved]: unresolved,
      commands,
      rejections,
      group,
      client,
      Client,
      layerClient,
      clientHttp: (url: string) => clientOver(protocolHttp(url)),
      layerClientHttp: (url: string) => layerClient.pipe(Layer.provide(protocolHttp(url))),
      clientWebSocket: (url: string) => clientOver(protocolWebSocket(url)),
      layerClientWebSocket: (url: string) =>
        layerClient.pipe(Layer.provide(protocolWebSocket(url))),
      clientInProcess: clientOver(inProcess),
      layerClientInProcess: layerClient.pipe(Layer.provide(inProcess)),
    },
  );
};

/**
 * The public surface of a domain for one kind of client: the commands it may
 * send, the views and streams it may read, and the queries it may ask. Nothing in an Api needs a handler. The class is an Effect: `yield* MyApi`
 * gives a Worker its `fetch`. Call it with a typed client over
 * `Domain.protocolHttp`, `Domain.protocolWebSocket` or
 * `Domain.protocolInProcess`, or with `clientHttp`, `clientWebSocket` or
 * `clientInProcess`, which provide them.
 *
 * ### Declaring an Api
 * **Example:** What customers may reach
 * ```typescript
 * import * as Domain from "@alchemy.run/domain";
 * import { Account, DepositMoney, WithdrawMoney } from "./Account.ts";
 * import { AccountSummary } from "./AccountSummary.ts";
 * import { Bank } from "./Bank.ts";
 *
 * // Serving something Bank does not hold is a type error; nothing unlisted is served.
 * export class CustomerApi extends Domain.Api("CustomerApi", {
 *   model: Bank,
 *   commands: ["DepositMoney", "WithdrawMoney"],
 *   views: ["AccountSummary"],
 * }) {}
 * ```
 *
 * ### Serving it from a Worker
 * **Example:** The Api as a Worker's fetch
 * ```typescript
 * import * as Cloudflare from "@alchemy.run/cloudflare";
 * import * as DomainCloudflare from "@alchemy.run/domain/Cloudflare";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 * import { Bank, BankPolicies } from "./Bank.ts";
 * import { CustomerApi } from "./CustomerApi.ts";
 * import { SessionLive } from "./Session.ts";
 *
 * const BankLive = SessionLive.pipe(
 *   Layer.provideMerge(Bank.layer(BankPolicies)),
 *   Layer.provide(DomainCloudflare.layerDurableObjects()),
 * );
 *
 * export default class BankWorker extends Cloudflare.Worker<BankWorker>()(
 *   "BankWorker",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const api = yield* CustomerApi;
 *     return { fetch: api.fetch };
 *   }).pipe(Effect.provide(BankLive)),
 * ) {}
 * ```
 *
 * ### Calling it
 * `Domain.protocolWebSocket` sends commands, `get` and `list` over HTTP, and
 * opens a WebSocket for each `watch` and `events`, pushed by the object that
 * owns the key. `Domain.protocolHttp` sends everything over HTTP.
 *
 * **Example:** A typed client
 * ```typescript
 * const bank = yield* CustomerApi.client;
 * const { reply } = yield* bank.DepositMoney({ accountId, amount: 1_000 });
 * const summary = yield* bank.AccountSummary.get(accountId);
 * yield* bank.AccountSummary.watch(accountId).pipe(
 *   Stream.runForEach(({ state }) => Effect.log(state?.balance)),
 * );
 * ```
 *
 * ### Reading your own writes
 * A command with `consistency: "strong"` answers once every view its events
 * reach has applied them, so any read after the answer includes it.
 * Provide `Domain.DefaultConsistency` as `"strong"` to send every command
 * that way.
 *
 * **Example:** A read right after a command
 * ```typescript
 * const bank = yield* CustomerApi.client;
 * yield* bank.DepositMoney({ accountId, amount: 1_000 }, { consistency: "strong" });
 * const summary = yield* bank.AccountSummary.get(accountId); // includes the deposit
 * ```
 *
 * **Example:** A client whose commands all wait for their views
 * ```typescript
 * const bank = yield* CustomerApi.clientHttp("https://bank.example.com/api").pipe(
 *   Effect.provideService(Domain.DefaultConsistency, "strong"),
 * );
 * ```
 *
 * A command that answered at its commit returns a receipt. Pass it to
 * `get`, `list`, `snapshot`, `peek` or a query as `atLeast`, and the read
 * waits until the view, stream or projection has applied it.
 *
 * A read waits up to 10 seconds for its writes, then fails with
 * `ConsistencyTimeout`. A read `validate` refuses is judged again on the
 * state after its writes, so a caller a command just let in reads at once.
 * If it is still refused, the refusal comes after one second, however soon
 * the writes arrive, so the time a refused read takes tells nothing about
 * the key. Bound the wait with `Effect.timeout`. Interrupting the read
 * stops the server's wait too, in process and over HTTP or WebSockets.
 *
 * **Example:** A read that gives up after two seconds
 * ```typescript
 * const receipt = yield* bank.DepositMoney({ accountId, amount: 1_000 });
 * const summary = yield* bank.AccountSummary.get(accountId, { atLeast: receipt }).pipe(
 *   Effect.timeout("2 seconds"),
 * );
 * ```
 *
 * ### Calling it in process
 * `clientInProcess` serves the Api in the caller's process, through the
 * middleware of everything it serves, with nothing sent over a network. Code that has
 * already authenticated its caller provides a middleware Layer that trusts it.
 *
 * **Example:** A webhook that deposits as the system
 * ```typescript
 * const asSystem = Layer.succeed(Session, (effect) =>
 *   Effect.provideService(effect, CurrentActor, system("payments-webhook")),
 * );
 * const bank = yield* CustomerApi.clientInProcess.pipe(Effect.provide(asSystem));
 * yield* bank.DepositMoney({ accountId, amount: 1_000 });
 * ```
 *
 * ### Annotating Apis
 * The last argument is its annotations: data for what is built on the
 * model, read back as `X.annotations`. Add your own keys by augmenting
 * `Domain.Annotations`.
 *
 * Its `description` heads the CLI's root help and is the OpenAPI document's
 * `info.description`.
 *
 * **Example:** A description
 * ```typescript
 * export class CustomerApi extends Domain.Api(
 *   "CustomerApi",
 *   { model: Bank, commands: ["DepositMoney"], views: ["AccountSummary"] },
 *   { description: "The bank, as a customer reaches it." },
 * ) {}
 * ```
 *
 * @primitive
 */
export const make = <
  const Name extends string,
  M extends Model.Any,
  const C extends ReadonlyArray<CommandName<M>> = ReadonlyArray<CommandName<M>>,
  const V extends ReadonlyArray<ViewName<M>> = ReadonlyArray<ViewName<M>>,
  const S extends ReadonlyArray<StreamName<M>> = ReadonlyArray<StreamName<M>>,
  const Q extends ReadonlyArray<QueryName<M>> = ReadonlyArray<QueryName<M>>,
>(
  name: Name,
  options: Thunk<Options<M, C, V, S, Q>>,
  annotations: Annotations = {},
): ApiClass<Name, ReadonlyArray<ServedBy<M, C, V, S, Q>>> => {
  // Options given as a thunk name a model that may not have loaded yet:
  // the Api is made the first time it is used.
  if (isThunk(options)) {
    const made = memo(() => make(name, options(), annotations));
    return withLateClass(made) as ApiClass<Name, ReadonlyArray<ServedBy<M, C, V, S, Q>>>;
  }
  const { model } = options;
  // What the Api lists but cannot serve, as the message it dies with when served.
  const unresolved: Array<Unservable> = [];
  const pick = <T>(
    all: ReadonlyArray<T>,
    names: ReadonlyArray<string> | undefined,
    nameOfT: (t: T) => string,
  ): ReadonlyArray<T> =>
    names === undefined
      ? all
      : names.flatMap((n) => {
          const found = all.find((t) => nameOfT(t) === n);
          if (found === undefined)
            unresolved.push(new NotInModel({ entity: n, model: model.modelName }));
          return found === undefined ? [] : [found];
        });
  const serves: ReadonlyArray<Servable> = [
    ...pick(model.commands, options.commands, (c) => c.tag),
    ...pick(model.views, options.views, (v) => v.viewName),
    ...pick(model.streams, options.streams, (s) => s.streamName),
    ...pick(model.queries, options.queries, (q) => q.queryName),
  ];
  return build(
    name,
    model,
    serves,
    unresolved,
    RpcGroup.make(...serves.flatMap(rpcsOf)) as unknown as RpcGroup.RpcGroup<Rpc.Any>,
    annotations,
  ) as ApiClass<Name, ReadonlyArray<ServedBy<M, C, V, S, Q>>>;
};

/**
 * The HTTP protocol for an Api client (NDJSON, so streams work). Live reads
 * are streamed responses, which the platform feeds by polling the key; use
 * {@link protocolWebSocket} to have them pushed instead. Requires an
 * `HttpClient`, e.g. `FetchHttpClient.layer`.
 */
export const protocolHttp = (
  url: string,
): Layer.Layer<RpcClient.Protocol, never, HttpClient.HttpClient> =>
  RpcClient.layerProtocolHttp({ url }).pipe(Layer.provide(RpcSerialization.layerNdjson));

/**
 * The protocol for a client in the same process as the model. It serves the
 * Api right there: the middleware of everything it serves runs, from the Layers
 * in scope, and nothing leaves memory. Requires the hosted Domain, like
 * serving the Api.
 * In a Worker, build it per request.
 */
export const protocolInProcess = <Name extends string, Serves extends ReadonlyArray<Servable>>(
  api: ApiClass<Name, Serves>,
): Layer.Layer<RpcClient.Protocol, never, Model.Internals | MiddlewareServices<Serves>> =>
  makeProtocolInProcess(
    api.model,
    api.serves,
    (api as unknown as { readonly [Unresolved]: ReadonlyArray<Unservable> })[Unresolved],
    api.group,
  );

/** A frame of a live read: an Effect RPC message, plus the cursor to resume from. */
const LiveFrame = Schema.StructWithRest(
  Schema.Struct({ _tag: Schema.String, cursor: Schema.optional(Schema.Number) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeLiveFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(LiveFrame));

/** The RPCs served as live reads. */
const isLiveRead = (tag: string) => tag.endsWith(".watch") || tag.endsWith(".events");

/** Attempts in a row a live read may fail to (re)connect before it fails. */
const RECONNECTS = 8;

/**
 * The WebSocket protocol for an Api client. Calls (commands, `get`, `list`)
 * go over HTTP like {@link protocolHttp}; every live read (`watch`,
 * `events`) opens its own WebSocket, which the Api hands to the instance that
 * owns the key (a Durable Object on Cloudflare, an actor on Rivet, an entity
 * on Effect Cluster). Each commit is pushed down the socket, so nothing
 * polls; on Cloudflare the object hibernates in between. A dropped socket
 * reconnects and resumes after the last value it delivered.
 *
 * A browser cannot set headers on a WebSocket, and a URL ends up in logs,
 * so headers client middleware attaches apply to calls only. A live read
 * authenticates with what its upgrade request carries: in a browser, the
 * cookies of the Api's origin, so serve the app and the Api from one origin
 * and keep sessions in an `HttpOnly`, `SameSite` cookie. Requires an
 * `HttpClient` and a `Socket.WebSocketConstructor`
 * (`Socket.layerWebSocketConstructorGlobal` in browsers and Workers).
 *
 * **Example:** Watching a view over a WebSocket
 * ```typescript
 * const BankConnection = CustomerApi.layerClient.pipe(
 *   Layer.provide(Domain.protocolWebSocket("https://bank.example.com/api")),
 *   Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal)),
 * );
 * ```
 */
export const protocolWebSocket = (
  url: string,
): Layer.Layer<RpcClient.Protocol, never, HttpClient.HttpClient | Socket.WebSocketConstructor> =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.gen(function* () {
      const client = HttpClient.mapRequest(
        yield* HttpClient.HttpClient,
        HttpClientRequest.prependUrl(url),
      );
      const http = yield* RpcClient.makeProtocolHttp(client).pipe(
        Effect.provide(RpcSerialization.layerNdjson),
      );
      const constructor = yield* Socket.WebSocketConstructor;
      const socketUrl = url.replace(/^http/, "ws");
      const writers = new Map<
        number,
        (message: RpcMessage.FromServerEncoded) => Effect.Effect<void>
      >();
      const stops = new Map<string, Deferred.Deferred<void>>();

      const liveRead = (clientId: number, request: RpcMessage.RequestEncoded) =>
        Effect.gen(function* () {
          let cursor: number | undefined;
          let ended = false;
          let failures = 0;
          const connect = Effect.gen(function* () {
            const live: LiveRequest = {
              id: request.id,
              tag: request.tag,
              payload: request.payload,
              cursor,
              ...(request.traceId && request.spanId
                ? { traceId: request.traceId, spanId: request.spanId, sampled: request.sampled }
                : {}),
            };
            const socket = yield* Socket.makeWebSocket(
              `${socketUrl}?${LIVE_PARAM}=${encodeURIComponent(JSON.stringify(live))}`,
            );
            const pull = yield* Socket.readerString(socket);
            while (!ended) {
              for (const text of yield* pull) {
                const { cursor: next, ...message } = yield* decodeLiveFrame(text);
                failures = 0;
                if (next !== undefined) cursor = next;
                if (message._tag === "Exit") ended = true;
                yield* Effect.suspend(
                  () =>
                    writers.get(clientId)?.(message as RpcMessage.FromServerEncoded) ?? Effect.void,
                );
              }
            }
          }).pipe(Effect.scoped, Effect.provideService(Socket.WebSocketConstructor, constructor));

          while (!ended) {
            const exit = yield* Effect.exit(connect);
            if (ended) return;
            // The server wants the read's middleware to run again: reconnect now.
            if (
              Exit.isFailure(exit) &&
              Option.exists(
                Cause.findErrorOption(exit.cause),
                (error) =>
                  Socket.isSocketError(error) &&
                  error.reason._tag === "SocketCloseError" &&
                  error.reason.code === REAUTHORIZE_CLOSE_CODE,
              )
            ) {
              failures = 0;
              continue;
            }
            // A close without an `Exit` (a deploy, an evicted object) reconnects and resumes.
            if (++failures > RECONNECTS) {
              return yield* RpcClientError.RpcClientError.make({
                reason: RpcClientError.RpcClientDefect.make({
                  message: `Live read ${request.tag} lost its connection`,
                  cause: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
                }),
              });
            }
            yield* Effect.sleep(Duration.millis(Math.min(5_000, 100 * 2 ** failures)));
          }
        });

      return RpcClient.Protocol.of({
        run: (clientId, write) =>
          Effect.suspend(() => {
            writers.set(clientId, write);
            return http.run(clientId, write);
          }).pipe(Effect.ensuring(Effect.sync(() => writers.delete(clientId)))),
        send: (clientId, request, transferables) => {
          if (request._tag === "Request" && isLiveRead(request.tag)) {
            return Effect.gen(function* () {
              const stop = yield* Deferred.make<void>();
              stops.set(String(request.id), stop);
              yield* Effect.raceFirst(liveRead(clientId, request), Deferred.await(stop)).pipe(
                Effect.ensuring(Effect.sync(() => stops.delete(String(request.id)))),
              );
            });
          }
          if (request._tag === "Interrupt") {
            const stop = stops.get(String(request.requestId));
            if (stop) return Deferred.succeed(stop, undefined).pipe(Effect.asVoid);
          }
          return http.send(clientId, request, transferables);
        },
        supportsAck: false,
        supportsTransferables: false,
        codecFor: http.codecFor,
      });
    }),
  );

// ---------------------------------------------------------------- generic helpers

/** The Schema of a union of rejection classes; `Schema.Never` when there are none. */
type RejectionUnion<R> = [R] extends [never]
  ? typeof Schema.Never
  : Schema.Codec<Aggregate.InstanceOf<R>, Schema.Codec.Encoded<R>>;

/**
 * Any Api class. Use it to write code that works with every Api, such as a
 * helper that turns each command of an Api into a UI action. `ApiClass` does
 * not fit there: its client type is exact, so a concrete Api is not an
 * `ApiClass<string, ReadonlyArray<Servable>>`.
 *
 * **Example:** A helper for any Api
 * ```typescript
 * const tagsOf = <A extends Domain.Api.Any>(api: A): ReadonlyArray<Domain.Api.CommandsOf<A>["tag"]> =>
 *   api.commands.map((command) => command.tag);
 *
 * tagsOf(CustomerApi); // ["DepositMoney", "WithdrawMoney"]
 * ```
 */
export interface Any {
  readonly kind: "Api";
  readonly annotations: Annotations;
  readonly apiName: string;
  /** The model the Api is over. */
  readonly model: Model.Any;
  /** The commands, views, streams and queries the Api serves. */
  readonly serves: ReadonlyArray<Servable>;
  /** The command classes the Api exposes, in order. */
  readonly commands: ReadonlyArray<Command.Any>;
  /** One Schema for every rejection the Api's commands declare. */
  readonly rejections: Schema.Top;
  /** The Api's client service. */
  readonly Client: Context.Key<ClientKey<string>, unknown>;
}

/** The command classes an Api exposes. */
export type CommandsOf<A extends Any> = A["commands"][number];

/** The query classes an Api exposes. */
export type QueriesOf<A extends Any> = Extract<A["serves"][number], Query.Any>;

/** The rejection classes the commands of an Api declare. */
export type RejectionsOf<A extends Any> = CommandsOf<A>["rejects"][number];

/** The client an Api's `Client` service gives (`yield* MyApi.Client`). */
export type ClientOf<A extends Any> = A["Client"]["Service"];
