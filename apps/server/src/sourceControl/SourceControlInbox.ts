import {
  InboxError,
  InboxListResult,
  type InboxDoneInput,
  type InboxListInput,
  type InboxOutboxAction,
  type ProjectId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import * as InboxOutbox from "./InboxOutbox.ts";

export class SourceControlInbox extends Context.Service<
  SourceControlInbox,
  {
    readonly list: (input: InboxListInput) => Effect.Effect<InboxListResult, InboxError>;
    readonly watch: (input: InboxListInput) => Stream.Stream<InboxListResult, InboxError>;
    readonly done: (input: InboxDoneInput) => Effect.Effect<void, InboxError>;
    readonly outbox: (input: InboxOutboxAction) => Effect.Effect<void, InboxError>;
  }
>()("t3/sourceControl/SourceControlInbox") {}

const decodePage = Schema.decodeUnknownOption(Schema.fromJsonString(InboxListResult));
const storageError = (cause: unknown) => new InboxError({ reason: "failed", cause });
const filters = (input: InboxListInput) =>
  Number(input.ownIssues) + 2 * Number(input.ownPullRequests);
class PageKey extends Data.Class<{
  readonly accountId: string;
  readonly credentialFingerprint: string;
  readonly page: number;
  readonly ownIssues: boolean;
  readonly ownPullRequests: boolean;
}> {}
const encodePage = Schema.encodeEffect(Schema.fromJsonString(InboxListResult));
const encodeKeys = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ repository: Schema.String, number: Schema.Number })),
  ),
);
const retryable = (reason: InboxError["reason"] | undefined) =>
  reason === "failed" || reason === "rate-limited";

function retainMissing(fresh: InboxListResult, saved: InboxListResult | undefined) {
  if (!fresh.partial || !saved) return fresh;
  const keys = new Set(
    fresh.entries.map((item) => item.repository.toLowerCase() + "/" + item.number),
  );
  const retained = saved.entries.filter(
    (item) =>
      retryable(item.threadId ? fresh.partial?.notifications : fresh.partial?.authored) &&
      !keys.has(item.repository.toLowerCase() + "/" + item.number),
  );
  return {
    ...fresh,
    entries: [...fresh.entries, ...retained],
    hasMore: fresh.hasMore || saved.hasMore,
  };
}

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const projects = yield* ProjectService.ProjectService;
  const sql = yield* SqlClient.SqlClient;
  const wake = yield* PubSub.sliding<string>(1);
  const getInbox = Effect.fn("SourceControlInbox.getInbox")(function* () {
    const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
    if (!driver?.inbox) return yield* new InboxError({ reason: "unavailable" });
    return driver.inbox;
  });

  const verify = Effect.fn("SourceControlInbox.verify")(function* (
    accountId: string,
    credentialFingerprint?: string,
  ) {
    const inbox = yield* getInbox();
    const account = yield* inbox.getIdentity();
    if (
      account.accountId !== accountId ||
      (credentialFingerprint !== undefined &&
        account.credentialFingerprint !== credentialFingerprint)
    )
      return yield* new InboxError({ reason: "account-changed" });
    return { inbox, account };
  });

  const changed = Effect.fn("SourceControlInbox.changed")(function* (
    accountId: string,
    completed?: InboxDoneInput,
  ) {
    if (completed?.repository && completed.number && completed.updatedAt) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO github_inbox_done
        (account_id, thread_id, repository, number, updated_at, completed_at)
        VALUES (${accountId}, ${completed.threadId}, ${completed.repository.toLowerCase()},
          ${completed.number}, ${completed.updatedAt}, ${now})
        ON CONFLICT(account_id,thread_id) DO UPDATE SET
          updated_at=excluded.updated_at, completed_at=excluded.completed_at
          WHERE julianday(excluded.updated_at) > julianday(github_inbox_done.updated_at)`.pipe(
        Effect.mapError(storageError),
      );
      yield* sql`DELETE FROM github_inbox_done WHERE rowid IN (
        SELECT rowid FROM github_inbox_done WHERE account_id = ${accountId}
        ORDER BY completed_at DESC LIMIT -1 OFFSET 5000
      )`.pipe(Effect.mapError(storageError));
    }
    yield* PubSub.publish(wake, accountId);
  });
  const queue = yield* InboxOutbox.make(
    (input) => getInbox().pipe(Effect.flatMap((inbox) => inbox.done(input))),
    changed,
  );

  const savedPage = Effect.fn("SourceControlInbox.savedPage")(function* (
    accountId: string,
    credentialFingerprint: string,
    input: InboxListInput,
  ) {
    const [row] = yield* sql<{ payload: string; synced_at: number }>`
      SELECT payload, synced_at FROM github_inbox_pages WHERE account_id = ${accountId}
        AND credential_scope = ${credentialFingerprint} AND filters = ${filters(input)} AND page = ${input.page ?? 1}
    `.pipe(Effect.mapError(storageError));
    if (!row) return undefined;
    const saved = Option.getOrUndefined(decodePage(row.payload));
    return saved?.accountId === accountId ? { ...saved, syncedAt: row.synced_at } : undefined;
  });

  const read = Effect.fn("SourceControlInbox.read")(function* (
    input: InboxListInput,
    accountId: string,
    credentialFingerprint: string,
    watching = false,
  ) {
    const { inbox, account } = yield* verify(accountId, credentialFingerprint);
    const fetched = yield* inbox.list(input, credentialFingerprint).pipe(Effect.result);
    if (Result.isFailure(fetched)) {
      if (!retryable(fetched.failure.reason)) return yield* fetched.failure;
      const saved = yield* savedPage(accountId, credentialFingerprint, input);
      if (saved) return { ...saved, stale: fetched.failure.reason };
      if (!watching) return yield* fetched.failure;
      return {
        accountId,
        viewer: account.viewer,
        entries: [],
        projectId: null,
        hasMore: false,
        stale: fetched.failure.reason,
        partial: { notifications: fetched.failure.reason },
      };
    }
    if (fetched.success.accountId !== accountId)
      return yield* new InboxError({ reason: "account-changed" });
    const result = { ...fetched.success, projectId: null };
    if (result.partial) {
      const saved = yield* savedPage(accountId, credentialFingerprint, input);
      return retainMissing({ ...result, ...(saved && { syncedAt: saved.syncedAt }) }, saved);
    }
    const now = yield* Clock.currentTimeMillis;
    const page = input.page ?? 1;
    yield* sql`INSERT INTO github_inbox_pages (account_id, credential_scope, filters, page, synced_at, payload)
      VALUES (${accountId}, ${credentialFingerprint}, ${filters(input)}, ${page}, ${now}, ${yield* encodePage(result).pipe(Effect.mapError(storageError))})
      ON CONFLICT(account_id, filters, page) DO UPDATE SET
        credential_scope=excluded.credential_scope,synced_at=excluded.synced_at, payload=excluded.payload`.pipe(
      Effect.mapError(storageError),
    );
    if (!result.hasMore) {
      yield* sql`DELETE FROM github_inbox_pages WHERE account_id=${accountId}
        AND filters=${filters(input)} AND page > ${page}`.pipe(Effect.mapError(storageError));
    }
    return { ...result, syncedAt: now };
  });

  const present = Effect.fn("SourceControlInbox.present")(function* (
    result: InboxListResult,
    page: number,
  ) {
    const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    const byRepository = new Map<string, ProjectId>();
    for (const shell of shells) {
      const key = shell.repositoryIdentity?.canonicalKey.toLowerCase();
      if (key?.startsWith("github.com/") && !byRepository.has(key)) byRepository.set(key, shell.id);
    }
    const receipts = yield* sql<{ repository: string; number: number; updated_at: string }>`
      SELECT repository,number,updated_at FROM github_inbox_done
      WHERE account_id=${result.accountId} AND (repository,number) IN (
        SELECT lower(json_extract(value,'$.repository')),json_extract(value,'$.number')
        FROM json_each(${yield* encodeKeys(result.entries).pipe(Effect.mapError(storageError))})
      )`.pipe(Effect.mapError(storageError));
    const done = new Map(
      receipts.map((row) => [row.repository + "/" + row.number, Date.parse(row.updated_at)]),
    );
    const entries = result.entries.flatMap((entry) => {
      const repository = entry.repository.toLowerCase();
      if ((done.get(repository + "/" + entry.number) ?? 0) >= Date.parse(entry.updatedAt))
        return [];
      const projectId = byRepository.get("github.com/" + repository);
      return [projectId === undefined ? entry : { ...entry, projectId }];
    });
    return {
      ...result,
      entries,
      projectId: byRepository.values().next().value ?? null,
      ...(page === 1 && { outbox: yield* queue.list(result.accountId) }),
    };
  });

  const list = Effect.fn("SourceControlInbox.list")(function* (input: InboxListInput) {
    const account = yield* (yield* getInbox()).getIdentity();
    return yield* present(
      yield* read(input, account.accountId, account.credentialFingerprint),
      input.page ?? 1,
    );
  });

  // Every mounted page has one scheduler across all sockets. RcMap drops it when the last reader leaves.
  const watches = yield* RcMap.make({
    lookup: Effect.fn("SourceControlInbox.subscribe")(function* ({
      accountId,
      credentialFingerprint,
      page,
      ownIssues,
      ownPullRequests,
    }: PageKey) {
      const input = { page, ownIssues, ownPullRequests };
      const updates = yield* PubSub.subscribe(wake);
      let current: InboxListResult | undefined;
      let due = 0;
      let failures = 0;
      const next = Effect.fn("SourceControlInbox.sync")(function* () {
        const wait = due - (yield* Clock.currentTimeMillis);
        if (wait > 0) yield* PubSub.take(updates).pipe(Effect.timeoutOption(wait));
        if (!current || (yield* Clock.currentTimeMillis) >= due) {
          current = yield* read(input, accountId, credentialFingerprint, true);
          failures = current.stale || current.partial ? failures + 1 : 0;
          const backoff = failures ? Math.min(900, 30 * 2 ** failures) : 0;
          due =
            (yield* Clock.currentTimeMillis) +
            1000 * Math.max(current.pollAfterSeconds ?? 60, backoff);
        } else {
          yield* verify(accountId, credentialFingerprint);
        }
        return yield* present(current, page);
      });
      return yield* Stream.fromEffectRepeat(next()).pipe(
        // Only the first page drives the last-sync indicator.
        Stream.changesWith((before, after) =>
          Equal.equals(
            page === 1
              ? before
              : { ...before, syncedAt: after.syncedAt, pollAfterSeconds: after.pollAfterSeconds },
            after,
          ),
        ),
        Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
      );
    }),
  });

  return SourceControlInbox.of({
    list,
    watch: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const account = yield* (yield* getInbox()).getIdentity();
          return yield* RcMap.get(
            watches,
            new PageKey({
              accountId: account.accountId,
              credentialFingerprint: account.credentialFingerprint,
              page: input.page ?? 1,
              ownIssues: input.ownIssues,
              ownPullRequests: input.ownPullRequests,
            }),
          );
        }),
      ),
    done: Effect.fn("SourceControlInbox.done")(function* (input) {
      const { inbox } = yield* verify(input.expectedAccountId);
      if (!input.updatedAt) return yield* inbox.done(input);
      if (!input.repository || !input.number) return yield* new InboxError({ reason: "failed" });
      yield* queue.done(input);
    }),
    outbox: Effect.fn("SourceControlInbox.outbox")(function* (input) {
      yield* verify(input.expectedAccountId);
      if (input.action === "retry") yield* queue.retry(input);
      else yield* queue.discard(input);
    }),
  });
});

export const layer = Layer.effect(SourceControlInbox, make);
