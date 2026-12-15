// oxlint-disable effecttsgo/node-builtin-import -- latchd's agent socket is a Unix socket, which Effect's platform APIs don't cover.
/**
 * Stopping, force-stopping, settling, archiving or deleting a thread asks latchd to
 * revoke every capability lease approved for it (docs/internals/device-approval.md, "Capability
 * approvals"). Only a signed payload can widen access and anyone may narrow it, so the request is
 * unsigned, best effort, and never holds the thread up.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";

const REVOKE_TIMEOUT = "2 seconds";
const MAX_REPLY_BYTES = 65536;

export interface LatchRevokeSocket {
  readonly path: string;
  /**
   * A per-user default that someone else could bind first, so it must be this uid's own. A
   * configured path or the system socket under root's `/run` may belong to latchd's own user.
   */
  readonly ownedBySelf: boolean;
}

const SOCKET_VARIABLES = ["LATCH_REVOKE_SOCKET", "LATCH_AGENT_SOCKET", "LATCH_ADMIN_SOCKET"];

/**
 * Where to send `session_revoke`, in the order tried: the first set of `SOCKET_VARIABLES`, else
 * latch's `agent.sock` defaults. Empty where latch has none.
 */
export function latchRevokeSockets(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly home: string;
}): ReadonlyArray<LatchRevokeSocket> {
  for (const name of SOCKET_VARIABLES) {
    const configured = input.env[name]?.trim();
    if (configured) return [{ path: configured, ownedBySelf: false }];
  }
  if (input.platform === "darwin") {
    return [
      {
        path: NodePath.join(input.home, "Library", "Caches", "latch", "agent.sock"),
        ownedBySelf: true,
      },
    ];
  }
  if (input.platform !== "linux") return [];
  const runtimeDir = input.env.XDG_RUNTIME_DIR?.trim();
  return [
    { path: "/run/latch/agent.sock", ownedBySelf: false },
    ...(runtimeDir
      ? [{ path: NodePath.join(runtimeDir, "latch", "agent.sock"), ownedBySelf: true }]
      : []),
  ];
}

/** A socket itself rather than a link to one, not open to every user, and ours where it must be. */
const usable = (socket: LatchRevokeSocket, uid: number | undefined) =>
  NodeFSP.lstat(socket.path).then(
    (stat) =>
      stat.isSocket() && (stat.mode & 0o002) === 0 && (!socket.ownedBySelf || stat.uid === uid),
    () => false,
  );

/**
 * Collects latchd's reply as bytes, so a character split across chunks decodes whole: the first
 * line once it arrives, null once it runs past `max` bytes, undefined until either.
 */
export const replyLineReader = (max: number = MAX_REPLY_BYTES) => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  return (chunk: Buffer): string | null | undefined => {
    const end = chunk.indexOf(0x0a);
    const length = size + (end === -1 ? chunk.length : end);
    if (length > max) return null;
    if (end === -1) {
      chunks.push(chunk);
      size = length;
      return undefined;
    }
    chunks.push(chunk.subarray(0, end));
    return Buffer.concat(chunks, length).toString("utf8");
  };
};

/** The thread stopped, so nothing it was approved for should outlive it. */
export const revokesLeases = (event: Pick<OrchestrationV2DomainEvent, "type">): boolean =>
  event.type === "thread.settled" ||
  event.type === "thread.archived" ||
  event.type === "thread.deleted";

const revokeThreadLine = (id: string, threadId: ThreadId): string =>
  `${JSON.stringify({ v: 1, id, op: "session_revoke", session_id: threadId })}\n`;

export type RevokeOutcome = "revoked" | "refused" | "unreachable";

/** Writes one line and reads latchd's one-line reply. */
const exchange = (path: string, line: string) =>
  Effect.callback<string | null>((resume) => {
    let settled = false;
    const read = replyLineReader();
    const socket = NodeNet.createConnection(path);
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(value));
    };
    socket.once("connect", () => socket.write(line));
    socket.on("data", (chunk: Buffer) => {
      const reply = read(chunk);
      if (reply !== undefined) finish(reply);
    });
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(null));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(Effect.timeoutOption(REVOKE_TIMEOUT), Effect.map(Option.getOrNull));

const parseReply = (reply: string): unknown => {
  try {
    return JSON.parse(reply);
  } catch {
    return undefined;
  }
};

/**
 * Success is `code: "ok"` with either agent.sock's `session_revoked` payload or admin.sock's
 * `ok: true`; anything else, including a contradictory `ok: false`, is a refusal.
 */
const readReply = (
  reply: string,
  id: string,
): { readonly revoked: boolean; readonly code?: string } => {
  const parsed = parseReply(reply);
  if (!Predicate.isObject(parsed) || parsed.v !== 1 || parsed.id !== id) return { revoked: false };
  if (parsed.code !== "ok") {
    return typeof parsed.code === "string"
      ? { revoked: false, code: parsed.code }
      : { revoked: false };
  }
  if ("ok" in parsed && parsed.ok !== true) return { revoked: false };
  const payload = parsed.payload;
  if (payload === undefined || payload === null) return { revoked: parsed.ok === true };
  return {
    revoked:
      Predicate.isObject(payload) &&
      payload.kind === "session_revoked" &&
      typeof payload.revoked === "number" &&
      Number.isSafeInteger(payload.revoked) &&
      payload.revoked >= 0,
  };
};

/** Asks latchd, on the first usable socket, to drop every lease minted for the thread. */
export const revokeThread = Effect.fn("LatchRevocation.revokeThread")(function* (
  sockets: ReadonlyArray<LatchRevokeSocket>,
  threadId: ThreadId,
  uid: number | undefined,
) {
  let path: string | null = null;
  for (const socket of sockets) {
    if (yield* Effect.promise(() => usable(socket, uid))) {
      path = socket.path;
      break;
    }
  }
  if (path === null) return "unreachable" as const;
  const id = NodeCrypto.randomUUID();
  const reply = yield* exchange(path, revokeThreadLine(id, threadId));
  if (reply === null) return "unreachable" as const;
  const { revoked, code } = readReply(reply, id);
  if (revoked) return "revoked" as const;
  yield* Effect.logWarning("latch refused to revoke a thread's leases", {
    threadId,
    ...(code === undefined ? {} : { code }),
  });
  return "refused" as const;
});

export class ThreadLeaseRevocation extends Context.Reference<
  (threadId: ThreadId) => Effect.Effect<void>
>("t3/elevation/ThreadLeaseRevocation", { defaultValue: () => () => Effect.void }) {}

const make = Effect.gen(function* () {
  const sockets = latchRevokeSockets({
    env: yield* HostProcess.Environment,
    platform: yield* HostProcess.Platform,
    home: NodeOS.homedir(),
  });
  const uid = yield* HostProcess.UserId;
  const revocations = yield* FiberSet.make<RevokeOutcome>();
  return (threadId: ThreadId) =>
    sockets.length === 0
      ? Effect.void
      : FiberSet.run(revocations, revokeThread(sockets, threadId, uid)).pipe(Effect.asVoid);
});

export const layer = Layer.effect(ThreadLeaseRevocation, make);

export const start = Effect.fn("LatchRevocation.start")(function* <E>(
  events: Stream.Stream<OrchestrationV2DomainEvent, E>,
) {
  const revoke = yield* ThreadLeaseRevocation;
  yield* forkParked(
    Stream.runForEach(events, (event) =>
      revokesLeases(event) ? revoke(event.threadId) : Effect.void,
    ).pipe(
      Effect.catchCause((cause) => Effect.logWarning("latch revocation stream failed", cause)),
    ),
  );
});
