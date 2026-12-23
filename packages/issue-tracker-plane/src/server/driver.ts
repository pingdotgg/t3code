import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { issueTrackerScopeKey, type IssueActor, type IssueState } from "@t3tools/contracts";
import type {
  IssueTarget,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { PLANE_HOST, PLANE_KIND, parsePlaneIssueUrl } from "../shared/issueUrl.ts";
import { htmlToMarkdown, markdownToHtml } from "./html.ts";
import * as PlaneApi from "./PlaneApi.ts";

const identifier = (scope: string) => issueTrackerScopeKey(scope).toUpperCase();
const keyProject = (key: string) => /^([a-z0-9_]+)-[1-9]\d*$/i.exec(key)?.[1]?.toUpperCase();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const userName = (user: PlaneApi.User) =>
  user.display_name?.trim() ||
  [user.first_name, user.last_name].filter(Boolean).join(" ").trim() ||
  user.email?.trim();

// Picks retain assignees by login. Display names need not be unique in Plane.
const assignee = (user: PlaneApi.User): IssueActor => ({
  login: user.id,
  name: userName(user) || null,
  avatarUrl: user.avatar_url || null,
});

function author(user: PlaneApi.User | string | null): IssueActor | null {
  if (!user) return null;
  if (typeof user === "string") return { login: user, name: null, avatarUrl: null };
  return { login: userName(user) || user.id, name: null, avatarUrl: user.avatar_url || null };
}

function stateOf(state: PlaneApi.State): IssueState {
  const { group, name } = state;
  return group === "completed" || group === "cancelled"
    ? { name, category: "closed", closeReason: group }
    : { name, category: "open" };
}

const label = (value: PlaneApi.Label) => ({
  name: value.name,
  color: value.color ?? null,
  description: value.description ?? null,
});

function reference(account: PlaneApi.Account, scope: string, sequence: number) {
  const key = `${identifier(scope)}-${sequence}`;
  return { key, displayKey: key, url: `${account.webUrl}/browse/${key}/` };
}

function summary(
  account: PlaneApi.Account,
  scope: string,
  item: PlaneApi.WorkItem,
): TrackerIssueSummary {
  return {
    ...reference(account, scope, item.sequence_id),
    title: item.name,
    state: stateOf(item.state),
    author: author(item.created_by),
    assignees: item.assignees.map(assignee),
    labels: item.labels.map(label),
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    closedAt: item.completed_at ?? null,
    commentCount: 0,
  };
}

const comments = Effect.fn("Plane.comments")(function* (
  account: PlaneApi.Account,
  item: PlaneApi.WorkItem,
  cursor?: string,
) {
  const page = yield* account.comments(item, cursor);
  return {
    comments: page.items.toReversed().map((comment) => ({
      id: comment.id,
      createdAt: comment.created_at,
      author: author(comment.actor),
      body: htmlToMarkdown(comment.comment_html ?? ""),
      url: null,
    })),
    nextCursor: page.nextCursor,
    total: page.total,
  };
});

const selection = Effect.fn("Plane.selection")(function* (
  account: PlaneApi.Account,
  projectId: string,
  input: {
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly assignees?: ReadonlyArray<string> | undefined;
  },
) {
  const result: { labels?: string[]; assignees?: string[] } = {};
  if (input.labels) {
    const choices = input.labels.length ? yield* account.labels(projectId) : [];
    result.labels = [];
    for (const name of input.labels) {
      const matches = choices.filter((value) => same(value.name, name));
      if (matches.length !== 1)
        return yield* PlaneApi.fail(
          "labels",
          `Choose an existing, unique Plane label for "${name}".`,
        );
      result.labels.push(matches[0]!.id);
    }
  }
  if (input.assignees) {
    const choices = input.assignees.length ? yield* account.members(projectId) : [];
    result.assignees = [];
    for (const name of input.assignees) {
      const member = choices.find((user) => user.id === name);
      const matches = member
        ? [member]
        : choices.filter(
            (user) => same(user.display_name?.trim() ?? "", name) || same(user.email ?? "", name),
          );
      if (matches.length !== 1)
        return yield* PlaneApi.fail(
          "assignees",
          `Choose an existing, unique Plane member for "${name}".`,
        );
      result.assignees.push(matches[0]!.id);
    }
  }
  return result;
});

export const make = Effect.gen(function* () {
  const connect = yield* PlaneApi.make;
  const forScope = Effect.fn("Plane.forScope")(function* (scope: string) {
    const account = yield* connect();
    if (!same(scope, `${account.workspace}/${identifier(scope)}`)) {
      return yield* PlaneApi.fail(
        "scope",
        "This project belongs to another Plane workspace.",
        "not-found",
      );
    }
    return account;
  });

  const project = Effect.fn("Plane.project")(function* (scope: string) {
    const account = yield* forScope(scope);
    const projects = yield* account.projectList;
    const found = projects.find((value) => same(value.identifier, identifier(scope)));
    if (!found)
      return yield* PlaneApi.fail(
        "project",
        "This Plane project is no longer available.",
        "not-found",
      );
    return { account, id: found.id, projects };
  });

  const read = Effect.fn("Plane.read")(function* ({ scope, key: input }: IssueTarget) {
    const key = input.toUpperCase();
    if (keyProject(key) !== identifier(scope))
      return yield* PlaneApi.fail(
        "read",
        "The work item key does not match the Plane project.",
        "not-found",
      );
    const account = yield* forScope(scope);
    const item = yield* account.get(key);
    return { account, item, key };
  });

  const tracker: StandaloneIssueTrackerApi = {
    kind: PLANE_KIND,
    standalone: {
      tracker: PLANE_KIND,
      displayName: "Plane",
      host: PLANE_HOST,
      scopeNoun: "project",
      credential: {
        label: "Personal API key",
        helpUrl: "https://developers.plane.so/api-reference/introduction#generating-an-api-key",
        fields: [
          { key: "instance", label: "Instance URL", placeholder: "https://app.plane.so" },
          { key: "workspace", label: "Workspace slug", placeholder: "acme" },
        ],
      },
    },
    capabilities: {
      create: true,
      edit: false,
      comment: true,
      labels: true,
      assignees: true,
      search: true,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
    },
    parseIssueUrl: parsePlaneIssueUrl,
    probeCredential: Effect.fn("Plane.probeCredential")(function* (credential) {
      const account = yield* connect(credential);
      const me = yield* account.me;
      const projects = yield* account.projectList;
      return {
        account: userName(me) || me.id,
        workspace: account.workspace,
        scopes: projects.map((p) => ({
          key: `${account.workspace}/${p.identifier.toUpperCase()}`,
          name: p.name,
        })),
      };
    }),

    getViewer: Effect.fn("Plane.getViewer")(function* () {
      const account = yield* connect();
      return (yield* account.me).id;
    }),

    listIssues: Effect.fn("Plane.listIssues")(function* (input) {
      if (input.involvement === "mentioned")
        return yield* PlaneApi.fail("list", "Plane does not expose a mentions filter.");
      const query = input.query?.trim().toLowerCase();
      const matches = (item: PlaneApi.WorkItem, row: TrackerIssueSummary) => {
        if (input.state !== "all" && input.state !== row.state.category) return false;
        if (
          query &&
          !row.title.toLowerCase().includes(query) &&
          !row.key.toLowerCase().includes(query)
        )
          return false;
        if (input.labels?.some((name) => !row.labels.some((value) => same(value.name, name))))
          return false;
        const assignee = input.assignee;
        if (assignee && !row.assignees.some((value) => same(value.login, assignee))) return false;
        if (input.involvement === "assigned")
          return item.assignees.some((user) => user.id === input.viewer);
        if (input.involvement === "authored") {
          const authorId =
            typeof item.created_by === "string" ? item.created_by : item.created_by?.id;
          return authorId === input.viewer;
        }
        return true;
      };
      // A known key may be thousands of items deep in the project list.
      const prefix = query && keyProject(query);
      if (query && prefix === identifier(input.scope)) {
        const account = yield* forScope(input.scope);
        const found = yield* account.get(query.toUpperCase()).pipe(Effect.result);
        if (found._tag === "Failure") {
          if (found.failure.reason === "not-found") return { items: [], nextCursor: null };
          return yield* found.failure;
        }
        const row = summary(account, input.scope, found.success);
        return { items: matches(found.success, row) ? [row] : [], nextCursor: null };
      }
      const { account, id, projects } = yield* project(input.scope);
      // Skip other projects for a known key, but still search titles for terms like UTF-8.
      if (prefix && projects.some((p) => same(p.identifier, prefix)))
        return { items: [], nextCursor: null };
      const items: TrackerIssueSummary[] = [];
      let cursor = input.cursor;
      // Plane Community does not accept structured filters. Bound the scan and let
      // Load more continue even if a whole slice contained no matching work items.
      for (let i = 0; i < 3; i++) {
        const page = yield* account.list(id, identifier(input.scope), {
          cursor,
          per_page: Math.min(input.limit, 100),
          order_by: input.sort === "updated" ? "-updated_at" : "-created_at",
        });
        for (const item of page.items) {
          const row = summary(account, input.scope, item);
          if (matches(item, row)) items.push(row);
        }
        cursor = page.nextCursor ?? undefined;
        if (items.length || !cursor) break;
      }
      return { items, nextCursor: cursor ?? null };
    }),

    getIssueSummaries: Effect.fn("Plane.getIssueSummaries")(function* ({ scope, keys }) {
      const account = yield* forScope(scope);
      const unique = new Set(
        keys
          .map((value) => value.toUpperCase())
          .filter((key) => keyProject(key) === identifier(scope)),
      );
      const rows = yield* Effect.forEach(
        unique,
        Effect.fnUntraced(function* (key) {
          const result = yield* account.summary(key).pipe(Effect.result);
          if (result._tag === "Success") return [summary(account, scope, result.success)];
          if (result.failure.reason === "not-found") return [];
          if (result.failure.reason === "rate-limited" && result.failure.retryAt !== undefined) {
            const delay = result.failure.retryAt - (yield* Clock.currentTimeMillis);
            return [{ key, retryAfterMs: Math.max(1000, delay) }];
          }
          return yield* result.failure;
        }),
        { concurrency: 4 },
      );
      return rows.flat();
    }),

    getIssueLink: Effect.fn("Plane.getIssueLink")(function* (input) {
      const { account, item } = yield* read(input);
      return { ...reference(account, input.scope, item.sequence_id), title: item.name };
    }),

    getIssue: Effect.fn("Plane.getIssue")(function* (input) {
      const { account, item } = yield* read(input);
      const [states, conversation, viewer] = yield* Effect.all(
        [
          account.states(item.project),
          comments(account, item).pipe(Effect.result),
          account.me.pipe(
            Effect.map((user) => user.id),
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: 3 },
      );
      const page = conversation._tag === "Success" ? conversation.success : null;
      const row = summary(account, input.scope, item);
      return {
        ...row,
        body: htmlToMarkdown(item.description_html ?? ""),
        viewer,
        viewerPermissions: {
          setState: true,
          comment: true,
          edit: false,
          labels: true,
          assignees: true,
        },
        states: states.map(stateOf),
        comments: page?.comments ?? [],
        commentCount: page?.total ?? 0,
        commentsUnavailable: !page,
        commentsCursor: page?.nextCursor ?? null,
        events: [],
        linkedPullRequests: [],
      };
    }),

    getComments: Effect.fn("Plane.getComments")(function* (input) {
      const { account, item } = yield* read(input);
      return yield* comments(account, item, input.cursor);
    }),

    create: Effect.fn("Plane.create")(function* (input) {
      const { account, id } = yield* project(input.scope);
      const created = yield* account.create(id, {
        name: input.title,
        ...(input.body.trim() ? { description_html: markdownToHtml(input.body) } : {}),
        ...(yield* selection(account, id, input)),
      });
      return reference(account, input.scope, created.sequence_id);
    }),

    comment: Effect.fn("Plane.comment")(function* (input) {
      const { account, item, key } = yield* read(input);
      yield* account.change(key, item, { comment_html: markdownToHtml(input.body) }, true);
    }),

    update: Effect.fn("Plane.update")(function* (input) {
      const { account, item, key } = yield* read(input);
      yield* account.change(key, item, yield* selection(account, item.project, input));
    }),

    setState: Effect.fn("Plane.setState")(function* (input) {
      const { account, item, key } = yield* read(input);
      const states = yield* account.states(item.project);
      const choices = states.filter((state) => state.name === input.state);
      if (choices.length !== 1)
        return yield* PlaneApi.fail(
          "setState",
          "Choose a state from this Plane project's workflow.",
        );
      if (item.state.id !== choices[0]!.id)
        yield* account.change(key, item, { state: choices[0]!.id });
    }),

    listCandidates: Effect.fn("Plane.listCandidates")(function* ({ scope }) {
      const { account, id } = yield* project(scope);
      const [labels, members] = yield* Effect.all([account.labels(id), account.members(id)], {
        concurrency: 2,
      });
      return {
        labels: labels.map(label),
        assignees: members.map((user) => ({ id: user.id, ...assignee(user) })),
        truncated: false,
      };
    }),
  };
  return tracker;
});
