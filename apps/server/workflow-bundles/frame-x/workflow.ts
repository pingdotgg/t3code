import type * as Api from "../../src/workflows/api.ts";
import {
  ACCOUNT_ID,
  isoAfter,
  PREFIX,
  draftFor,
  emptyCursor,
  exclusion,
  leadOf,
  personKeys,
  postUrl,
  reviewBody,
  schemas,
  type Lead,
} from "./domain.ts";
import type { Reader } from "./reader.ts";

export function createWorkflows(api: typeof Api, reader: Reader) {
  const { Effect, Schema, Option, workflow, step, store, start, ask, subject, title, tags, stop } =
    api;
  const S = schemas(Schema);
  const leadAt = (id: string) => store.entry(`${PREFIX}lead/${id}`, S.Lead);
  const personAt = (key: string) => store.entry(`${PREFIX}${key}`, S.Person);
  const seenAt = (id: string) => store.entry(`${PREFIX}seen/${id}`, Schema.Boolean);
  const read = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: work,
      catch: (cause) => (cause instanceof Error ? cause.message : "Read failed; no post was sent."),
    });
  const review = workflow(
    "frame-x-lead",
    {
      version: 1,
      payload: Schema.Struct({ id: S.Id }),
      asks: { x_reply: "Frame Control drafts (posting disabled)" },
    },
    Effect.fn(function* ({ id }, run) {
      yield* tags(["frame-x", "posting-disabled"]);
      const saved = yield* step(
        "load",
        { returns: Schema.NullOr(S.Lead) },
        Effect.map(leadAt(id).get, (lead) => Option.getOrNull(lead)),
      );
      if (saved === null) return yield* stop("lead missing");
      const update = (change: (lead: Lead) => Lead) =>
        leadAt(id).update((current) => {
          if (Option.isNone(current)) throw new Error("Lead does not exist");
          const lead = current.value;
          return (lead.reviewRunId !== null && lead.reviewRunId !== run.id) ||
            lead.post.lane !== saved.post.lane
            ? lead
            : change(lead);
        });

      if (saved.reviewRunId !== null && saved.reviewRunId !== run.id)
        return yield* stop("already offered; review is immutable");
      yield* subject(postUrl(saved.post));
      yield* title(`Review @${saved.post.handle} — posting disabled`);
      const inputs = yield* step.try(
        "verify-sources-and-history",
        {
          returns: Schema.Struct({
            post: S.Post,
            sources: S.Sources,
            blockedIds: Schema.Array(S.Id),
            complete: Schema.Boolean,
            replied: Schema.Boolean,
            now: Schema.String,
          }),
        },
        read(async () => {
          const sources = await reader.sources();
          const blockedIds = await reader.blockedIds();
          const post = await reader.post(saved.post.id, saved.post.lane);
          const history = await reader.history(post);
          return { post, sources, blockedIds: [...blockedIds], ...history, now: reader.now() };
        }),
      );
      if (inputs.outcome === "failed") {
        yield* step(
          "blocked-read",
          { returns: Schema.Void },
          Effect.asVoid(update((lead) => ({ ...lead, status: "blocked", reason: inputs.reason }))),
        );
        return yield* stop("history or evidence unavailable; run frame-x-lead again after repair");
      }
      const { post, sources, blockedIds: resolvedRoots, complete, replied, now } = inputs.value;
      const blockedIds = yield* step(
        "remember-excluded-roots",
        { returns: Schema.Array(S.Id) },
        store.transaction(
          Effect.gen(function* () {
            for (const id of resolvedRoots)
              yield* store.entry(`${PREFIX}excluded-root/${id}`, Schema.Boolean).set(true);
            return (yield* store.entries(`${PREFIX}excluded-root/`, Schema.Boolean)).map((row) =>
              row.key.slice(`${PREFIX}excluded-root/`.length),
            );
          }),
        ),
      );
      const excluded = exclusion(post, blockedIds, now);
      const candidate = draftFor(post, sources);
      const reason =
        excluded ??
        (!complete
          ? "reply-history coverage incomplete"
          : replied
            ? "Alex already replied to this person"
            : typeof candidate === "string"
              ? candidate
              : null);
      if (reason !== null || typeof candidate === "string") {
        yield* step(
          "record-disposition",
          { returns: Schema.Void },
          Effect.asVoid(
            update((lead) => ({
              ...lead,
              post,
              status:
                reason === "source expired"
                  ? "expired"
                  : replied || reason === "excluded thread root"
                    ? "skipped"
                    : "blocked",
              reason: reason ?? "claim verification failed",
            })),
          ),
        );
        return yield* stop(reason ?? "claim verification failed");
      }
      const reserved = yield* step(
        "reserve-person-and-draft",
        { returns: Schema.Boolean },
        store.transaction(
          Effect.gen(function* () {
            const current = yield* leadAt(id).get;
            if (Option.isNone(current)) return false;
            if (
              (current.value.reviewRunId !== null && current.value.reviewRunId !== run.id) ||
              current.value.post.lane !== post.lane
            )
              return false;
            for (const key of personKeys(post.authorId, post.handle)) {
              const person = yield* personAt(key).get;
              if (Option.isSome(person) && person.value.leadId !== id) {
                yield* update((lead) => ({
                  ...lead,
                  status: "skipped",
                  reason: person.value.reason,
                }));
                return false;
              }
            }
            for (const key of personKeys(post.authorId, post.handle)) {
              yield* personAt(key).set({ leadId: id, reason: "already in an earlier batch" });
            }
            const expiresAt = isoAfter(post.createdAt, 72 * 60 * 60 * 1000);
            yield* update((lead) => ({
              ...lead,
              post,
              status: "awaiting_review",
              reason: "posting disabled",
              draft: candidate,
              reviewRunId: run.id,
              expiresAt,
            }));
            return true;
          }),
        ),
      );
      if (!reserved) return yield* stop("already offered or contacted");
      yield* title(`Review @${post.handle} — posting disabled`);
      const lead = {
        ...saved,
        post,
        draft: candidate,
        expiresAt: isoAfter(post.createdAt, 72 * 60 * 60 * 1000),
      };
      const remaining = Math.min(
        24 * 60 * 60 * 1000,
        Date.parse(post.createdAt) + 72 * 60 * 60 * 1000 - Date.parse(now),
      );
      const answer = yield* ask("review-v1", {
        kind: "x_reply",
        title: `@${post.handle}: ${candidate.feature} — posting disabled`,
        choices: ["Keep draft (no posting)", "Skip"],
        data: { body: reviewBody(lead, sources) },
        links: [
          { label: "Original post", url: postUrl(post) },
          { label: "Release notes", url: sources.releaseUrl },
        ],
        timeout: remaining,
      });
      yield* step(
        "record-review-only",
        { returns: Schema.Void },
        store.transaction(
          Effect.gen(function* () {
            let contacted = false;
            for (const key of personKeys(post.authorId, post.handle)) {
              const person = yield* personAt(key).get;
              if (Option.isSome(person) && person.value.leadId !== id) contacted = true;
            }
            yield* update((lead) => ({
              ...lead,
              status: contacted
                ? "skipped"
                : Option.isNone(answer) ||
                    Date.parse(reader.now()) >= Date.parse(lead.expiresAt ?? "")
                  ? "expired"
                  : answer.value.choice === "Skip"
                    ? "skipped"
                    : "reviewed",
              reason: contacted
                ? "Contact history changed during review; posting disabled"
                : "Posting disabled. This review grants no permission to send.",
            }));
          }),
        ),
      );

      return { postingEnabled: false };
    }),
  );

  const scan = workflow(
    "frame-x-scan",
    {
      version: 1,
      payload: Schema.Struct({ lane: Schema.Literals(["mentions", "outreach"]) }),
      concurrency: 1,
    },
    Effect.fn(function* ({ lane }, run) {
      yield* title(`Frame Control ${lane} inbox — posting disabled`);
      yield* tags(["frame-x", "posting-disabled"]);
      const historyAt = store.entry(`${PREFIX}cursor/alex-replies`, S.Cursor);
      let history = yield* step(
        "history-cursor",
        { returns: S.Cursor },
        Effect.map(historyAt.get, (cursor) => Option.getOrElse(cursor, emptyCursor)),
      );
      let historyComplete = false;
      for (let pageNumber = 0; pageNumber < 40; pageNumber++) {
        const before = history;
        const page = yield* step(
          `history-page-${pageNumber}`,
          { returns: S.HistoryPage },
          read(() => reader.contactPage(before)),
        );
        history = yield* step(
          `history-commit-${pageNumber}`,
          { returns: S.Cursor },
          store.transaction(
            Effect.gen(function* () {
              const receiptAt = store.entry(
                `${PREFIX}commit/${run.id}/history/${pageNumber}`,
                S.Cursor,
              );
              const receipt = yield* receiptAt.get;
              if (Option.isSome(receipt)) return receipt.value;
              const existing = Option.getOrElse(yield* historyAt.get, emptyCursor);
              if (existing.sinceId !== before.sinceId || existing.nextToken !== before.nextToken)
                throw new Error("Reply cursor changed");
              for (const reply of page.replies) {
                yield* store
                  .entry(`${PREFIX}reply/${reply.postId}`, Schema.String)
                  .set(reply.targetId);
                yield* personAt(`person/id/${reply.targetId}`).set({
                  leadId: null,
                  reason: "Alex already replied (with_replies timeline)",
                });
              }
              const newest =
                page.newestId === null
                  ? before.newestId
                  : before.newestId === null || BigInt(page.newestId) > BigInt(before.newestId)
                    ? page.newestId
                    : before.newestId;
              const next = {
                sinceId: page.nextToken === null ? (newest ?? before.sinceId) : before.sinceId,
                nextToken: page.nextToken,
                newestId: page.nextToken === null ? null : newest,
                startedAt: null,
              };
              yield* historyAt.set(next);
              yield* receiptAt.set(next);
              return next;
            }),
          ),
        );
        if (page.nextToken === null) {
          historyComplete = true;
          break;
        }
      }
      if (!historyComplete)
        throw new Error(
          "Reply timeline page budget reached; start another scan to continue before offering drafts",
        );
      const queries = yield* step(
        "discover-streams",
        { returns: Schema.Array(Schema.String) },
        read(async () => [...(await reader.streams(lane))]),
      );
      for (const [stream, query] of queries.entries()) {
        const cursorAt = store.entry(
          `${PREFIX}cursor/${lane}/${encodeURIComponent(query)}`,
          S.Cursor,
        );
        let cursor = yield* step(
          `cursor-${stream}`,
          { returns: S.Cursor },
          Effect.gen(function* () {
            const current = Option.getOrElse(yield* cursorAt.get, emptyCursor);
            return current.startedAt === null
              ? {
                  ...current,
                  startedAt: isoAfter(reader.now(), -72 * 60 * 60 * 1000),
                }
              : current;
          }),
        );
        let exhausted = false;
        for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
          const before = cursor;
          const page = yield* step(
            `page-${stream}-${pageNumber}`,
            { returns: S.Page },
            read(() => reader.page(lane, query, before)),
          );
          cursor = yield* step(
            `commit-${stream}-${pageNumber}`,
            { returns: S.Cursor },
            store.transaction(
              Effect.gen(function* () {
                const receiptAt = store.entry(
                  `${PREFIX}commit/${run.id}/stream/${stream}/${pageNumber}`,
                  S.Cursor,
                );
                const receipt = yield* receiptAt.get;
                if (Option.isSome(receipt)) return receipt.value;
                const existingCursor = Option.getOrElse(yield* cursorAt.get, emptyCursor);
                // The first read adds its lookback locally. Other cursor fields must still be current.
                if (
                  existingCursor.sinceId !== before.sinceId ||
                  existingCursor.nextToken !== before.nextToken
                )
                  throw new Error("Cursor changed; refusing stale page");
                let newest = before.newestId ?? before.sinceId;
                for (const post of page.posts) {
                  const existing = yield* leadAt(post.id).get;
                  const seen = yield* seenAt(post.id).get;
                  if (Option.isNone(existing) && Option.isNone(seen))
                    yield* leadAt(post.id).set(leadOf(post));
                  else if (
                    Option.isSome(existing) &&
                    existing.value.reviewRunId === null &&
                    existing.value.post.lane === "outreach" &&
                    post.lane === "mentions" &&
                    (existing.value.status === "blocked" || existing.value.status === "discovered")
                  ) {
                    yield* leadAt(post.id).set({
                      ...existing.value,
                      post,
                      status: "discovered",
                      reason: "promoted to inbound review",
                    });
                  }
                  if (newest === null || BigInt(post.id) > BigInt(newest)) newest = post.id;
                }
                const next = {
                  sinceId: page.nextToken === null ? (newest ?? before.sinceId) : before.sinceId,
                  nextToken: page.nextToken,
                  newestId: page.nextToken === null ? null : newest,
                  startedAt: page.nextToken === null ? null : before.startedAt,
                };
                yield* cursorAt.set(next);
                yield* receiptAt.set(next);
                return next;
              }),
            ),
          );
          if (page.nextToken === null) {
            exhausted = true;
            break;
          }
        }
        if (!exhausted)
          throw new Error("Page budget reached. Cursor retained; start another scan to continue.");
      }
      const pending = yield* step(
        "drain-discovered-leads",
        { returns: Schema.Number },
        Effect.gen(function* () {
          const rows = yield* store.entries(`${PREFIX}lead/`, S.Lead);
          let started = 0;
          for (const { value: lead } of rows) {
            if (lead.status !== "discovered") continue;
            yield* start(
              review,
              { id: lead.post.id },
              { key: `${ACCOUNT_ID}/${lead.post.id}/${lead.post.lane}` },
            );
            started++;
            if (started >= 20) break;
          }
          return started;
        }),
      );
      return { pending, postingEnabled: false };
    }),
  );

  const imported = workflow(
    "frame-x-import",
    { version: 1, payload: S.Import, concurrency: 1 },
    Effect.fn(function* (input) {
      yield* title("Import Frame Control history — approvals discarded");
      yield* step(
        "import-ledger",
        { returns: Schema.Void },
        store.transaction(
          Effect.gen(function* () {
            for (const contact of input.contacts) {
              for (const key of personKeys(contact.id, contact.handle)) {
                yield* personAt(key).set({
                  leadId: null,
                  reason: `${contact.reason} (${input.source})`,
                });
              }
            }
            for (const id of input.seenPostIds) yield* seenAt(id).set(true);
            for (const old of input.leads) {
              if (Option.isNone(yield* leadAt(old.post.id).get))
                yield* leadAt(old.post.id).set({
                  ...leadOf(old.post),
                  status: "imported",
                  reason: `Unverified import from ${input.source}; approval discarded`,
                  importedText: old.text,
                  importedStatus: old.status,
                });
              for (const key of personKeys(old.post.authorId, old.post.handle)) {
                if (Option.isNone(yield* personAt(key).get))
                  yield* personAt(key).set({
                    leadId: old.post.id,
                    reason: "offered in imported batch",
                  });
              }
            }
          }),
        ),
      );
      return { imported: input.leads.length, postingEnabled: false };
    }),
  );
  return [scan, review, imported];
}
