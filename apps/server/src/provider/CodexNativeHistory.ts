import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import type { makeCodexAppServerHelper } from "./CodexProvider.ts";

type HistoryClient = Pick<CodexClient.CodexAppServerClient["Service"], "request">;
type NativeTurn =
  | CodexSchema.V2ThreadTurnsListResponse__Turn
  | CodexSchema.V2ThreadReadResponse__Turn;
type NativeItem = NativeTurn["items"][number] | CodexSchema.V2ThreadItemsListResponse__ThreadItem;

const PAGE_SIZE = 25;
const METADATA_PAGE_SIZE = 100;
const ITEM_PAGE_SIZE = 100;
const isRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

function visibleMessage(
  item: NativeItem,
): ProviderAdapter.NativeHistoryTurn["messages"][number] | undefined {
  if (item.type === "userMessage") {
    const text = item.content
      .flatMap((content) => (content.type === "text" ? [content.text] : []))
      .join("\n");
    return text.trim() === "" ? undefined : { id: item.id, role: "user", text };
  }
  if (item.type === "agentMessage" && item.text.trim() !== "") {
    return { id: item.id, role: "assistant", text: item.text };
  }
  return undefined;
}

function conversationTurn(
  turn: NativeTurn,
  messages = turn.items.map(visibleMessage).filter((message) => message !== undefined),
): ProviderAdapter.NativeHistoryTurn {
  return {
    id: turn.id,
    startedAt: turn.startedAt ?? null,
    completedAt: turn.completedAt ?? null,
    messages,
  };
}

const headOf = (updatedAt: number, turns: ReadonlyArray<NativeTurn>) =>
  JSON.stringify([
    updatedAt,
    turns.slice(0, PAGE_SIZE).map(({ id, status, completedAt }) => [id, status, completedAt]),
  ]);

const prefixBytes = (turns: ReadonlyArray<NativeTurn>) =>
  new TextEncoder().encode(
    JSON.stringify(
      turns.map(({ id, status, startedAt, completedAt }) => [
        id,
        status,
        startedAt ?? null,
        completedAt ?? null,
      ]),
    ),
  );

const completedPrefix = Effect.fnUntraced(function* (turns: ReadonlyArray<NativeTurn>) {
  // An unfinished tail can acquire its final status and messages between reads.
  const length = turns.findLastIndex((turn) => turn.status === "completed") + 1;
  const digest = yield* Digest.Digest;
  return {
    length,
    fingerprint: yield* digest.digestHex(Digest.sha256, prefixBytes(turns.slice(0, length))),
  };
});

const invalidHistory = (message: string) =>
  CodexErrors.CodexAppServerRequestError.internalError(message, undefined, {
    method: "thread/turns/list",
    operation: "decode-payload",
  });

const withReadTimeout = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(invalidHistory("Codex did not answer a history request.")),
    }),
  );

const readTurnMessages = Effect.fn("readCodexNativeHistory.readTurnMessages")(function* (
  client: HistoryClient,
  threadId: string,
  turn: NativeTurn,
) {
  const messages: Array<ProviderAdapter.NativeHistoryTurn["messages"][number]> = [];
  const seenCursors = new Set<string | null>();
  const seenItems = new Set<string>();
  let cursor: string | null = null;
  do {
    if (seenCursors.has(cursor)) {
      return yield* invalidHistory("Codex item pagination repeated a cursor.");
    }
    seenCursors.add(cursor);
    const page: CodexSchema.V2ThreadItemsListResponse = yield* withReadTimeout(
      client.request("thread/items/list", {
        threadId,
        turnId: turn.id,
        cursor,
        sortDirection: "asc",
        limit: ITEM_PAGE_SIZE,
      }),
    );
    for (const entry of page.data) {
      if (entry.turnId !== turn.id || seenItems.has(entry.item.id)) {
        return yield* invalidHistory(
          "Codex returned duplicate items or items for a different turn.",
        );
      }
      seenItems.add(entry.item.id);
      const message = visibleMessage(entry.item);
      if (message !== undefined) messages.push(message);
    }
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return conversationTurn(turn, messages);
});

export const readCodexNativeHistory = Effect.fn("readCodexNativeHistory")(function* (
  client: HistoryClient,
  threadId: string,
  previousHead: string | undefined,
  previousPrefix?: ProviderAdapter.NativeHistoryPrefix,
) {
  const { thread } = yield* withReadTimeout(
    client.request("thread/read", { threadId, includeTurns: false }),
  );
  if (thread.id !== threadId) return yield* invalidHistory("Codex returned a different thread.");
  const readHead = withReadTimeout(
    client.request("thread/turns/list", {
      threadId,
      limit: PAGE_SIZE,
      sortDirection: "desc",
      itemsView: "notLoaded",
    }),
  );
  const headPage = yield* readHead.pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) =>
        thread.historyMode !== "paginated" && isRequestError(cause) && cause.code === -32601,
      () => Effect.succeedNone,
    ),
  );
  if (Option.isNone(headPage)) {
    const response = yield* withReadTimeout(
      client.request("thread/read", { threadId, includeTurns: true }),
    );
    if (response.thread.id !== threadId) {
      return yield* invalidHistory("Codex returned a different thread.");
    }
    const turns = response.thread.turns;
    const head = headOf(response.thread.updatedAt, turns.slice(-PAGE_SIZE).reverse());
    if (head === previousHead) return null;
    return {
      head,
      turnIds: turns.map(({ id }) => id),
      completedTurns: turns
        .filter((turn) => turn.status === "completed")
        .map((turn) => conversationTurn(turn)),
    };
  }

  const firstPage = headPage.value;
  const head = headOf(thread.updatedAt, firstPage.data);
  if (head === previousHead) return null;
  const readTurns = Effect.fnUntraced(function* (itemsView: "notLoaded" | "full") {
    const seenCursors = new Set<string | null>();
    const seenTurns = new Set<string>();
    const turns: Array<NativeTurn> = [];
    const completedTurns: Array<ProviderAdapter.NativeHistoryTurn> = [];
    let cursor: string | null = null;
    do {
      if (seenCursors.has(cursor)) {
        return yield* invalidHistory("Codex history pagination repeated a cursor.");
      }
      seenCursors.add(cursor);
      const page: CodexSchema.V2ThreadTurnsListResponse =
        cursor === null && itemsView === "notLoaded"
          ? firstPage
          : yield* withReadTimeout(
              client.request("thread/turns/list", {
                threadId,
                cursor,
                limit: itemsView === "notLoaded" ? METADATA_PAGE_SIZE : PAGE_SIZE,
                sortDirection: "desc",
                itemsView,
              }),
            );
      if (cursor === null && headOf(thread.updatedAt, page.data) !== head) {
        return yield* invalidHistory("Codex history changed while being read.");
      }
      for (const turn of page.data) {
        if (
          seenTurns.has(turn.id) ||
          (itemsView === "full" &&
            turn.status === "completed" &&
            turn.itemsView != null &&
            turn.itemsView !== "full")
        ) {
          return yield* invalidHistory(
            "Codex returned duplicate turns or omitted completed turn items.",
          );
        }
        seenTurns.add(turn.id);
        if (itemsView === "full" && turn.status === "completed") {
          completedTurns.push(conversationTurn(turn));
        }
        turns.push({ ...turn, items: [] });
      }
      cursor = page.nextCursor ?? null;
    } while (cursor !== null);
    return {
      turns: turns.reverse(),
      completedTurns: completedTurns.reverse(),
      multiplePages: seenCursors.size > 1,
    };
  });
  const verifyHead = Effect.fnUntraced(function* () {
    const latestPage = yield* readHead;
    if (headOf(thread.updatedAt, latestPage.data) !== head) {
      return yield* invalidHistory("Codex history changed while being read.");
    }
  });
  if (thread.historyMode === "paginated" && previousPrefix !== undefined) {
    const digest = yield* Digest.Digest;
    const { turns } = yield* readTurns("notLoaded");
    if (turns.length >= previousPrefix.length) {
      const previous = yield* digest.digestHex(
        Digest.sha256,
        prefixBytes(turns.slice(0, previousPrefix.length)),
      );
      if (previous === previousPrefix.fingerprint) {
        const recent = turns
          .slice(previousPrefix.length)
          .filter((turn) => turn.status === "completed");
        const completedTurns = yield* Effect.forEach(recent, (turn) =>
          readTurnMessages(client, threadId, turn),
        ).pipe(
          Effect.asSome,
          Effect.catchIf(
            (cause) => isRequestError(cause) && cause.code === -32601,
            () => Effect.succeedNone,
          ),
        );
        if (Option.isSome(completedTurns)) {
          yield* verifyHead();
          return {
            head,
            turnIds: turns.map(({ id }) => id),
            completedTurns: completedTurns.value,
            completeInventory: true as const,
            prefix: yield* completedPrefix(turns),
            reusedPrefix: true as const,
          };
        }
      }
    }
  }

  const { turns, completedTurns, multiplePages } = yield* readTurns("full");
  if (multiplePages) yield* verifyHead();
  const prefix = thread.historyMode === "paginated" ? yield* completedPrefix(turns) : undefined;
  return {
    head,
    turnIds: turns.map(({ id }) => id),
    completedTurns,
    completeInventory: true as const,
    ...(prefix === undefined ? {} : { prefix }),
  };
});

type ReadNativeHistory = NonNullable<
  ProviderAdapter.ProviderAdapterV2["Service"]["readNativeHistory"]
>;

/** Managed and unmanaged Codex share this reader; only how they resolve a launch differs. */
export const makeCodexNativeHistoryReader = Effect.fn("makeCodexNativeHistoryReader")(function* <
  E,
  V,
>(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly helper: Effect.Success<ReturnType<typeof makeCodexAppServerHelper>>;
  readonly withAccess?: ProviderAuthController["withAccess"];
  readonly launch: Effect.Effect<
    {
      readonly binaryPath: string;
      readonly homePath?: string | undefined;
      readonly launchArgs?: string | undefined;
      readonly environment: NodeJS.ProcessEnv;
      readonly extendEnv?: boolean;
      readonly verify?: Effect.Effect<void, V>;
    },
    E,
    Scope.Scope
  >;
}) {
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const read: ReadNativeHistory = Effect.fn("CodexNativeHistory.read")(function* ({
    providerThread,
    previousHead,
    previousPrefix,
  }) {
    const native = providerThread.nativeThreadRef;
    if (
      !input.enabled ||
      providerThread.driver !== input.driver ||
      providerThread.providerInstanceId !== input.instanceId ||
      native?.driver !== input.driver ||
      native.strength !== "strong" ||
      !native.nativeId
    )
      return null;
    const nativeThreadId = native.nativeId;
    const history = input.launch.pipe(
      Effect.flatMap(({ verify, ...launch }) =>
        input.helper
          .withClient({ ...launch, acquireTimeout: "20 seconds" }, (client) =>
            readCodexNativeHistory(client, nativeThreadId, previousHead, previousPrefix).pipe(
              Effect.provideService(Digest.Digest, digest),
            ),
          )
          .pipe(Effect.tap(() => verify ?? Effect.void)),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return yield* (input.withAccess?.(history) ?? history).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
            driver: input.driver,
            providerThreadId: providerThread.id,
            cause,
          }),
      ),
    );
  });
  return read;
});
