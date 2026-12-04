import { assert, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Effect from "effect/Effect";

import {
  revertCodexThread,
  CodexRevertHistoryChangedError,
  revertCodexThreadAtCheckpoint,
} from "./CodexThreadRevert.ts";

const page = (
  id: number,
  cursor: string | null,
  limit: number,
  turns: string[],
  nextCursor: string | null,
  itemsView = "summary",
  active?: string,
) => [
  {
    type: "expect_outbound" as const,
    frame: {
      id,
      method: "thread/turns/list",
      params: {
        threadId: "thread",
        cursor,
        limit,
        sortDirection: "desc",
        itemsView,
      },
    },
  },
  {
    type: "emit_inbound" as const,
    frame: {
      id,
      result: {
        data: turns.map((id) => ({
          id,
          items: [],
          status: id === active ? "inProgress" : "completed",
          error: null,
        })),
        nextCursor,
      },
    },
  },
];

it.effect("finds the revert boundary across pages of newest-first turns", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThread(client, "thread", 3).pipe(Effect.flip);
    assert.equal(result.message, "boundary reached");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-pages",
        entries: [
          ...page(1, null, 3, ["newest", "middle"], "older"),
          ...page(2, "older", 1, ["boundary"], null),
          {
            type: "expect_outbound",
            frame: {
              id: 3,
              method: "thread/revert",
              params: { threadId: "thread", beforeTurnId: "boundary" },
            },
          },
          {
            type: "emit_inbound",
            frame: { id: 3, error: { code: -32603, message: "boundary reached" } },
          },
        ],
      }),
    ),
  ),
);

it.effect("rejects repeated cursors instead of looping or reverting incomplete history", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThread(client, "thread", 3).pipe(Effect.flip);
    assert.equal(result.message, "Thread history pagination repeated a cursor.");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-loop",
        entries: [...page(1, null, 3, ["newest"], "again"), ...page(2, "again", 2, [], "again")],
      }),
    ),
  ),
);

it.effect("reverts from the turn just newer than the kept turn across pages", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThreadAtCheckpoint(
      client,
      "thread",
      "kept",
      new Set(["newest", "unrecorded"]),
    ).pipe(Effect.flip);
    assert.equal(result.message, "boundary reached");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-after-turn-pages",
        entries: [
          ...page(1, null, 100, ["newest", "unrecorded"], "older", "notLoaded"),
          ...page(2, "older", 100, ["kept", "oldest"], null, "notLoaded"),
          {
            type: "expect_outbound",
            frame: {
              id: 3,
              method: "thread/revert",
              params: { threadId: "thread", beforeTurnId: "unrecorded" },
            },
          },
          {
            type: "emit_inbound",
            frame: { id: 3, error: { code: -32603, message: "boundary reached" } },
          },
        ],
      }),
    ),
  ),
);

it.effect("fails instead of reverting when the kept turn is not in the thread", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThreadAtCheckpoint(
      client,
      "thread",
      "kept",
      new Set(["newest", "older"]),
    ).pipe(Effect.flip);
    assert.equal(result.message, "The checkpoint turn is no longer in the Codex conversation.");
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-after-missing-turn",
        entries: page(1, null, 100, ["newest", "older"], null, "notLoaded"),
      }),
    ),
  ),
);

it.effect("rewinds from the oldest known turn across pages and rejects an ambiguous retry", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const rewind = revertCodexThreadAtCheckpoint(
      client,
      "thread",
      null,
      new Set(["first-t3", "second-t3"]),
    );
    assert.equal((yield* rewind.pipe(Effect.flip)).message, "reverted");
    assert.equal(
      (yield* rewind.pipe(Effect.flip)).message,
      "The initial rewind boundary could not be verified in Codex.",
    );
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-known-turns-pages",
        entries: [
          ...page(1, null, 100, ["second-t3"], "first", "notLoaded"),
          ...page(2, "first", 100, ["first-t3"], "prefix", "notLoaded"),
          {
            type: "expect_outbound",
            frame: {
              id: 3,
              method: "thread/revert",
              params: { threadId: "thread", beforeTurnId: "first-t3" },
            },
          },
          { type: "emit_inbound", frame: { id: 3, error: { code: -32603, message: "reverted" } } },
          ...page(4, null, 100, ["newer-kept"], "older-kept", "notLoaded"),
          ...page(5, "older-kept", 100, ["older-kept"], null, "notLoaded"),
        ],
      }),
    ),
  ),
);

it.effect.each([
  { label: "unconfirmed", kept: "kept", newer: ["unconfirmed"], active: undefined },
  { label: "in progress", kept: "kept", newer: ["approved"], active: "approved" },
  {
    label: "initial unconfirmed",
    kept: null,
    newer: ["unconfirmed", "approved"],
    active: undefined,
  },
])("does not truncate a $label suffix", ({ kept, newer, active }) =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    let stopped = false;
    const cause = yield* revertCodexThreadAtCheckpoint(
      client,
      "thread",
      kept,
      new Set(["approved"]),
      Effect.sync(() => {
        stopped = true;
        return true;
      }),
    ).pipe(Effect.flip);
    assert.instanceOf(cause, CodexRevertHistoryChangedError);
    assert.isFalse(stopped);
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-unconfirmed-suffix",
        entries: page(
          1,
          null,
          100,
          [...newer, ...(kept === null ? [] : [kept])],
          null,
          "notLoaded",
          active,
        ),
      }),
    ),
  ),
);

it.effect("rechecks for new Codex turns after stopping subagents", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* revertCodexThreadAtCheckpoint(
      client,
      "thread",
      "kept",
      new Set(["approved"]),
      Effect.succeed(true),
    ).pipe(Effect.flip);
    assert.instanceOf(result, CodexRevertHistoryChangedError);
  }).pipe(
    Effect.provide(
      CodexReplay.layerReplay({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "revert-history-changed-after-stopping-subagents",
        entries: [
          ...page(1, null, 100, ["approved", "kept"], null, "notLoaded"),
          ...page(2, null, 100, ["unconfirmed", "approved", "kept"], null, "notLoaded"),
        ],
      }),
    ),
  ),
);
