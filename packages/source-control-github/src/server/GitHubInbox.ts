import {
  InboxError,
  InboxDoneInput,
  type InboxEntry,
  type InboxListInput,
  type InboxPatchInput,
} from "@t3tools/contracts/inbox";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as GraphQLClientError from "effect/graphql/GraphQLClientError";

import {
  activityBatchSize,
  makeInboxActivity,
  type ActivityFields,
} from "./GitHubInboxActivity.ts";
import { makeInboxPatch } from "./GitHubInboxPatch.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const host = "github.com";
// GitHub notifications require a personal credential before the account is verified and pinned.
const inboxIdentity = { host, cwd: ".", personal: true, allowReserve: false } as const;
const notificationPageSize = 50;
const searchPageSize = 100;
const lastSearchPage = 1000 / searchPageSize;
const repositoryPageSize = 100;
const lastRepositoryPage = 1000 / repositoryPageSize;
const repositoriesTtlMs = 10 * 60 * 1000;
const repositories = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ full_name: Schema.String }))),
);
const lastTeamPage = 5;
// GitHub search allows 30 requests a minute; one query per team is cached for ten minutes.
const maxMentionTeams = 20;
const teamMentionsTtlMs = 10 * 60 * 1000;
const teamMentionsFailureTtlMs = 2 * 60 * 1000;
const userTeams = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ slug: Schema.String, organization: Schema.Struct({ login: Schema.String }) }),
    ),
  ),
);
const isNotificationThreadId = Schema.is(InboxDoneInput.fields.threadId);
const notification = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  updated_at: Schema.String,
  repository: Schema.optional(Schema.NullOr(Schema.Struct({ full_name: Schema.String }))),
  subject: Schema.Struct({
    title: Schema.String,
    type: Schema.String,
    url: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const notifications = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(notification)));
const thread = Schema.decodeEffect(Schema.fromJsonString(notification));

const authored = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      total_count: Schema.optional(Schema.Int),
      incomplete_results: Schema.optional(Schema.Boolean),
      items: Schema.Array(
        Schema.Struct({
          number: Schema.Int,
          title: Schema.String,
          updated_at: Schema.String,
          repository_url: Schema.String,
          user: Schema.optional(
            Schema.NullOr(Schema.Struct({ avatar_url: Schema.optional(Schema.String) })),
          ),
          pull_request: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  ),
);

function inboxError(
  cause:
    | GitHubPullRequestApi.GitHubPullRequestApiError
    | GraphQLClientError.GraphQLClientError
    | Schema.SchemaError
    | InboxError,
) {
  switch (cause._tag) {
    case "InboxError":
      return cause;
    case "GitHubCliMissingError":
    case "GitHubHostDisabledError":
    case "GitHubNotSignedInError":
    case "GitHubApiAuthenticationError":
      return new InboxError({ reason: "unavailable", cause });
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return new InboxError({
        reason: "rate-limited",
        cause,
        ...(cause.retryAt !== undefined &&
          Number.isSafeInteger(cause.retryAt) &&
          cause.retryAt >= 0 && { retryAt: cause.retryAt }),
      });
    case "GitHubApiResponseError":
      if (GitHubRequestPolicy.isForbiddenResponse(cause))
        return new InboxError({ reason: "denied", cause });
  }
  return new InboxError({ reason: "failed", cause });
}

function validRepository(repository: string) {
  return /^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repository) && !/\/\.{1,2}$/.test(repository);
}

function entry(input: Omit<InboxEntry, "url">): InboxEntry | null {
  if (
    !validRepository(input.repository) ||
    !Number.isSafeInteger(input.number) ||
    input.number <= 0 ||
    !input.title.trim() ||
    !Number.isFinite(Date.parse(input.updatedAt))
  )
    return null;
  const section = input.type === "issue" ? "issues" : "pull";
  return {
    ...input,
    title: input.title.trim(),
    url: `https://github.com/${input.repository}/${section}/${input.number}`,
  };
}

function avatar(url: string | undefined) {
  return url?.startsWith("https://avatars.githubusercontent.com/") ? { authorAvatarUrl: url } : {};
}

const itemKey = (item: InboxEntry) => `${item.repository.toLowerCase()}/${item.number}`;
const hasNext = (response: GitHubRest.GitHubRestResponse) =>
  response.headers["link"]?.includes('rel="next"') === true;

interface NotificationPage {
  threadIds: string;
  entries: InboxEntry[];
  hasMore: boolean;
  modified: string | undefined;
  nextPoll: number;
}

interface SearchPage {
  entries: InboxEntry[];
  hasMore: boolean;
  truncated: boolean;
  etag: string | undefined;
  nextPoll: number;
}

function makeFeed() {
  return {
    gate: Semaphore.makeUnsafe(1),
    pages: new Map<number, NotificationPage>(),
    searches: new Map<string, SearchPage>(),
    activity: new Map<string, { updatedAt: string; fields: ActivityFields }>(),
  };
}

function intervalSeconds(response: GitHubRest.GitHubRestResponse) {
  const interval = Number(response.headers["x-poll-interval"]);
  return Number.isSafeInteger(interval) && interval > 0 && interval <= 2_147_483 ? interval : 60;
}

function notificationLink(repository: string, path: string) {
  const repo = "https://github.com/" + repository;
  if (/^discussions\/\d+$/.test(path) || /^actions\/runs\/\d+$/.test(path))
    return repo + "/" + path;
  if (/^commits\/[0-9a-f]{40}$/i.test(path)) return repo + "/commit/" + path.slice(8);
  if (/^check-runs\/\d+$/.test(path)) return repo + "/runs/" + path.slice(11);
  if (/^releases\/\d+$/.test(path)) return repo + "/releases";
  if (/^security-advisories\/GHSA-[a-z0-9-]+$/i.test(path))
    return repo + "/security/advisories/" + path.slice(20);
  return "https://github.com/notifications";
}

function notificationEntry({
  subject,
  repository,
  id,
  reason,
  updated_at,
}: typeof notification.Type): InboxEntry | null {
  if (!isNotificationThreadId(id) || !Number.isFinite(Date.parse(updated_at))) return null;
  const name = repository?.full_name;
  const fullName = name && validRepository(name) ? name : "GitHub";
  const prefix = "https://api.github.com/repos/" + fullName + "/";
  const path = subject.url?.toLowerCase().startsWith(prefix.toLowerCase())
    ? subject.url.slice(prefix.length)
    : "";
  const subjectType = subject.type.trim() || "Notification";
  const common = {
    repository: fullName,
    title: subject.title.trim() || subjectType,
    updatedAt: updated_at,
    author: null,
    reason,
    threadId: id,
  };
  const number = /^(?:pulls|issues)\/(\d+)$/.exec(path)?.[1];
  if (number && (subjectType === "Issue" || subjectType === "PullRequest")) {
    const item = entry({
      ...common,
      number: Number(number),
      type: subjectType === "PullRequest" ? "pullRequest" : "issue",
    });
    if (item) return item;
  }
  return {
    ...common,
    type: "notification",
    subjectType,
    number: 0,
    url: notificationLink(fullName, path),
  };
}

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const identity = yield* GitHubPullRequestApi.GitHubPullRequestApi;
  const readActivity = yield* makeInboxActivity;

  const getCredentialFingerprint = Effect.fn("GitHubInbox.getCredentialFingerprint")(
    () =>
      api.credential(host, { personal: true }).pipe(Effect.map(({ fingerprint }) => fingerprint)),
    Effect.mapError(inboxError),
  );

  // Different credentials for the same account can see different repositories.
  const feeds = yield* Cache.make({
    capacity: 4,
    lookup: (_key: string) => Effect.sync(makeFeed),
  });

  const withFeed = <A, E>(
    use: (
      feed: ReturnType<typeof makeFeed>,
      accountId: string,
      viewer: string,
      credentialFingerprint: string,
    ) => Effect.Effect<A, E>,
  ) =>
    identity.withVerifiedCredential(inboxIdentity, ({ accountId, viewer, credentialFingerprint }) =>
      Cache.get(feeds, `${accountId}\0${credentialFingerprint}`).pipe(
        Effect.flatMap((feed) =>
          feed.gate.withPermit(use(feed, accountId, viewer, credentialFingerprint)),
        ),
      ),
    );

  const getIdentity = Effect.fn("GitHubInbox.getIdentity")(
    () =>
      identity.withVerifiedCredential(
        inboxIdentity,
        ({ accountId, viewer, credentialFingerprint }) =>
          Effect.succeed({ accountId, viewer, credentialFingerprint }),
      ),
    Effect.mapError(inboxError),
  );

  const readNotifications = Effect.fn("GitHubInbox.readNotifications")(function* (
    pages: Map<number, NotificationPage>,
    page: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const previous = pages.get(page);
    if (previous && previous.nextPoll > now) return previous;
    const response = yield* api.rest({
      host,
      operation: "inboxNotifications",
      path: `notifications?all=true&is_done=false&per_page=${notificationPageSize}&page=${page}`,
      ...(previous?.modified ? { ifModifiedSince: previous.modified } : {}),
      allowReserve: false,
    });
    const nextPoll = (yield* Clock.currentTimeMillis) + intervalSeconds(response) * 1000;
    const modified = response.headers["last-modified"];
    if (response.status === 304 && previous) {
      previous.nextPoll = nextPoll;
      previous.modified = modified ?? previous.modified;
      if (response.headers["link"] !== undefined) previous.hasMore = hasNext(response);
      return previous;
    }
    const rows = yield* notifications(response.body);
    const entries = rows.map(notificationEntry).filter((item) => item !== null);
    const threadIds = rows.map((row) => row.id).join(",");
    // Offset pagination shifts after new notifications or Done. Rebuild trailing pages
    // on their next allowed read even if their newest timestamp did not change.
    if (previous?.threadIds !== threadIds) {
      for (const [index, trailing] of pages) if (index > page) trailing.modified = undefined;
    }
    const current = { entries, threadIds, hasMore: hasNext(response), modified, nextPoll };
    pages.delete(page);
    pages.set(page, current);
    // Avoid evicting a page until GitHub permits us to fetch it again.
    if (pages.size > 100) {
      for (const [index, cached] of pages) {
        if (index !== 1 && cached.nextPoll <= now) pages.delete(index);
        if (pages.size <= 100) break;
      }
    }
    return current;
  });

  const readAuthored = Effect.fn("GitHubInbox.readAuthored")(function* (
    searches: Map<string, SearchPage>,
    input: InboxListInput,
    viewer: string,
    page: number,
  ) {
    const entries: InboxEntry[] = [];
    // GitHub search exposes at most 1,000 results, regardless of the total count.
    if ((!input.ownIssues && !input.ownPullRequests) || page > lastSearchPage) return null;
    const kind =
      input.ownIssues && input.ownPullRequests ? "" : input.ownIssues ? " is:issue" : " is:pr";
    const q = encodeURIComponent(`author:${viewer} is:open${kind}`);
    const path = `search/issues?q=${q}&sort=updated&order=desc&per_page=${searchPageSize}&page=${page}`;
    const previous = searches.get(path);
    if (previous && previous.nextPoll > (yield* Clock.currentTimeMillis)) return previous;
    const response = yield* api.rest({
      host,
      operation: "inboxAuthored",
      path,
      ...(previous?.etag ? { ifNoneMatch: previous.etag } : {}),
      allowReserve: false,
    });
    const nextPoll = (yield* Clock.currentTimeMillis) + intervalSeconds(response) * 1000;
    const etag = response.headers["etag"];
    if (response.status === 304 && previous) {
      previous.nextPoll = nextPoll;
      previous.etag = etag ?? previous.etag;
      return previous;
    }
    const { items, total_count, incomplete_results } = yield* authored(response.body);
    for (const row of items) {
      const repository = /^https:\/\/api\.github\.com\/repos\/(.+)$/.exec(row.repository_url)?.[1];
      if (!repository) continue;
      const item = entry({
        repository,
        number: row.number,
        type: row.pull_request ? "pullRequest" : "issue",
        title: row.title,
        updatedAt: row.updated_at,
        author: viewer,
        ...avatar(row.user?.avatar_url),
        reason: null,
        threadId: null,
      });
      if (item) entries.push(item);
    }
    const current = {
      entries,
      hasMore: page < lastSearchPage && hasNext(response),
      truncated: (total_count ?? 0) > 1000 || incomplete_results === true,
    };
    // Respect the polling interval even for a partial search. Revalidate
    // without its ETag so a 304 cannot keep the incomplete result alive.
    searches.set(path, { ...current, etag: incomplete_results ? undefined : etag, nextPoll });
    return current;
  });

  // Without read:org GitHub hides teams, so the list is null and only "any team" can match.
  const teamLists = new Map<
    string,
    { readonly expiresAt: number; readonly teams: string[] | null }
  >();
  const loadTeams = Effect.fn("GitHubInbox.loadTeams")(function* (key: string) {
    const cached = teamLists.get(key);
    if (cached && cached.expiresAt > (yield* Clock.currentTimeMillis)) return cached.teams;
    const teams = new Set<string>();
    let missing = false;
    for (let page = 1; page <= lastTeamPage; page++) {
      const response = yield* api
        .rest({
          host,
          operation: "inboxTeams",
          path: `user/teams?per_page=${repositoryPageSize}&page=${page}`,
          allowReserve: false,
        })
        .pipe(
          Effect.catchTags({
            GitHubApiNotFoundError: () => Effect.succeed(null),
            GitHubApiResponseError: (error) =>
              GitHubRequestPolicy.isForbiddenResponse(error)
                ? Effect.succeed(null)
                : Effect.fail(error),
          }),
        );
      if (!response) {
        missing = true;
        break;
      }
      for (const { slug, organization } of yield* userTeams(response.body)) {
        teams.add(`${organization.login}/${slug}`);
      }
      if (!hasNext(response)) break;
    }
    const result = missing ? null : [...teams].sort((a, b) => a.localeCompare(b));
    teamLists.set(key, {
      expiresAt: (yield* Clock.currentTimeMillis) + repositoriesTtlMs,
      teams: result,
    });
    if (teamLists.size > 4) teamLists.delete(teamLists.keys().next().value!);
    return result;
  });
  const teamMentions = new Map<
    string,
    { readonly expiresAt: number; readonly items: Set<string> }
  >();
  const searchTeamMentions = Effect.fn("GitHubInbox.searchTeamMentions")(function* (
    key: string,
    team: string,
  ) {
    const cacheKey = `${key}\0${team}`;
    const cached = teamMentions.get(cacheKey);
    if (cached && cached.expiresAt > (yield* Clock.currentTimeMillis)) return cached.items;
    const q = encodeURIComponent(`team:${team}`);
    const items = new Set<string>();
    const found = yield* api
      .rest({
        host,
        operation: "inboxTeamMentions",
        path: `search/issues?q=${q}&sort=updated&order=desc&per_page=${searchPageSize}`,
        allowReserve: false,
      })
      .pipe(
        Effect.flatMap((response) => authored(response.body)),
        Effect.option,
      );
    if (found._tag === "Some") {
      for (const row of found.value.items) {
        const repository = /^https:\/\/api\.github\.com\/repos\/(.+)$/.exec(
          row.repository_url,
        )?.[1];
        if (repository) items.add(`${repository.toLowerCase()}#${row.number}`);
      }
    }
    teamMentions.set(cacheKey, {
      expiresAt:
        (yield* Clock.currentTimeMillis) +
        (found._tag === "Some" ? teamMentionsTtlMs : teamMentionsFailureTtlMs),
      items,
    });
    if (teamMentions.size > 100) teamMentions.delete(teamMentions.keys().next().value!);
    return items;
  });
  // GitHub names no team in a team_mention notification, so match it against per-team search results.
  const withMentionedTeams = Effect.fn("GitHubInbox.withMentionedTeams")(function* (
    key: string,
    entries: ReadonlyArray<InboxEntry>,
    requested: ReadonlyArray<string> | undefined,
  ) {
    const wanted = entries.filter((item) => item.reason === "team_mention" && item.number > 0);
    if (wanted.length === 0 || !requested?.length) return entries;
    const teams = [...new Set(requested.map((team) => team.toLowerCase()))];
    const searched = yield* Effect.forEach(
      teams.slice(0, maxMentionTeams),
      (team) => searchTeamMentions(key, team).pipe(Effect.map((items) => [team, items] as const)),
      { concurrency: 4 },
    );
    return entries.map((item) => {
      if (item.reason !== "team_mention" || item.number === 0) return item;
      const id = `${item.repository.toLowerCase()}#${item.number}`;
      const mentioned = searched.filter(([, items]) => items.has(id)).map(([team]) => team);
      return mentioned.length > 0 ? { ...item, mentionedTeams: mentioned } : item;
    });
  });
  const list = Effect.fn("GitHubInbox.list")(
    (input: InboxListInput, expectedCredential?: string) =>
      withFeed((feed, accountId, viewer, credentialFingerprint) =>
        Effect.gen(function* () {
          if (expectedCredential !== undefined && expectedCredential !== credentialFingerprint)
            return yield* new InboxError({ reason: "account-changed" });
          const page = input.page ?? 1;
          const [notificationsResult, authoredResult] = yield* Effect.all(
            [readNotifications(feed.pages, page), readAuthored(feed.searches, input, viewer, page)],
            { concurrency: 2, mode: "result" },
          );
          const pending = Result.getOrNull(notificationsResult);
          const own = Result.getOrNull(authoredResult);
          const notificationsError = Result.isFailure(notificationsResult)
            ? inboxError(notificationsResult.failure)
            : undefined;
          const authoredError = Result.isFailure(authoredResult)
            ? inboxError(authoredResult.failure)
            : undefined;
          if (notificationsError && !own) {
            if (
              authoredError?.reason === "rate-limited" &&
              (authoredError.retryAt ?? 0) > (notificationsError.retryAt ?? 0)
            )
              return yield* authoredError;
            return yield* notificationsError;
          }
          const extras = new Map(own?.entries.map((item) => [itemKey(item), item]));
          const rows = (pending?.entries ?? []).map((item) => {
            const key = itemKey(item);
            const extra = extras.get(key);
            if (!extra) return item;
            extras.delete(key);
            return {
              ...item,
              author: viewer,
              ...avatar(extra.authorAvatarUrl),
              updatedAt: extra.updatedAt > item.updatedAt ? extra.updatedAt : item.updatedAt,
            };
          });
          rows.push(...extras.values());
          const paused = [notificationsResult, authoredResult].find(
            (result) =>
              result._tag === "Failure" &&
              (result.failure._tag === "GitHubApiRateLimitError" ||
                result.failure._tag === "SourceControlRateLimitPausedError") &&
              result.failure.resource === undefined,
          );
          let activityError: InboxError | undefined;
          const entries = yield* Effect.forEach(
            rows,
            (item) => {
              if (item.type === "notification") return Effect.succeed(item);
              const key = itemKey(item);
              const cached = feed.activity.get(key);
              const combine = (fields: ActivityFields) => ({
                ...item,
                ...fields,
                author: item.author ?? fields.author,
              });
              if (cached?.updatedAt === item.updatedAt) {
                feed.activity.delete(key);
                feed.activity.set(key, cached);
                return Effect.succeed(combine(cached.fields));
              }
              const fallback = () => {
                if (!cached || Date.parse(cached.updatedAt) > Date.parse(item.updatedAt))
                  return item;
                // Old ping timestamps would override the current notification reason.
                const { author, authorAvatarUrl } = cached.fields;
                return combine({ author, ...avatar(authorAvatarUrl) });
              };
              if (paused?._tag === "Failure") activityError ??= inboxError(paused.failure);
              if (activityError?.reason === "rate-limited") return Effect.succeed(fallback());
              return readActivity(item, viewer).pipe(
                // A transient failure must not advance the client's notification watermark.
                Effect.catchTags({
                  GitHubApiNotFoundError: () => Effect.succeed({ author: null }),
                  GitHubApiResponseError: (error) =>
                    GitHubRequestPolicy.isForbiddenResponse(error)
                      ? Effect.succeed({ author: null })
                      : Effect.fail(error),
                }),
                Effect.map((fields) => {
                  feed.activity.set(key, { updatedAt: item.updatedAt, fields });
                  return combine(fields);
                }),
                Effect.catch((cause) => {
                  const error = inboxError(cause);
                  if (!activityError || error.reason === "rate-limited") activityError = error;
                  return Effect.succeed(fallback());
                }),
              );
            },
            { concurrency: activityBatchSize },
          );
          const withTeams =
            activityError?.reason === "rate-limited" || paused
              ? entries
              : yield* withMentionedTeams(
                  `${accountId}\0${credentialFingerprint}`,
                  entries,
                  input.mentionTeams,
                );
          if (feed.activity.size > 5000) {
            for (const key of feed.activity.keys()) {
              feed.activity.delete(key);
              if (feed.activity.size <= 5000) break;
            }
          }
          const partial = {
            ...(notificationsError && { notifications: notificationsError.reason }),
            ...(authoredError && { authored: authoredError.reason }),
            ...(activityError && { authors: activityError.reason }),
          };
          const retryAt = Math.max(
            notificationsError?.retryAt ?? 0,
            authoredError?.retryAt ?? 0,
            activityError?.retryAt ?? 0,
          );
          return {
            viewer,
            accountId,
            entries: withTeams,
            hasMore: Boolean(pending?.hasMore || own?.hasMore),
            notificationsHaveMore: pending?.hasMore ?? false,
            pollAfterSeconds: pending
              ? Math.max(1, Math.ceil((pending.nextPoll - (yield* Clock.currentTimeMillis)) / 1000))
              : 60,
            ...(retryAt > 0 && { retryAt }),
            ...(own?.truncated && { truncated: true as const }),
            ...(Object.keys(partial).length > 0 && { partial }),
          };
        }),
      ),
    Effect.mapError(inboxError),
  );

  const complete = Effect.fn("GitHubInbox.complete")(function* (input: InboxDoneInput) {
    const path = `notifications/threads/${input.threadId}`;
    if (input.updatedAt !== undefined) {
      if (!Number.isFinite(Date.parse(input.updatedAt)))
        return yield* new InboxError({ reason: "failed" });
      const response = yield* api.rest({
        host,
        operation: "inboxThread",
        path,
        allowReserve: false,
      });
      const current = notificationEntry(yield* thread(response.body));
      if (
        !current ||
        current.threadId !== input.threadId ||
        (input.repository && input.repository.toLowerCase() !== current.repository.toLowerCase()) ||
        (input.number !== undefined && input.number !== current.number)
      ) {
        return yield* new InboxError({ reason: "failed" });
      }
      // GitHub has no conditional Done. Another event can arrive between GET and DELETE,
      // so versioned actions only acknowledge the snapshot in the local receipt store.
      return current;
    }
    yield* api.rest({
      host,
      operation: "inboxDone",
      method: "DELETE",
      path,
      discardSuccessBody: true,
      allowReserve: true,
    });
    return null;
  });

  const done = Effect.fn("GitHubInbox.done")(
    (input: InboxDoneInput) =>
      withFeed((feed, accountId) =>
        Effect.gen(function* () {
          if (accountId !== input.expectedAccountId)
            return yield* new InboxError({ reason: "account-changed" });
          if (!isNotificationThreadId(input.threadId))
            return yield* new InboxError({ reason: "failed" });
          const current = yield* complete(input).pipe(
            Effect.catchTags({ GitHubApiNotFoundError: () => Effect.succeed(null) }),
          );
          for (const cached of feed.pages.values()) {
            cached.modified = undefined;
            cached.entries = cached.entries.flatMap((item) => {
              if (item.threadId !== input.threadId) return item;
              if (!current) return [];
              return Date.parse(current.updatedAt) > Date.parse(item.updatedAt) ? current : item;
            });
          }
        }),
      ),
    Effect.mapError(inboxError),
  );
  // Keyed like the feeds: another credential for the same account can see other repositories.
  const accessible = new Map<string, { readonly expiresAt: number; readonly names: string[] }>();
  const readRepositories = Effect.fn("GitHubInbox.readRepositories")(
    () =>
      identity.withVerifiedCredential(
        inboxIdentity,
        Effect.fn("GitHubInbox.readRepositories.verified")(function* ({
          accountId,
          credentialFingerprint,
        }) {
          const key = `${accountId}\0${credentialFingerprint}`;
          // A transient failure leaves teams out rather than claiming read:org is missing.
          const teams = yield* loadTeams(key).pipe(Effect.orElseSucceed(() => undefined));
          const teamsResult =
            teams === undefined
              ? {}
              : {
                  teams: teams ?? [],
                  teamsAccess: teams ? ("granted" as const) : ("missing" as const),
                };
          const cached = accessible.get(key);
          if (cached && cached.expiresAt > (yield* Clock.currentTimeMillis)) {
            return { repositories: cached.names, ...teamsResult };
          }
          const names = new Set<string>();
          for (let page = 1; page <= lastRepositoryPage; page++) {
            const response = yield* api.rest({
              host,
              operation: "inboxRepositories",
              path: `user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=${repositoryPageSize}&page=${page}`,
              allowReserve: false,
            });
            for (const { full_name } of yield* repositories(response.body)) {
              if (validRepository(full_name)) names.add(full_name);
            }
            if (!hasNext(response)) break;
          }
          const sorted = [...names].sort((a, b) => a.localeCompare(b));
          accessible.set(key, {
            expiresAt: (yield* Clock.currentTimeMillis) + repositoriesTtlMs,
            names: sorted,
          });
          if (accessible.size > 4) accessible.delete(accessible.keys().next().value!);
          return { repositories: sorted, ...teamsResult };
        }),
      ),
    Effect.mapError(inboxError),
  );
  const patch = makeInboxPatch(api, identity);
  return {
    list,
    done,
    repositories: readRepositories,
    getIdentity,
    getCredentialFingerprint,
    patch: (input: InboxPatchInput) => patch(input).pipe(Effect.mapError(inboxError)),
  };
});
