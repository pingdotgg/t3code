import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AcpAgentProcess } from "./AcpSessionRuntime.ts";

const SESSION_CLOSE_TIMEOUT = "5 seconds";
// A closing thread first asks for its session's end itself, and gives that 10 seconds.
const SESSION_RELEASE_TIMEOUT = "20 seconds";
// When clients give up on a handshake themselves. One that gave up can still be connected.
const HANDSHAKE_TIMEOUT_MS = 90_000;
// The limit clients set themselves. A longer line goes to them unfinished, and they end over it.
const MAX_LINE_LENGTH = 16 * 1024 * 1024;
const INVALID_PARAMS = -32602;
const AUTH_REQUIRED = -32000;
const RESOURCE_NOT_FOUND = -32002;

type JsonRpcId = string | number;

interface Connection {
  readonly stdout: Queue.Queue<Uint8Array, Cause.Done>;
  readonly stderr: Queue.Queue<Uint8Array, Cause.Done>;
  readonly ended: Deferred.Deferred<void>;
  readonly onSession: (sessionId: string) => Effect.Effect<void>;
}

/** One `initialize` or `authenticate`, which act on the whole process, so the agent sees it once. */
interface Handshake {
  readonly method: string;
  readonly sentAt: number;
  result?: { readonly value: unknown };
  waiting: Array<{ readonly connection: Connection; readonly id: JsonRpcId }>;
}

type PendingRequest =
  | { readonly _tag: "Handshake"; readonly key: string; readonly handshake: Handshake }
  | { readonly _tag: "Close"; readonly confirmed: Deferred.Deferred<boolean> }
  | {
      readonly _tag: "Forwarded";
      readonly connection: Connection;
      readonly id: JsonRpcId;
      readonly method: string;
      readonly sessionId: string | undefined;
      /** This request made the connection the session's owner. */
      readonly claimed: boolean;
      readonly settled: Deferred.Deferred<void>;
    };

interface Ownership {
  readonly connection: Connection;
  readonly released: Deferred.Deferred<void>;
}

const encoder = new TextEncoder();

const sessionIdOf = (value: unknown): string | undefined =>
  Predicate.isObject(value) && typeof value.sessionId === "string" ? value.sessionId : undefined;

const errorCodeOf = (message: Record<string, unknown>): unknown =>
  Predicate.isObject(message.error) ? message.error.code : undefined;

const parseMessage = (line: string): Record<string, unknown> | undefined => {
  try {
    const message: unknown = JSON.parse(line);
    return Predicate.isObject(message) ? (message as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

const handshakeKey = (method: string, params: unknown) => JSON.stringify([method, params]);

const encodeMessage = (message: object) => JSON.stringify({ jsonrpc: "2.0", ...message });

/** Keeps the pieces of an unfinished line apart, so a multi-megabyte line is joined only once. */
const makeLineSplitter = () => {
  const decoder = new TextDecoder();
  let pending: Array<string> = [];
  let pendingLength = 0;
  return (chunk: Uint8Array): ReadonlyArray<string> => {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    if (parts.length === 1 && pendingLength + parts[0]!.length <= MAX_LINE_LENGTH) {
      pending.push(parts[0]!);
      pendingLength += parts[0]!.length;
      return [];
    }
    const rest = parts.length === 1 ? "" : parts.pop()!;
    const lines = [pending.join("") + parts[0]!, ...parts.slice(1)];
    pending = [rest];
    pendingLength = rest.length;
    return lines.filter((line) => line.trim() !== "");
  };
};

/**
 * Serves several `AcpSessionRuntime`s from one agent process. Each connection looks like a private
 * child: request IDs are rewritten on the way out, and what the agent sends goes to the connection
 * that owns its session. Only for agents that keep the sessions of one process apart.
 *
 * Untraced: `launchProcess` has the span for this, and `fromConnection` runs for every message.
 */
const serve = Effect.fnUntraced(function* (agent: AcpAgentProcess, processScope: Scope.Closeable) {
  const { child } = agent;
  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const connections = new Set<Connection>();
  const owners = new Map<string, Ownership>();
  const handshakes = new Map<string, Handshake>();
  const pending = new Map<JsonRpcId, PendingRequest>();
  /** Messages for a session whose `session/new` or `session/fork` has yet to return its ID. */
  let unclaimed: Array<{ sessionId: string; id: unknown; line: string }> = [];
  let nextId = 1;
  let closed = false;

  const stop = Effect.suspend(() => {
    closed = true;
    agent.beginTeardown();
    return Scope.close(processScope, Exit.void);
  });

  // Everything below that reads or changes the tables above is synchronous, and so is sending.
  // A client can then never leave between an answer and the change it makes.
  const write = (line: string) => {
    Queue.offerUnsafe(outgoing, encoder.encode(`${line}\n`));
  };
  const deliver = (connection: Connection, line: string) => {
    Queue.offerUnsafe(connection.stdout, encoder.encode(`${line}\n`));
  };
  const broadcast = (line: string) => {
    for (const connection of connections) deliver(connection, line);
  };
  const sendRequest = (message: object, request: PendingRequest) => {
    const id = nextId++;
    pending.set(id, request);
    write(encodeMessage({ ...message, id }));
  };
  const rejectUnowned = (id: unknown) =>
    write(
      encodeMessage({
        id,
        error: { code: INVALID_PARAMS, message: "No client has this session open" },
      }),
    );

  const own = (connection: Connection, sessionId: string) => {
    owners.set(sessionId, { connection, released: Deferred.makeUnsafe<void>() });
  };
  const release = (connection: Connection, sessionId: string) => {
    const ownership = owners.get(sessionId);
    if (ownership?.connection !== connection) return;
    owners.delete(sessionId);
    Deferred.doneUnsafe(ownership.released, Effect.void);
  };
  /**
   * Whether the connection now owns a session it did not own before. A thread can reopen its
   * session while its last connection still closes it, so this waits for that.
   */
  const claim = (connection: Connection, sessionId: string): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const ownership = owners.get(sessionId);
      if (ownership?.connection === connection || !connections.has(connection)) {
        return Effect.succeed(false);
      }
      if (ownership !== undefined) {
        return Deferred.await(ownership.released).pipe(
          Effect.andThen(claim(connection, sessionId)),
        );
      }
      own(connection, sessionId);
      return Effect.succeed(true);
    });
  /** Whether the agent confirmed it. */
  const closeSession = (connection: Connection, sessionId: string) =>
    Effect.suspend(() => {
      if (owners.get(sessionId)?.connection !== connection) return Effect.succeed(true);
      const confirmed = Deferred.makeUnsafe<boolean>();
      sendRequest({ method: "session/close", params: { sessionId } }, { _tag: "Close", confirmed });
      return Deferred.await(confirmed);
    });

  const opensSession = (request: PendingRequest) =>
    request._tag === "Forwarded" &&
    (request.method === "session/new" || request.method === "session/fork");
  const settleUnclaimed = (connection: Connection, opened: string | undefined) => {
    const waiting = [...pending.values()].some(opensSession);
    const messages = unclaimed;
    unclaimed = [];
    for (const message of messages) {
      const mine = message.sessionId === opened;
      if (mine && connections.has(connection)) deliver(connection, message.line);
      else if (waiting && !mine) unclaimed.push(message);
      else if (message.id !== undefined) rejectUnowned(message.id);
    }
  };

  const handshakeFromConnection = (
    connection: Connection,
    id: JsonRpcId,
    method: string,
    message: Record<string, unknown>,
    now: number,
  ) => {
    const key = handshakeKey(method, message.params);
    const known = handshakes.get(key);
    if (known?.result !== undefined) {
      deliver(connection, encodeMessage({ id, result: known.result.value }));
    } else if (known !== undefined) {
      known.waiting.push({ connection, id });
    } else {
      const handshake: Handshake = { method, sentAt: now, waiting: [{ connection, id }] };
      handshakes.set(key, handshake);
      sendRequest(message, { _tag: "Handshake", key, handshake });
    }
  };
  const fromConnection = Effect.fnUntraced(function* (connection: Connection, line: string) {
    const now = yield* Clock.currentTimeMillis;
    if (!connections.has(connection)) return;
    const message = parseMessage(line);
    const id = message?.id;
    const method = message?.method;
    if (
      message === undefined ||
      typeof method !== "string" ||
      (typeof id !== "string" && typeof id !== "number")
    ) {
      return write(line);
    }
    if (method === "initialize" || method === "authenticate") {
      return handshakeFromConnection(connection, id, method, message, now);
    }
    const sessionId = sessionIdOf(message.params);
    let claimed = false;
    if (sessionId !== undefined && (method === "session/load" || method === "session/resume")) {
      const outcome = yield* claim(connection, sessionId).pipe(
        Effect.timeoutOption(SESSION_RELEASE_TIMEOUT),
      );
      if (Option.isNone(outcome)) {
        return deliver(
          connection,
          encodeMessage({
            id,
            error: { code: INVALID_PARAMS, message: "Another client has this session open" },
          }),
        );
      }
      claimed = outcome.value;
      if (claimed) yield* connection.onSession(sessionId);
    }
    yield* Effect.sync(() => {
      // It can leave while it waits above. Nothing would close a session it opened after that.
      if (!connections.has(connection)) return;
      const settled = Deferred.makeUnsafe<void>();
      sendRequest(message, {
        _tag: "Forwarded",
        connection,
        id,
        method,
        sessionId,
        claimed,
        settled,
      });
    });
  });

  const settleRequest = (
    requestId: JsonRpcId,
    message: Record<string, unknown>,
  ): Effect.Effect<void> => {
    const request = pending.get(requestId);
    if (request === undefined) return Effect.void;
    pending.delete(requestId);
    const failed = message.error !== undefined;
    const errorCode = errorCodeOf(message);
    if (errorCode === AUTH_REQUIRED) {
      for (const [key, handshake] of handshakes) {
        if (handshake.method === "authenticate" && handshake.result !== undefined) {
          handshakes.delete(key);
        }
      }
    }
    if (request._tag === "Close") {
      const gone = !failed || errorCode === RESOURCE_NOT_FOUND;
      Deferred.doneUnsafe(request.confirmed, Effect.succeed(gone));
      return Effect.void;
    }
    if (request._tag === "Handshake") {
      const { handshake } = request;
      if (failed) handshakes.delete(request.key);
      else handshake.result = { value: message.result };
      for (const { connection, id } of handshake.waiting) {
        deliver(connection, encodeMessage({ ...message, id }));
      }
      handshake.waiting = [];
      return Effect.void;
    }
    const { connection, id, method, sessionId } = request;
    const opened = opensSession(request) ? sessionIdOf(message.result) : undefined;
    if (opened !== undefined) own(connection, opened);
    else if (sessionId !== undefined) {
      const ended = method === "session/close" ? !failed : request.claimed && failed;
      if (ended) release(connection, sessionId);
    }
    const answer = Effect.sync(() => {
      settleUnclaimed(connection, opened);
      deliver(connection, encodeMessage({ ...message, id }));
      Deferred.doneUnsafe(request.settled, Effect.void);
    });
    return opened === undefined
      ? answer
      : connection.onSession(opened).pipe(Effect.andThen(answer));
  };

  const fromAgent = (line: string): Effect.Effect<void> => {
    const message = parseMessage(line);
    if (message !== undefined && typeof message.method !== "string") {
      return settleRequest(message.id as JsonRpcId, message);
    }
    const sessionId = sessionIdOf(message?.params);
    const owner = sessionId === undefined ? undefined : owners.get(sessionId)?.connection;
    if (owner !== undefined && connections.has(owner)) deliver(owner, line);
    // Not a message any one client can be blamed for, so all of them judge it.
    else if (message === undefined) broadcast(line);
    else if (sessionId === undefined && message.id === undefined) broadcast(line);
    else if (
      sessionId !== undefined &&
      owner === undefined &&
      [...pending.values()].some(opensSession)
    ) {
      unclaimed.push({ sessionId, id: message.id, line });
      // An agent can wait for an answer before it closes a session, so a closing one gets a no.
    } else if (message.id !== undefined) rejectUnowned(message.id);
    return Effect.void;
  };

  // Waits for the first client, so an agent that fails at once fails that client, with its output.
  let reading = false;
  const startReading = Effect.gen(function* () {
    reading = true;
    const errorOutput = yield* child.stderr.pipe(
      Stream.runForEach((chunk) =>
        Effect.forEach([...connections], ({ stderr }) => Queue.offer(stderr, chunk), {
          discard: true,
        }),
      ),
      Effect.ignore,
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.forEach([...connections], ({ stderr }) => Queue.end(stderr), { discard: true }),
        ),
      ),
      Effect.forkIn(processScope),
    );
    // Clients quote the last error output, which can arrive just after the agent stops.
    const stopAfterErrorOutput = Effect.suspend(() => {
      closed = true;
      return Fiber.await(errorOutput).pipe(
        Effect.timeoutOption("250 millis"),
        Effect.andThen(stop),
        Effect.forkDetach,
      );
    });
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(child.stdin),
      // An agent that no longer reads cannot answer anyone, so its exit has to end their requests.
      Effect.onExit(() => stopAfterErrorOutput),
      Effect.ignore,
      Effect.forkIn(processScope),
    );
    const splitOutput = makeLineSplitter();
    yield* child.stdout.pipe(
      Stream.runForEach((chunk) =>
        Effect.forEach(splitOutput(chunk), (line) => Effect.suspend(() => fromAgent(line)), {
          discard: true,
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Could not read from a shared ACP process", { cause }),
      ),
      // Clients read the exit status themselves once their output ends.
      Effect.ensuring(
        Effect.suspend(() => {
          // First, so nobody can join after the last client is told.
          closed = true;
          return Effect.forEach([...connections], ({ stdout }) => Queue.end(stdout), {
            discard: true,
          });
        }).pipe(Effect.andThen(stopAfterErrorOutput)),
      ),
      Effect.forkIn(processScope),
    );
  });

  const disconnect = Effect.fn("SharedAcpProcess.disconnect")(function* (connection: Connection) {
    if (!connections.delete(connection)) return yield* Deferred.await(connection.ended);
    // In the same step as the delete, so nobody connects to a process that is about to end.
    if (connections.size === 0) closed = true;
    const opening: Array<Deferred.Deferred<void>> = [];
    for (const [id, request] of pending) {
      if (request._tag === "Handshake") {
        const { handshake } = request;
        handshake.waiting = handshake.waiting.filter((waiter) => waiter.connection !== connection);
      } else if (request._tag === "Forwarded" && request.connection === connection) {
        if (request.claimed || opensSession(request)) opening.push(request.settled);
        // The agent may never answer the others.
        else pending.delete(id);
      }
    }
    yield* Effect.gen(function* () {
      if (connections.size === 0) return yield* stop;
      const exited = Effect.exit(child.exitCode).pipe(Effect.as(true));
      // It owns its sessions until the agent has closed them. No answer can open one after that.
      const closing = Effect.gen(function* () {
        const answered = Effect.forEach(opening, Deferred.await).pipe(Effect.raceFirst(exited));
        if (Option.isNone(yield* Effect.timeoutOption(answered, SESSION_RELEASE_TIMEOUT))) {
          // The agent is stuck on it. Ending the process would fail the turns of the other clients,
          // so they stay, and whoever retries the session gets a new process.
          closed = true;
          yield* answered;
        }
        const sessions = [...owners].flatMap(([id, owner]) =>
          owner.connection === connection ? [id] : [],
        );
        const confirmed = yield* Effect.forEach(sessions, (id) => closeSession(connection, id), {
          concurrency: "unbounded",
        }).pipe(
          Effect.map((results) => results.every(Boolean)),
          Effect.raceFirst(exited),
          Effect.timeoutOption(SESSION_CLOSE_TIMEOUT),
        );
        if (!Option.getOrElse(confirmed, () => false)) {
          // Stopped work must not go on, so an agent that refuses or ignores this loses its process.
          yield* Effect.logWarning("ACP agent did not close a session; ending its shared process");
          yield* stop;
        }
        for (const sessionId of sessions) release(connection, sessionId);
      });
      // A session that is still opening runs nothing yet, so Stop need not wait for it.
      yield* opening.length === 0 ? closing : Effect.forkDetach(closing);
    }).pipe(
      Effect.ensuring(Queue.end(connection.stdout)),
      Effect.ensuring(Queue.end(connection.stderr)),
      Effect.ensuring(Deferred.succeed(connection.ended, undefined)),
    );
  }, Effect.uninterruptible);

  return {
    /** Undefined once the process has ended or is about to, or while it has an abandoned handshake. */
    connect: Effect.fnUntraced(function* (onSession: Connection["onSession"]) {
      const connection: Connection = {
        stdout: yield* Queue.unbounded<Uint8Array, Cause.Done>(),
        stderr: yield* Queue.unbounded<Uint8Array, Cause.Done>(),
        ended: yield* Deferred.make<void>(),
        onSession,
      };
      const now = yield* Clock.currentTimeMillis;
      const stalled = handshakes
        .values()
        .some(
          ({ result, waiting, sentAt }) =>
            result === undefined && (waiting.length === 0 || now - sentAt >= HANDSHAKE_TIMEOUT_MS),
        );
      if (closed || stalled) return undefined;
      connections.add(connection);
      if (!reading) yield* startReading;
      const splitInput = makeLineSplitter();
      const stdout = Stream.fromQueue(connection.stdout);
      const stderr = Stream.fromQueue(connection.stderr);
      const ended = Deferred.await(connection.ended);
      return {
        disconnect: disconnect(connection),
        child: ChildProcessSpawner.makeHandle({
          ...child,
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.forEach(splitInput(chunk), (line) => fromConnection(connection, line), {
              discard: true,
            }),
          ),
          stdout,
          stderr,
          all: Stream.merge(stdout, stderr),
          exitCode: Effect.raceFirst(
            child.exitCode,
            ended.pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          ),
          kill: () => disconnect(connection),
        }),
      };
    }),
  };
});

interface SharedAcpProcessRequest<Launch, E, R> {
  /** Everyone who asks with this key gets the same process. */
  readonly key: string;
  /** Starts the process in the current scope, which ends with its last connection. */
  readonly start: Effect.Effect<
    { readonly launch: Launch; readonly agent: AcpAgentProcess },
    E,
    R | Scope.Scope
  >;
  /** Runs before the client learns of a session it opened, or the agent of one it reopens. */
  readonly onSession: (launch: Launch, sessionId: string) => Effect.Effect<void>;
}

/** Keeps one agent process per key while anyone is connected to it. */
export const makeSharedAcpProcesses = Effect.fn("SharedAcpProcess.make")(function* <Launch>() {
  const lock = yield* Semaphore.make(1);
  const processes = new Map<
    string,
    { readonly launch: Launch; readonly server: Effect.Success<ReturnType<typeof serve>> }
  >();

  const launchProcess = Effect.fn("SharedAcpProcess.launchProcess")(function* <E, R>({
    key,
    start,
  }: Pick<SharedAcpProcessRequest<Launch, E, R>, "key" | "start">) {
    const processScope = yield* Scope.make();
    const started = yield* Effect.gen(function* () {
      const { launch, agent } = yield* start;
      return { launch, server: yield* serve(agent, processScope) };
    }).pipe(
      Effect.provideService(Scope.Scope, processScope),
      Effect.onError((cause) => Scope.close(processScope, Exit.failCause(cause))),
    );
    processes.set(key, started);
    // Runs at once if the process has already ended.
    yield* Scope.addFinalizer(
      processScope,
      Effect.sync(() => {
        if (processes.get(key) === started) processes.delete(key);
      }),
    );
    return started;
  });

  return {
    /** Connects for the current scope: its end closes the sessions this connection opened. */
    connect: <E, R>({
      key,
      start,
      onSession,
    }: SharedAcpProcessRequest<Launch, E, R>): Effect.Effect<
      { readonly launch: Launch; readonly agent: AcpAgentProcess },
      E,
      R | Scope.Scope
    > =>
      Effect.acquireRelease(
        lock.withPermit(
          Effect.gen(function* () {
            while (true) {
              const { launch, server } =
                processes.get(key) ?? (yield* launchProcess({ key, start }));
              const connection = yield* server.connect((sessionId) => onSession(launch, sessionId));
              if (connection !== undefined) return { launch, connection };
              processes.delete(key);
            }
          }),
        ),
        ({ connection }) => connection.disconnect,
      ).pipe(
        Effect.map(({ launch, connection }) => ({
          launch,
          agent: { child: connection.child, beginTeardown: () => {} },
        })),
      ),
  };
});
