import { Session, type OpenCodeClient } from "@opencode/client/effect";
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { OpenCodeRuntimeError } from "./OpenCodeRuntime.ts";
import * as OpenCode2Client from "./v2/OpenCode2Client.ts";

const DRIVER = ProviderDriverKind.make("opencode");

/** A session message of either OpenCode generation, reduced to what separates one exchange from the next. */
export interface SessionMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: number;
  /** When an assistant step ended; absent while it runs. */
  readonly completedAt?: number | undefined;
  readonly finish?: string | undefined;
  readonly failed?: boolean;
  /** A prompt T3 sent, where its id says so. */
  readonly own?: boolean;
  /** Written by OpenCode inside the exchange already open: a compaction, or the prompt it sends itself afterwards. */
  readonly internal?: boolean;
}

// Enough for the exchanges that usually follow a turn; a longer tail costs one more read.
const RECENT_MESSAGES = 100;
// A turn that is no longer in the session must not cost a walk over all of it on every visit.
const MAX_MESSAGES = 500;

/**
 * The exchanges that began after the turn of the prompt `afterNativeTurnId` had ended, and have
 * ended themselves. A prompt sent while a reply is still running continues that exchange, as
 * OpenCode answers it in the same loop; that keeps the steers of T3's own turn out.
 */
export function outsideMessages(
  messages: ReadonlyArray<SessionMessage>,
  afterNativeTurnId: string,
): ReadonlyArray<ProviderAdapter.ProviderAdapterOutsideMessage> {
  const anchor = messages.findIndex((message) => message.id === afterNativeTurnId);
  if (anchor < 0) return [];
  const outside: Array<ProviderAdapter.ProviderAdapterOutsideMessage> = [];
  // Unset while the messages are those of a turn T3 ran.
  let exchange: Array<SessionMessage> | undefined;
  let reply: SessionMessage | undefined;
  // OpenCode runs another step after one that finished with these.
  const ended = (at = Infinity) =>
    reply?.completedAt !== undefined &&
    reply.completedAt <= at &&
    reply.finish !== "tool-calls" &&
    reply.finish !== "unknown";
  const keep = () => {
    const prompt = exchange?.[0];
    if (exchange === undefined || prompt === undefined || !ended() || reply?.failed === true) {
      return;
    }
    for (const message of exchange) {
      if (message.text.length === 0) continue;
      outside.push({
        id: IdAllocator.derive.messageFromProviderItem({
          driver: DRIVER,
          nativeItemId: message.id,
        }),
        nativeTurnId: prompt.id,
        role: message.role,
        text: message.text,
        createdAt: DateTime.makeUnsafe(message.createdAt),
      });
    }
  };
  for (const message of messages.slice(anchor + 1)) {
    if (message.internal === true) continue;
    if (message.role === "assistant") {
      reply = message;
      exchange?.push(message);
    } else if (message.own === true) {
      if (ended(message.createdAt)) keep();
      exchange = undefined;
      reply = undefined;
    } else if (ended(message.createdAt)) {
      keep();
      exchange = [message];
      reply = undefined;
    } else {
      exchange?.push(message);
    }
  }
  keep();
  return outside;
}

/**
 * A 1.x session's messages around `through`, oldest first, without the ones an undo left behind.
 * Reads the newest ones first and the whole session only when `through` is older than those.
 */
export const readOpenCode1Session = Effect.fn("OpenCode.readOpenCode1Session")(function* (
  client: OpencodeClient,
  sessionID: string,
  through: string,
) {
  const request = <A>(read: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: read,
      catch: (cause) =>
        new OpenCodeRuntimeError({
          operation: "readOpenCode1Session",
          detail: "Could not read the OpenCode session.",
          cause,
        }),
    });
  const [session, recent] = yield* request((signal) =>
    Promise.all([
      client.session.get({ sessionID }, { signal }),
      client.session.messages({ sessionID, limit: RECENT_MESSAGES }, { signal }),
    ]),
  );
  let all = recent.data ?? [];
  if (all.length >= RECENT_MESSAGES && !all.some(({ info }) => info.id === through)) {
    all =
      (yield* request((signal) => client.session.messages({ sessionID }, { signal }))).data ?? [];
  }
  const reverted = all.findIndex(({ info }) => info.id === session.data?.revert?.messageID);
  // OpenCode 1.x compacts inside a turn with messages of its own: a user message holding the
  // request, the summary, then, when it compacted on its own, a prompt that carries the turn on.
  let compacting = false;
  let carriesOn = false;
  return (reverted < 0 ? all : all.slice(0, reverted)).map(({ info, parts }): SessionMessage => {
    const text = parts
      .flatMap((part) =>
        part.type === "text" && part.ignored !== true && part.synthetic !== true ? [part.text] : [],
      )
      .join("\n");
    if (info.role === "user") {
      const compaction = parts.find((part) => part.type === "compaction");
      const internal = compaction !== undefined || carriesOn;
      compacting = compaction?.auto === true;
      carriesOn = false;
      return { id: info.id, role: "user", text, createdAt: info.time.created, internal };
    }
    const summary = info.summary === true;
    if (summary) {
      carriesOn = compacting && info.error === undefined;
      compacting = false;
    }
    return {
      id: info.id,
      role: "assistant",
      text,
      createdAt: info.time.created,
      completedAt: info.time.completed,
      finish: info.finish,
      failed: info.error !== undefined,
      internal: summary,
    };
  });
});

/** A 2.x session's messages from `through` on, oldest first; its newest ones when it is not among them. */
export const readOpenCode2Session = Effect.fn("OpenCode.readOpenCode2Session")(function* (
  client: OpenCodeClient,
  sessionID: string,
  through: string,
) {
  // Newest first, so a long session costs one page when little followed the turn.
  const newestFirst = yield* OpenCode2Client.paginate(
    { sessionID: Session.ID.make(sessionID), order: "desc" as const, limit: 50 },
    client.message.list,
  ).pipe(
    Stream.takeUntil((message) => message.id === through),
    Stream.take(MAX_MESSAGES),
    Stream.runCollect,
  );
  return newestFirst.toReversed().flatMap((message): Array<SessionMessage> => {
    const createdAt = DateTime.toEpochMillis(message.time.created);
    if (message.type === "user") {
      return [
        {
          id: message.id,
          role: "user",
          text: message.text,
          createdAt,
          own: message.id.startsWith("msg_t3_"),
        },
      ];
    }
    if (message.type !== "assistant") return [];
    return [
      {
        id: message.id,
        role: "assistant",
        text: message.content
          .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
          .join("\n"),
        createdAt,
        completedAt:
          message.time.completed === undefined
            ? undefined
            : DateTime.toEpochMillis(message.time.completed),
        finish: message.finish,
        failed: message.error !== undefined,
      },
    ];
  });
});
