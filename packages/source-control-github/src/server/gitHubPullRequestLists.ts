import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as GraphQL from "effect/graphql/GraphQL";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLGroup from "effect/graphql/GraphQLGroup";

import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import {
  LenientPullRequestSearchMoved,
  type LenientPullRequestSearchWithStacks,
} from "./gitHubPullRequestJson.ts";
import { PullRequestRowPages } from "./pullRequestListings.graphql.ts";

/** What the pull request page asks for. A shorter list has less to save. */
const PAGE_ROWS = 100;
/** `updatedAt` has whole seconds, and right after a change GitHub can answer from an older copy. */
const SETTLE_MS = 30_000;
/** A label that somebody renames, recolours or deletes moves no pull request. */
const MAX_AGE_MS = 30 * 60_000;
const LIST_CAPACITY = 64;

type List = Omit<GraphQL.Variables<typeof LenientPullRequestSearchMoved>, "brief">;
type Short = GraphQL.Result<typeof LenientPullRequestSearchMoved>;
type Search = GraphQL.Result<typeof LenientPullRequestSearchWithStacks>["search"];

const Row = Schema.Struct({ id: Schema.String, updatedAt: Schema.String });
const Pages = Schema.Struct({ ...Row.fields, ...PullRequestRowPages.fields });
const decodeRow = Schema.decodeUnknownOption(Row);
const decodePages = Schema.decodeUnknownOption(Pages);

interface HeldPages {
  readonly pages: typeof Pages.Type;
  readonly readAt: number;
}
type HeldRows = ReadonlyMap<string, HeldPages>;

const pagesOf = (nodes: ReadonlyArray<unknown> | null, readAt: number): HeldRows =>
  new Map(
    Arr.getSomes((nodes ?? []).map((node) => decodePages(node))).map((pages) => [
      pages.id,
      { pages, readAt },
    ]),
  );

/** The pages that are surely the row's own: read together with it, or well after it moved. */
const ownPages = (row: typeof Row.Type, together: HeldRows, before: HeldRows) => {
  const fresh = together.get(row.id);
  if (fresh?.pages.updatedAt === row.updatedAt) return fresh;
  const held = before.get(row.id);
  return held?.pages.updatedAt === row.updatedAt &&
    held.readAt >= Date.parse(row.updatedAt) + SETTLE_MS
    ? held
    : undefined;
};

/** A short read with the pages filled in, or nothing when a row has none that are surely its own. */
const filledIn = ({ search, moved }: Short, readAt: number, before: HeldRows) => {
  const together = pagesOf(moved.nodes, readAt);
  const rows = new Map(before);
  const nodes: Array<unknown> = [];
  for (const node of search.nodes ?? []) {
    const row = Option.getOrUndefined(decodeRow(node));
    const own = row && ownPages(row, together, before);
    if (row !== undefined && own === undefined) return undefined;
    // A row can drop out of the list and come back when another one is closed, so all are kept.
    if (own !== undefined) rows.set(own.pages.id, own);
    nodes.push(own === undefined ? node : { ...(node as object), ...own.pages });
  }
  return { search: { pageInfo: search.pageInfo, nodes }, rows };
};

/**
 * Pull request searches on github.com. The first read of a list is a whole one. Later ones keep the
 * reviews, review requests and labels of a row until it moves and ask for all the rest, for 1 point
 * and not 3. When a row is left without pages that are surely its own, or GitHub fails, the list is
 * read whole in the same call. So no answer mixes a row with what it was before.
 */
export const make = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    GraphQLGroup.make(LenientPullRequestSearchMoved).middleware(
      GitHubGraphQlClient.GitHubGraphQlAuth,
    ),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  let lists = new Map<string, { readonly wholeAt: number; readonly rows: HeldRows }>();

  const search = Effect.fn("GitHubPullRequestLists.search")(function* <E, R>(
    list: List,
    whole: Effect.Effect<Search, E, R>,
  ) {
    if (list.first < PAGE_ROWS) return yield* whole;
    const now = yield* Clock.currentTimeMillis;
    // GitHub's own time where an answer has it, because it is compared with `updatedAt`.
    let readAt = now;
    const target = yield* GitHubGraphQlClient.GitHubGraphQlTarget;
    const dated = Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
      ...target,
      onResponseDate: (time: number) => {
        readAt = time;
      },
    });
    const account = GitHubGraphQlClient.batchKey(
      yield* Effect.context<GitHubGraphQlClient.GitHubGraphQlTarget>(),
    );
    const key = [account, list.after, list.q].join("\0");
    // A read that `forget` overtakes leaves what it brings in a map that nobody reads any more.
    const held = lists;
    const keep = (wholeAt: number, rows: HeldRows) => {
      held.delete(key);
      held.set(key, { wholeAt, rows });
      const oldest = held.keys().next().value;
      if (held.size > LIST_CAPACITY && oldest !== undefined) held.delete(oldest);
    };

    const last = held.get(key);
    if (last !== undefined && now - last.wholeAt < MAX_AGE_MS) {
      const short = yield* client.PullRequestSearchMoved({ ...list, brief: false }).pipe(
        dated,
        Effect.map((answer) => filledIn(answer, readAt, last.rows)),
        Effect.orElseSucceed(() => undefined),
      );
      if (short !== undefined) {
        keep(last.wholeAt, short.rows);
        return short.search;
      }
      held.delete(key);
    }
    const answer = yield* whole.pipe(dated);
    keep(now, pagesOf(answer.nodes, readAt));
    return answer;
  });

  /** The next read of every list is a whole one. */
  const forget = Effect.sync(() => {
    lists = new Map();
  });
  return { search, forget };
});
