import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type CodexRevertClient = Pick<CodexClient.CodexAppServerClient["Service"], "request">;

const repeatedCursorError = () =>
  CodexErrors.CodexAppServerRequestError.internalError(
    "Thread history pagination repeated a cursor.",
    undefined,
    { method: "thread/turns/list", operation: "decode-payload" },
  );

export const revertCodexThread = Effect.fn("revertCodexThread")(function* (
  client: CodexRevertClient,
  threadId: string,
  numTurns: number,
) {
  let remaining = numTurns;
  let beforeTurnId: string | undefined;
  let cursor: string | null = null;
  const visited = new Set<string | null>();
  while (remaining > 0) {
    if (visited.has(cursor)) {
      return yield* repeatedCursorError();
    }
    visited.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: Math.min(remaining, 100),
      sortDirection: "desc",
      itemsView: "summary",
    });
    for (const turn of page.data) {
      beforeTurnId = turn.id;
      if (--remaining === 0) break;
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null) break;
  }

  return beforeTurnId === undefined
    ? yield* client.request("thread/read", { threadId, includeTurns: false })
    : yield* client.request("thread/revert", { threadId, beforeTurnId });
});

export class CodexRevertHistoryChangedError extends Schema.TaggedError<CodexRevertHistoryChangedError>()(
  "CodexRevertHistoryChangedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const findCodexRevertBoundary = Effect.fn("findCodexRevertBoundary")(function* (
  client: CodexRevertClient,
  threadId: string,
  keptTurnId: string | null,
  permittedEncodedTurnIds: ReadonlySet<string>,
) {
  const missing = new Set(permittedEncodedTurnIds);
  const seen = new Set<string>();
  let oldestRevertedTurnId: string | undefined;
  let unexpectedTurn = false;
  let cursor: string | null = null;
  const visited = new Set<string | null>();

  const changed = (detail: string) => new CodexRevertHistoryChangedError({ detail });
  while (true) {
    if (visited.has(cursor)) return yield* repeatedCursorError();
    visited.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: 100,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    for (const turn of page.data) {
      if (seen.has(turn.id)) return yield* changed("Codex returned a repeated history turn.");
      seen.add(turn.id);
      if (turn.status === "inProgress") {
        return yield* changed(
          "A Codex turn is still running. Wait for it to finish before retrying.",
        );
      }
      if (turn.id === keptTurnId) return oldestRevertedTurnId;
      const encodedId = encodeURIComponent(turn.id);
      if (!permittedEncodedTurnIds.has(encodedId)) {
        if (keptTurnId !== null) {
          return yield* changed("Codex has a newer turn that was not confirmed for this rewind.");
        }
        // An unanchored checkpoint can retain any preceding imported history.
        unexpectedTurn = true;
        continue;
      }
      if (unexpectedTurn) {
        return yield* changed("Codex has a newer turn that was not confirmed for this rewind.");
      }
      oldestRevertedTurnId = turn.id;
      if (keptTurnId === null && missing.delete(encodedId) && missing.size === 0) {
        return oldestRevertedTurnId;
      }
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null) break;
  }

  if (keptTurnId !== null) {
    return yield* changed("The checkpoint turn is no longer in the Codex conversation.");
  }
  // An empty conversation proves a completed initial rewind. A remaining prefix
  // without any verified boundary could instead consist of new, unconfirmed turns.
  if (seen.size === 0) return oldestRevertedTurnId;
  return yield* changed("The initial rewind boundary could not be verified in Codex.");
});

/** The caller holds Codex's writer lock. Inspect the whole suffix before the first revert RPC. */
export const revertCodexThreadAtCheckpoint = Effect.fn("revertCodexThreadAtCheckpoint")(function* <
  E = never,
  R = never,
>(
  client: CodexRevertClient,
  threadId: string,
  keptTurnId: string | null,
  permittedEncodedTurnIds: ReadonlySet<string>,
  stopSubagents?: Effect.Effect<boolean, E, R>,
) {
  const findBoundary = findCodexRevertBoundary(
    client,
    threadId,
    keptTurnId,
    permittedEncodedTurnIds,
  );
  const boundary = yield* findBoundary;
  // Only stop child work after verifying the rewind. Recheck if interruption could change history.
  const stoppedSubagents = stopSubagents === undefined ? false : yield* stopSubagents;
  const beforeTurnId = stoppedSubagents ? yield* findBoundary : boundary;
  return beforeTurnId === undefined
    ? yield* client.request("thread/read", { threadId, includeTurns: false })
    : yield* client.request("thread/revert", { threadId, beforeTurnId });
});
