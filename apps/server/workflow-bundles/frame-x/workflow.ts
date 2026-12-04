import type * as Api from "../../src/workflows/api.ts";
import {
  ACCOUNT_ID,
  RECENT_RETENTION_MS,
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
  type Cursor,
  type Post,
} from "./domain.ts";
import type { Reader } from "./reader.ts";

export function createWorkflows(api: typeof Api, reader: Reader) {
  const { Effect, Schema, Option, workflow, step, store, start, ask, subject, title, tags, stop } =
    api;
  const S = schemas(Schema);
  const leadAt = (id: string) => store.entry(`${PREFIX}lead/${id}`, S.Lead);
  const personAt = (key: string) => store.entry(`${PREFIX}${key}`, S.Person);
  const seenAt = (id: string) => store.entry(`${PREFIX}seen/${id}`, Schema.Boolean);
  const finished = (lead: Lead) =>
    lead.reviewRunId !== null &&
    (lead.status === "reviewed" || lead.status === "skipped" || lead.status === "expired");
  const sameCursor = (left: Cursor, right: Cursor) =>
    left.sinceId === right.sinceId &&
    left.nextToken === right.nextToken &&
    left.newestId === right.newestId &&
    left.startedAt === right.startedAt &&
    left.coveredThrough === right.coveredThrough &&
    left.windowEnd === right.windowEnd;
  const read = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: work,
      catch: (cause) => (cause instanceof Error ? cause.message : "Read failed; no post was sent."),
    });
  const observedAt = (key: string) =>
    store.entry(`${PREFIX}observed/${key}`, Schema.Array(Schema.String));
  const linkedKeys = Effect.fn("FrameX.linkedKeys")(function* (initial: ReadonlyArray<string>) {
    const found = new Set(initial);
    const pending = [...initial];
    while (pending.length > 0) {
      const key = pending.pop()!;
      for (const alias of Option.getOrElse(yield* observedAt(key).get, () => [])) {
        if (!found.has(alias)) {
          found.add(alias);
          pending.push(alias);
        }
      }
    }
    return [...found];
  });
  const rememberPerson = Effect.fn("FrameX.rememberPerson")(function* (post: Post) {
    let matched: typeof S.Person.Type | null = null;
    const direct = personKeys(post.authorId, post.handle);
    if (post.authorId !== null)
      for (const key of direct) {
        yield* observedAt(key).update((prior) => [
          ...new Set([
            ...Option.getOrElse(prior, () => []),
            ...direct.filter((other) => other !== key),
          ]),
        ]);
      }
    const keys = yield* linkedKeys(direct);
    for (const key of keys) {
      const person = yield* personAt(key).get;
      if (
        Option.isSome(person) &&
        (matched === null ||
          person.value.leadId === null ||
          (matched.leadId === post.id && person.value.leadId !== post.id))
      )
        matched = person.value;
    }
    if (matched !== null)
      for (const key of keys) {
        const prior = yield* personAt(key).get;
        if (Option.isNone(prior) || (prior.value.leadId === post.id && matched.leadId !== post.id))
          yield* personAt(key).set(matched);
      }
    return matched;
  });
  const review = workflow(
    "frame-x-lead",
    {
      version: 1,
      payload: Schema.Struct({ id: S.Id, recheck: Schema.optional(Schema.Boolean) }),
      asks: { x_reply: "Frame Control drafts (posting disabled)" },
    },
    Effect.fn(function* ({ id, recheck }, run) {
      yield* tags(["frame-x", "posting-disabled"]);
      const saved = yield* step(
        "load",
        { returns: Schema.NullOr(S.Lead) },
        Effect.map(leadAt(id).get, (lead) => Option.getOrNull(lead)),
      );
      if (saved === null) return yield* stop("lead missing");
      if (saved.status === "imported" && recheck !== true)
        return yield* stop("imported leads require an explicit recheck");
      const update = (change: (lead: Lead) => Lead) =>
        leadAt(id).update((current) => {
          if (Option.isNone(current)) throw new Error("Lead does not exist");
          const lead = current.value;
          return finished(lead) ||
            (lead.reviewRunId !== null && lead.reviewRunId !== run.id) ||
            lead.post.lane !== saved.post.lane ||
            (lead.status === "imported" && recheck !== true)
            ? lead
            : change(lead);
        });

      if (saved.reviewRunId !== null && saved.reviewRunId !== run.id)
        return yield* stop("already offered; review is immutable");
      yield* subject(postUrl(saved.post));
      yield* title(`Review @${saved.post.handle} — posting disabled`);
      const refreshed = yield* step.try(
        "refresh-post",
        { returns: S.Post },
        read(() => reader.post(saved.post.id, saved.post.lane)),
      );
      if (refreshed.outcome === "failed") {
        yield* step(
          "blocked-post",
          { returns: Schema.Void },
          Effect.asVoid(
            update((lead) => ({ ...lead, status: "blocked", reason: refreshed.reason })),
          ),
        );
        return yield* stop("source post unavailable; recheck after repair");
      }
      const post = refreshed.value;
      const prior = yield* step(
        "remember-person-identity",
        { returns: Schema.NullOr(S.Person) },
        store.transaction(rememberPerson(post)),
      );
      if (prior !== null && prior.leadId !== id) {
        yield* step(
          "already-contacted",
          { returns: Schema.Void },
          Effect.asVoid(
            update((lead) => ({ ...lead, post, status: "skipped", reason: prior.reason })),
          ),
        );
        return yield* stop(prior.reason);
      }
      const inputs = yield* step.try(
        "verify-sources-and-history",
        {
          returns: Schema.Struct({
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
          const history = await reader.history(post);
          return { sources, blockedIds: [...blockedIds], ...history, now: reader.now() };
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
      const { sources, blockedIds: resolvedRoots, complete, replied, now } = inputs.value;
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
          store.transaction(
            Effect.gen(function* () {
              if (replied)
                for (const key of personKeys(post.authorId, post.handle)) {
                  yield* personAt(key).set({
                    leadId: null,
                    reason: "Alex already replied (archive search)",
                  });
                }
              yield* update((lead) => ({
                ...lead,
                post,
                status:
                  reason === "source expired"
                    ? "expired"
                    : replied || reason === "excluded thread root"
                      ? "skipped"
                      : "blocked",
                reason: reason ?? "claim verification failed",
              }));
            }),
          ),
        );
        return yield* stop(reason ?? "claim verification failed");
      }
      const deadline = yield* step(
        "reserve-person-and-draft",
        { returns: Schema.NullOr(Schema.String) },
        store.transaction(
          Effect.gen(function* () {
            const current = yield* leadAt(id).get;
            if (Option.isNone(current) || finished(current.value)) return null;
            if (
              (current.value.reviewRunId !== null && current.value.reviewRunId !== run.id) ||
              current.value.post.lane !== post.lane ||
              (current.value.status === "imported" && recheck !== true)
            )
              return null;
            if (recheck !== true && Option.isSome(yield* seenAt(id).get)) {
              if (current.value.reviewRunId === run.id)
                yield* update((lead) => ({
                  ...lead,
                  status: "skipped",
                  reason: "Seen history arrived before review opened",
                }));
              return null;
            }
            if (current.value.reviewRunId === run.id && current.value.expiresAt !== null)
              return current.value.expiresAt;
            const known = yield* rememberPerson(post);
            if (known !== null && known.leadId !== id) {
              yield* update((lead) => ({ ...lead, status: "skipped", reason: known.reason }));
              return null;
            }
            const reservedAt = reader.now();
            const remaining = Math.min(
              24 * 60 * 60 * 1000,
              Date.parse(post.createdAt) + 72 * 60 * 60 * 1000 - Date.parse(reservedAt),
            );
            if (remaining <= 0) {
              yield* update((lead) => ({
                ...lead,
                status: "expired",
                reason: "source expired before reservation",
              }));
              return null;
            }
            if (Date.parse(reservedAt) - Date.parse(sources.fetchedAt) >= 24 * 60 * 60 * 1000) {
              yield* update((lead) => ({
                ...lead,
                status: "blocked",
                reason: "Evidence expired; start a fresh recheck",
              }));
              return null;
            }
            for (const key of personKeys(post.authorId, post.handle)) {
              yield* personAt(key).set({ leadId: id, reason: "already in an earlier batch" });
            }
            const expiresAt = isoAfter(reservedAt, remaining);
            yield* update((lead) => ({
              ...lead,
              post,
              status: "awaiting_review",
              reason: "posting disabled",
              draft: candidate,
              reviewRunId: run.id,
              expiresAt,
            }));
            return expiresAt;
          }),
        ),
      );
      if (deadline === null)
        return yield* stop("already handled, expired or in need of a fresh recheck");
      yield* title(`Review @${post.handle} — posting disabled`);
      const lead = { ...saved, post, draft: candidate, expiresAt: deadline };
      // Reevaluate the absolute deadline on replay, including a restart before the question opens.
      const remaining = Date.parse(deadline) - Date.parse(reader.now());
      if (remaining <= 0) {
        yield* step(
          "expire-before-question",
          { returns: Schema.Void },
          Effect.asVoid(
            update((lead) => ({
              ...lead,
              status: "expired",
              reason: "review deadline elapsed before question opened",
            })),
          ),
        );
        return yield* stop("review expired before question");
      }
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
            let contacted = recheck !== true && Option.isSome(yield* seenAt(id).get);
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
              if (!sameCursor(existing, before)) throw new Error("Reply cursor changed");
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
                coveredThrough: page.nextToken === null ? reader.now() : before.coveredThrough,
                windowEnd: null,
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
      let coverageGaps = 0;
      for (const [stream, query] of queries.entries()) {
        const cursorAt = store.entry(
          `${PREFIX}cursor/${lane}/${encodeURIComponent(query)}`,
          S.Cursor,
        );
        const Window = Schema.Struct({ cursor: S.Cursor, gap: Schema.Boolean });
        const window = yield* step(
          `cursor-${stream}`,
          { returns: Window },
          store.transaction(
            Effect.gen(function* () {
              const receiptAt = store.entry(`${PREFIX}commit/${run.id}/window/${stream}`, Window);
              const receipt = yield* receiptAt.get;
              if (Option.isSome(receipt)) return receipt.value;
              const current = Option.getOrElse(yield* cursorAt.get, emptyCursor);
              const now = reader.now();
              const reset =
                lane === "outreach" &&
                current.startedAt !== null &&
                Date.parse(now) - Date.parse(current.startedAt) >= RECENT_RETENTION_MS;
              const windowStart = isoAfter(now, -72 * 60 * 60 * 1000);
              const uncovered =
                current.startedAt === null &&
                current.coveredThrough !== null &&
                Date.parse(windowStart) > Date.parse(current.coveredThrough);
              const gap = reset || uncovered;
              if (gap) {
                yield* store
                  .entry(
                    `${PREFIX}gap/${run.id}/${stream}`,
                    Schema.Struct({
                      previous: S.Cursor,
                      restartedAt: Schema.String,
                      from: Schema.String,
                      to: Schema.String,
                      reason: Schema.String,
                    }),
                  )
                  .set({
                    previous: current,
                    restartedAt: now,
                    from: current.coveredThrough ?? current.startedAt!,
                    to: windowStart,
                    reason: reset
                      ? "Recent-search continuation exceeded retention; manual archive backfill needed"
                      : "Downtime exceeded discovery overlap; manual archive backfill needed",
                  });
              }
              const cursor = reset
                ? {
                    ...current,
                    nextToken: null,
                    newestId: null,
                    startedAt: windowStart,
                    windowEnd: now,
                  }
                : current.startedAt === null
                  ? { ...current, startedAt: windowStart, windowEnd: now }
                  : current;
              const result = { cursor, gap };
              yield* cursorAt.set(cursor);
              yield* receiptAt.set(result);
              return result;
            }),
          ),
        );
        let cursor = window.cursor;
        if (window.gap) {
          coverageGaps++;
          yield* tags(["frame-x", "posting-disabled", "coverage-gap"]);
          yield* title(`Frame Control ${lane} inbox — coverage gap recorded; posting disabled`);
        }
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
                if (!sameCursor(existingCursor, before))
                  throw new Error("Cursor changed; refusing stale page");
                let newest = before.newestId ?? before.sinceId;
                for (const post of page.posts) {
                  yield* rememberPerson(post);
                  const existing = yield* leadAt(post.id).get;
                  const seen = yield* seenAt(post.id).get;
                  if (Option.isNone(existing) && Option.isNone(seen))
                    yield* leadAt(post.id).set(leadOf(post));
                  else if (
                    Option.isSome(existing) &&
                    existing.value.reviewRunId === null &&
                    Option.isNone(seen) &&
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
                  coveredThrough:
                    page.nextToken === null ? before.windowEnd : before.coveredThrough,
                  windowEnd: page.nextToken === null ? null : before.windowEnd,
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
            if (lead.status !== "discovered" || Option.isSome(yield* seenAt(lead.post.id).get))
              continue;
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
      return { pending, coverageGaps, postingEnabled: false };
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
              for (const key of yield* linkedKeys(personKeys(contact.id, contact.handle))) {
                yield* personAt(key).set({
                  leadId: null,
                  reason: `${contact.reason} (${input.source})`,
                });
              }
            }
            for (const id of input.seenPostIds) {
              yield* seenAt(id).set(true);
              const existing = yield* leadAt(id).get;
              if (Option.isSome(existing) && existing.value.reviewRunId === null) {
                yield* leadAt(id).set({
                  ...existing.value,
                  status: "imported",
                  reason: "Seen in prior response script; explicit recheck required",
                });
              }
            }
            for (const old of input.leads) {
              yield* rememberPerson(old.post);
              const existing = yield* leadAt(old.post.id).get;
              if (Option.isNone(existing) || existing.value.reviewRunId === null) {
                const lead = Option.isSome(existing) ? existing.value : leadOf(old.post);
                const firstImport = lead.importedStatus === null;
                yield* leadAt(old.post.id).set({
                  ...lead,
                  status: "imported",
                  reason: `Unverified import from ${input.source}; approval discarded`,
                  importedText: firstImport ? old.text : lead.importedText,
                  importedStatus: firstImport ? old.status : lead.importedStatus,
                });
              }
              for (const key of yield* linkedKeys(personKeys(old.post.authorId, old.post.handle))) {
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
