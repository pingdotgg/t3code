import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  InboxError,
  InboxListResult,
  type InboxDoneInput,
  type InboxListInput,
  type InboxOutboxAction,
  type InboxPatchInput,
  type InboxRepositoriesResult,
} from "@t3tools/contracts/inbox";
import { type PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cache from "effect/Cache";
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
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import * as InboxOutbox from "./InboxOutbox.ts";

export class SourceControlInbox extends Context.Service<
  SourceControlInbox,
  {
    readonly list: (input: InboxListInput) => Effect.Effect<InboxListResult, InboxError>;
    readonly watch: (input: InboxListInput) => Stream.Stream<InboxListResult, InboxError>;
    readonly done: (input: InboxDoneInput) => Effect.Effect<void, InboxError>;
    readonly open: (input: {
      readonly expectedAccountId: string;
    }) => Effect.Effect<ProjectId, InboxError>;
    readonly patch: (input: InboxPatchInput) => Effect.Effect<PullRequestDiffResult, InboxError>;
    readonly repositories: () => Effect.Effect<InboxRepositoriesResult, InboxError>;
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
  readonly mentionTeams: string;
}> {}
class CredentialKey extends Data.Class<{
  readonly accountId: string;
  readonly credentialFingerprint: string;
}> {}
const encodePage = Schema.encodeEffect(Schema.fromJsonString(InboxListResult));
const encodeKeys = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        repository: Schema.String,
        number: Schema.Number,
        threadId: Schema.NullOr(Schema.String),
      }),
    ),
  ),
);
const retryable = (reason: InboxError["reason"] | undefined) =>
  reason === "failed" || reason === "rate-limited";

function backoffSeconds(failures: number) {
  return failures ? Math.min(900, 30 * 2 ** failures) : 0;
}

function itemKey(item: {
  readonly repository: string;
  readonly number: number;
  readonly threadId: string | null;
}) {
  return item.number === 0
    ? "thread/" + item.threadId
    : item.repository.toLowerCase() + "/" + item.number;
}

function retainMissing(fresh: InboxListResult, saved: InboxListResult | undefined) {
  if (!fresh.partial || !saved) return fresh;
  const keys = new Set(fresh.entries.map(itemKey));
  const retained = saved.entries.filter(
    (item) =>
      retryable(item.threadId ? fresh.partial?.notifications : fresh.partial?.authored) &&
      !keys.has(itemKey(item)),
  );
  return {
    ...fresh,
    entries: [...fresh.entries, ...retained],
    hasMore: fresh.hasMore || saved.hasMore,
    ...(retryable(fresh.partial.notifications) &&
      saved.notificationsHaveMore && { notificationsHaveMore: true }),
  };
}

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const sql = yield* SqlClient.SqlClient;
  const wake = yield* PubSub.sliding<string>(1);
  const getInbox = Effect.fn("SourceControlInbox.getInbox")(function* () {
    const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
    if (!driver?.inbox) return yield* new InboxError({ reason: "unavailable" });
    return driver.inbox;
  });

  const forgetPages = (credential: string) =>
    sql`DELETE FROM github_inbox_pages WHERE credential_scope = ${credential}`.pipe(
      Effect.mapError(storageError),
    );

  const resolveIdentity = Effect.fn("SourceControlInbox.resolveIdentity")(function* (
    expected: {
      readonly accountId?: string;
      readonly credentialFingerprint?: string;
      readonly requireLive?: boolean;
    } = {},
  ) {
    const inbox = yield* getInbox();
    const identity = yield* inbox.getIdentity().pipe(Effect.result);
    if (Result.isSuccess(identity)) {
      const account = identity.success;
      if (
        (expected.accountId !== undefined && account.accountId !== expected.accountId) ||
        (expected.credentialFingerprint !== undefined &&
          account.credentialFingerprint !== expected.credentialFingerprint)
      ) {
        return yield* new InboxError({ reason: "account-changed" });
      }
      return { inbox, account, stale: undefined };
    }
    if (identity.failure.reason === "denied" || identity.failure.reason === "unavailable") {
      const credential = yield* inbox.getCredentialFingerprint().pipe(Effect.option);
      if (Option.isSome(credential)) yield* forgetPages(credential.value);
    }
    if (expected.requireLive || !retryable(identity.failure.reason)) return yield* identity.failure;
    // A restart loses the verified identity cache. Only this exact credential may reuse its saved pages.
    const credentialFingerprint = yield* inbox.getCredentialFingerprint();
    if (
      expected.credentialFingerprint !== undefined &&
      credentialFingerprint !== expected.credentialFingerprint
    ) {
      return yield* new InboxError({ reason: "account-changed" });
    }
    const [row] = yield* sql<{ account_id: string; payload: string }>`
      SELECT account_id,payload FROM github_inbox_pages
      WHERE credential_scope = ${credentialFingerprint} ORDER BY synced_at DESC LIMIT 1
    `.pipe(Effect.mapError(storageError));
    if (!row) return yield* identity.failure;
    if (expected.accountId !== undefined && row.account_id !== expected.accountId) {
      return yield* new InboxError({ reason: "account-changed" });
    }
    const saved = Option.getOrUndefined(decodePage(row.payload));
    if (saved?.accountId !== row.account_id) return yield* identity.failure;
    return {
      inbox,
      account: { accountId: row.account_id, viewer: saved.viewer, credentialFingerprint },
      stale: identity.failure,
    };
  });

  const changed = Effect.fn("SourceControlInbox.changed")(function* (
    accountId: string,
    completed?: InboxDoneInput,
  ) {
    if (completed?.repository && completed.number !== undefined && completed.updatedAt) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO github_inbox_done
        (account_id, thread_id, repository, number, updated_at, completed_at)
        VALUES (${accountId}, ${completed.threadId}, ${completed.repository.toLowerCase()},
          ${completed.number}, ${completed.updatedAt}, ${now})
        ON CONFLICT(account_id,thread_id) DO UPDATE SET
          repository=excluded.repository,number=excluded.number,
          updated_at=excluded.updated_at, completed_at=excluded.completed_at
          WHERE julianday(excluded.updated_at) > julianday(github_inbox_done.updated_at)`.pipe(
        Effect.mapError(storageError),
      );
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

  // Shared across filters, pages, and socket lifetimes. A different credential has its own quota.
  const cooldowns = yield* Cache.make({
    capacity: 8,
    lookup: (_key: CredentialKey) =>
      Effect.sync(() => ({
        gate: Semaphore.makeUnsafe(1),
        retryAt: 0,
        failures: 0,
      })),
  });

  const readPage = Effect.fn("SourceControlInbox.readPage")(function* (
    input: InboxListInput,
    identity: Effect.Success<ReturnType<typeof resolveIdentity>>,
    watching: boolean,
    cooldown: { retryAt: number; failures: number },
  ) {
    const { inbox, account } = identity;
    const stale =
      cooldown.retryAt > (yield* Clock.currentTimeMillis)
        ? new InboxError({ reason: "rate-limited", retryAt: cooldown.retryAt })
        : identity.stale;
    const { accountId, credentialFingerprint } = account;
    const fetched = stale
      ? Result.fail(stale)
      : yield* inbox.list(input, credentialFingerprint).pipe(Effect.result);
    if (Result.isFailure(fetched)) {
      if (fetched.failure.reason === "denied" || fetched.failure.reason === "unavailable") {
        yield* forgetPages(credentialFingerprint);
      }
      if (!retryable(fetched.failure.reason)) return yield* fetched.failure;
      const saved = yield* savedPage(accountId, credentialFingerprint, input);
      const { reason } = fetched.failure;
      if (reason === "rate-limited") {
        const now = yield* Clock.currentTimeMillis;
        if (cooldown.retryAt <= now) {
          cooldown.failures++;
          cooldown.retryAt =
            now + 1000 * Math.max(saved?.pollAfterSeconds ?? 60, backoffSeconds(cooldown.failures));
        }
        cooldown.retryAt = Math.max(cooldown.retryAt, fetched.failure.retryAt ?? 0);
      }
      const pause = reason === "rate-limited" ? { retryAt: cooldown.retryAt } : {};
      if (saved) return { ...saved, stale: reason, ...pause };
      if (!watching)
        return yield* reason === "rate-limited"
          ? new InboxError({ reason, ...pause, cause: fetched.failure })
          : fetched.failure;
      return {
        accountId,
        viewer: account.viewer,
        entries: [],
        projectId: null,
        hasMore: false,
        stale: reason,
        ...pause,
        partial: { notifications: reason },
      };
    }
    if (fetched.success.accountId !== accountId)
      return yield* new InboxError({ reason: "account-changed" });
    cooldown.retryAt = 0;
    cooldown.failures = 0;
    const result = { ...fetched.success, projectId: null };
    if (result.partial) {
      if (
        Object.values(result.partial).some(
          (reason) => reason === "denied" || reason === "unavailable",
        )
      ) {
        yield* forgetPages(credentialFingerprint);
        return result;
      }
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

  const read = Effect.fn("SourceControlInbox.read")(function* (
    input: InboxListInput,
    identity: Effect.Success<ReturnType<typeof resolveIdentity>>,
    watching = false,
  ) {
    const { accountId, credentialFingerprint } = identity.account;
    const cooldown = yield* Cache.get(
      cooldowns,
      new CredentialKey({ accountId, credentialFingerprint }),
    );
    return yield* cooldown.gate.withPermit(readPage(input, identity, watching, cooldown));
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
    const outbox = yield* queue.list(result.accountId);
    const receipts = yield* sql<{
      repository: string;
      number: number;
      thread_id: string;
      updated_at: string;
    }>`
      WITH visible AS (
        SELECT lower(json_extract(value,'$.repository')) AS repository,
               json_extract(value,'$.number') AS number,json_extract(value,'$.threadId') AS thread_id
        FROM json_each(${yield* encodeKeys(result.entries).pipe(Effect.mapError(storageError))})
      )
      SELECT repository,number,thread_id,updated_at FROM github_inbox_done
      WHERE account_id=${result.accountId} AND (repository,number) IN (
        SELECT repository,number FROM visible WHERE number > 0
      )
      UNION ALL
      SELECT repository,number,thread_id,updated_at FROM github_inbox_done
      WHERE account_id=${result.accountId} AND thread_id IN (
        SELECT thread_id FROM visible WHERE number = 0
      )`.pipe(Effect.mapError(storageError));
    const done = new Map<string, string>();
    for (const row of receipts) {
      const key = itemKey({ ...row, threadId: row.thread_id });
      const prior = done.get(key);
      if (!prior || Date.parse(row.updated_at) > Date.parse(prior)) done.set(key, row.updated_at);
    }
    const pending = new Map<string, number>();
    for (const entry of outbox) {
      if (entry.repository && entry.number !== undefined) {
        pending.set(
          itemKey({ repository: entry.repository, number: entry.number, threadId: entry.threadId }),
          Date.parse(entry.updatedAt),
        );
      }
    }
    const entries = result.entries.flatMap((entry) => {
      const key = itemKey(entry);
      const doneAt = done.get(key);
      const updated = Date.parse(entry.updatedAt);
      if ((doneAt && Date.parse(doneAt) >= updated) || (pending.get(key) ?? 0) >= updated)
        return [];
      const projectId = byRepository.get("github.com/" + entry.repository.toLowerCase());
      return [{ ...entry, ...(doneAt && { doneAt }), ...(projectId && { projectId }) }];
    });
    let projectId = byRepository.values().next().value;
    if (!projectId && shells.length) {
      const scratch = Option.getOrUndefined(yield* folders.scratchRoot);
      projectId = (shells.find((shell) => shell.workspaceRoot === scratch) ?? shells[0])?.id;
    }
    return {
      ...result,
      entries,
      projectId: projectId ?? null,
      ...(page === 1 && { outbox }),
    };
  });

  const list = Effect.fn("SourceControlInbox.list")(function* (input: InboxListInput) {
    return yield* present(yield* read(input, yield* resolveIdentity()), input.page ?? 1);
  });

  // Every mounted page has one scheduler across all sockets. RcMap drops it when the last reader leaves.
  const watches = yield* RcMap.make({
    lookup: Effect.fn("SourceControlInbox.subscribe")(function* ({
      accountId,
      credentialFingerprint,
      page,
      ownIssues,
      ownPullRequests,
      mentionTeams,
    }: PageKey) {
      const input = {
        page,
        ownIssues,
        ownPullRequests,
        ...(mentionTeams && { mentionTeams: mentionTeams.split(",") }),
      };
      const updates = yield* PubSub.subscribe(wake);
      let current: InboxListResult | undefined;
      let due = 0;
      let failures = 0;
      const next = Effect.fn("SourceControlInbox.sync")(function* () {
        const wait = due - (yield* Clock.currentTimeMillis);
        if (wait > 0) yield* PubSub.take(updates).pipe(Effect.timeoutOption(wait));
        if (!current || (yield* Clock.currentTimeMillis) >= due) {
          current = yield* read(
            input,
            yield* resolveIdentity({ accountId, credentialFingerprint }),
            true,
          );
          const now = yield* Clock.currentTimeMillis;
          const limited = Object.values(current.partial ?? {}).includes("rate-limited");
          const deferred = limited && current.retryAt !== undefined && current.retryAt > now;
          failures = current.stale || (current.partial && !deferred) ? failures + 1 : 0;
          // The newest page carries new notifications. Stagger historical refreshes to avoid a burst.
          const offset = (page - 1) % 60;
          const interval = Math.max(current.pollAfterSeconds ?? 60, page === 1 ? 0 : 300);
          due = now + 1000 * (Math.max(interval, backoffSeconds(failures)) + offset);
          if (current.stale === "rate-limited" && current.retryAt !== undefined) {
            due = current.retryAt + 1000 * offset;
            current = { ...current, retryAt: due };
          } else if (limited) {
            // A resource-specific pause must not prevent updates from the healthy sources.
            current = { ...current, retryAt: Math.max(current.retryAt ?? 0, due) };
          }
        } else {
          const { stale } = yield* resolveIdentity({ accountId, credentialFingerprint });
          if (stale) {
            if (stale.reason === "rate-limited") due = Math.max(due, stale.retryAt ?? 0);
            current = {
              ...current,
              stale: stale.reason,
              ...(stale.reason === "rate-limited" && { retryAt: due }),
            };
          }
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
          const { account } = yield* resolveIdentity();
          return yield* RcMap.get(
            watches,
            new PageKey({
              accountId: account.accountId,
              credentialFingerprint: account.credentialFingerprint,
              page: input.page ?? 1,
              ownIssues: input.ownIssues,
              ownPullRequests: input.ownPullRequests,
              mentionTeams: [...new Set(input.mentionTeams ?? [])].sort().join(","),
            }),
          );
        }),
      ),
    open: Effect.fn("SourceControlInbox.open")(function* (input) {
      yield* resolveIdentity({ accountId: input.expectedAccountId, requireLive: true });
      const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(storageError));
      return projectId;
    }),
    patch: Effect.fn("SourceControlInbox.patch")(function* (input) {
      const { inbox } = yield* resolveIdentity({
        accountId: input.expectedAccountId,
        requireLive: true,
      });
      if (!inbox.patch) return yield* new InboxError({ reason: "unavailable" });
      return yield* inbox.patch(input);
    }),
    done: Effect.fn("SourceControlInbox.done")(function* (input) {
      const { inbox } = yield* resolveIdentity({
        accountId: input.expectedAccountId,
        requireLive: input.updatedAt === undefined,
      });
      if (input.updatedAt === undefined) return yield* inbox.done(input);
      if (!input.repository || input.number === undefined)
        return yield* new InboxError({ reason: "failed" });
      yield* queue.done(input);
    }),
    repositories: Effect.fn("SourceControlInbox.repositories")(function* () {
      const { inbox } = yield* resolveIdentity({ requireLive: true });
      if (!inbox.repositories) return yield* new InboxError({ reason: "unavailable" });
      return yield* inbox.repositories();
    }),
    outbox: Effect.fn("SourceControlInbox.outbox")(function* (input) {
      yield* resolveIdentity({ accountId: input.expectedAccountId });
      if (input.action === "retry") yield* queue.retry(input);
      else yield* queue.discard(input);
    }),
  });
});

export const layer = Layer.effect(SourceControlInbox, make);
