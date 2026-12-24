/**
 * Jira as an issue tracker, on Jira Cloud or a Data Center server. A scope is a project key
 * (`ENG`) and an issue key its own (`ENG-123`). A status is closed when its category is Done. An
 * issue moves only along the transitions its workflow offers from where it stands, so those are
 * the states a detail lists.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueEvent,
  IssueInvolvement,
  IssueState,
  IssueViewerPermissions,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import type {
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { adfToMarkdown, hasUnwritableContent, markdownToAdf } from "./adf.ts";
import * as JiraApi from "./JiraApi.ts";
import { hasUnwritableWiki, markdownToWiki, wikiToMarkdown } from "./wikiMarkup.ts";

const CLOUD_FORM = {
  label: "API token",
  helpUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
  fields: [
    { key: "site", label: "Site", placeholder: "yourteam.atlassian.net" },
    { key: "email", label: "Account email", placeholder: "you@example.com" },
  ],
};

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: JiraApi.KIND,
  displayName: "Jira",
  // What Jira issues are filed under; the site or server this one reads is part of the saved
  // credential.
  host: "atlassian.net",
  scopeNoun: "project",
  credential: {
    ...CLOUD_FORM,
    types: [
      { key: "cloud", title: "Jira Cloud", ...CLOUD_FORM },
      {
        key: JiraApi.DATA_CENTER,
        title: "Jira Data Center / Server",
        label: "Personal access token",
        helpUrl: null,
        fields: [{ key: "server", label: "Server URL", placeholder: "https://jira.example.com" }],
      },
    ],
  },
};

/**
 * A site or server as its issue links name it: host and port, then the context path, since one host
 * can serve several Data Center installations (`acme.test/jira-a`, `acme.test/jira-b`).
 */
const workspaceOf = (url: URL, contextPath: string) =>
  `${url.host}${contextPath.replace(/\/+$/u, "")}`;

/**
 * `https://<site>.atlassian.net/browse/<PROJECT>-<n>`, or a Data Center server's, after its context
 * path. Only an issue read through a connected account confirms the workspace is that account's.
 */
export function parseJiraIssueUrl(url: URL) {
  if (JiraApi.serverOrigin(url.href) === null) return null;
  const match = /(?:^|\/)browse\/(([A-Z][A-Z0-9_]*)-[1-9][0-9]*)\/?$/.exec(url.pathname);
  if (match === null) return null;
  const [, key, scope] = match;
  return {
    host: DESCRIPTOR.host,
    workspace: workspaceOf(url, url.pathname.slice(0, match.index)),
    scope: scope!,
    key: key!,
  };
}

/** No reactions or development panel: neither Jira Cloud's nor Data Center's API serves them. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
  internalComments: true,
};

const EVERYTHING: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

/** How a deployment writes rich text and names an assignee. */
interface Dialect {
  readonly deployment: JiraApi.Deployment;
  readonly toMarkdown: (raw: unknown) => string;
  /** Null when the deployment has no form for the text. */
  readonly fromMarkdown: (markdown: string) => unknown;
  /** Whether writing a description from markdown would drop part of what is there. */
  readonly loses: (raw: unknown) => boolean;
  readonly assignee: (id: string | null) => unknown;
}

const CLOUD: Dialect = {
  deployment: "cloud",
  toMarkdown: adfToMarkdown,
  fromMarkdown: markdownToAdf,
  loses: hasUnwritableContent,
  assignee: (id) => (id === null ? null : { accountId: id }),
};

const DATA_CENTER: Dialect = {
  deployment: "datacenter",
  toMarkdown: (raw) => (typeof raw === "string" ? wikiToMarkdown(raw) : ""),
  fromMarkdown: markdownToWiki,
  loses: (raw) => typeof raw === "string" && hasUnwritableWiki(raw),
  assignee: (id) => ({ name: id }),
};

const written = Effect.fn("JiraIssueTracker.written")(function* (
  operation: string,
  text: Dialect,
  markdown: string,
) {
  const body = text.fromMarkdown(markdown);
  if (body === null) {
    return yield* JiraApi.fail(
      operation,
      "failed",
      "Jira cannot show a code block that contains both {code} and {noformat}. Split it into two blocks.",
    );
  }
  return body;
});

const COMMENTS_PAGE = 50;
const CATEGORY_ORDER = ["new", "indeterminate", "done"];

/** Jira writes `+0000` where ISO 8601 has `+00:00`. */
function iso(value: string): string {
  const spelled = value.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2");
  return Option.match(DateTime.make(spelled), {
    onNone: () => value,
    onSome: DateTime.formatIso,
  });
}

const isClosed = (status: JiraApi.JiraStatus) => status.statusCategory?.key === "done";

const toState = (status: JiraApi.JiraStatus): IssueState => ({
  category: isClosed(status) ? "closed" : "open",
  name: status.name,
});

/**
 * The login is the display name, which is all Jira Cloud shows of a person; the account id that
 * filters and writes need is looked up from it inside this adapter.
 */
function toActor(user: JiraApi.JiraUser): IssueActor {
  return {
    ...(user.accountType === "app" ? { isBot: true } : {}),
    login: user.displayName?.trim() || user.accountId,
    name: user.displayName ?? null,
    avatarUrl: user.avatarUrls?.["48x48"] ?? null,
  };
}

const actorOf = (user: JiraApi.JiraUser | null | undefined) =>
  user == null ? null : toActor(user);

function toSummary(
  issue: JiraApi.JiraIssue,
  origin: string,
  commentCount = 0,
): TrackerIssueSummary {
  const { fields } = issue;
  return {
    key: issue.key,
    displayKey: issue.key,
    title: fields.summary,
    url: `${origin}/browse/${issue.key}`,
    author: actorOf(fields.reporter),
    state: toState(fields.status),
    createdAt: iso(fields.created),
    updatedAt: iso(fields.updated),
    closedAt:
      isClosed(fields.status) && fields.resolutiondate != null ? iso(fields.resolutiondate) : null,
    assignees: fields.assignee == null ? [] : [toActor(fields.assignee)],
    labels: (fields.labels ?? []).map((name) => ({ name, color: null })),
    commentCount,
  };
}

/** Where the issue stands and everywhere its workflow lets this account move it, in board order. */
function toStates(issue: JiraApi.JiraIssue): IssueState[] {
  const transitions = issue.transitions ?? [];
  if (transitions.length === 0) return [];
  const byName = new Map(
    [issue.fields.status, ...transitions.map((transition) => transition.to)].map((status) => [
      status.name,
      status,
    ]),
  );
  const rank = (status: JiraApi.JiraStatus) => {
    const index = CATEGORY_ORDER.indexOf(status.statusCategory?.key ?? "");
    return index === -1 ? 1 : index;
  };
  return [...byName.values()].toSorted((a, b) => rank(a) - rank(b)).map(toState);
}

function toComment(comment: JiraApi.JiraComment, issueUrl: string, dialect: Dialect): IssueComment {
  const audience = comment.properties?.find(({ key }) => key === "sd.public.comment")?.value;
  const internal =
    comment.jsdPublic === false ||
    (typeof audience === "object" &&
      audience !== null &&
      "internal" in audience &&
      (audience.internal === true || audience.internal === "true"));
  return {
    id: comment.id,
    author: actorOf(comment.author),
    body: dialect.toMarkdown(comment.body),
    createdAt: iso(comment.created),
    url: `${issueUrl}?focusedCommentId=${comment.id}`,
    ...(internal ? { internal: true } : {}),
  };
}

const words = (value: string | null | undefined) =>
  (value ?? "").split(/\s+/u).filter((word) => word.length > 0);

/** Jira records a resolution beside the status change that closes or reopens an issue. */
function toEvents(histories: ReadonlyArray<JiraApi.JiraHistory>): IssueEvent[] {
  const events: IssueEvent[] = [];
  for (const entry of histories) {
    const add = (kind: IssueEvent["kind"], detail: string | null, suffix: string) =>
      events.push({
        id: `${entry.id}:${suffix}`,
        kind,
        actor: actorOf(entry.author),
        createdAt: iso(entry.created),
        detail: detail?.trim() || null,
      });
    const resolution = entry.items.find((item) => item.field === "resolution");
    for (const [index, item] of entry.items.entries()) {
      const from = item.fromString ?? null;
      const to = item.toString ?? null;
      switch (item.field) {
        case "status":
          add(
            resolution === undefined
              ? "state-changed"
              : resolution.toString != null
                ? "closed"
                : "reopened",
            to,
            `status${index}`,
          );
          break;
        case "labels": {
          const before = new Set(words(from));
          const after = new Set(words(to));
          for (const label of after)
            if (!before.has(label)) add("labeled", label, `label+${label}`);
          for (const label of before)
            if (!after.has(label)) add("unlabeled", label, `label-${label}`);
          break;
        }
        case "assignee":
          if (from !== null) add("unassigned", from, `unassigned${index}`);
          if (to !== null) add("assigned", to, `assigned${index}`);
          break;
        case "summary":
          if (to !== null) add("renamed", to, `summary${index}`);
          break;
      }
    }
  }
  return events;
}

/** A JQL string literal. */
const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

function involvementClause(involvement: IssueInvolvement): string | null {
  switch (involvement) {
    case "assigned":
      return "assignee = currentUser()";
    case "authored":
      return "reporter = currentUser()";
    // Jira cannot search for mentions of a person; watching is the nearest it keeps.
    case "mentioned":
      return "watcher = currentUser()";
    case "all":
      return null;
  }
}

const sameText = (a: string | null | undefined, b: string) =>
  a != null && a.trim().toLowerCase() === b.trim().toLowerCase();

/** An exact id wins over a name, since one person's login can be another's display name. */
const findById = (users: ReadonlyArray<JiraApi.JiraUser>, named: string) =>
  users.find((user) => user.accountId === named);

const findByName = (users: ReadonlyArray<JiraApi.JiraUser>, named: string) =>
  users.find((user) => sameText(user.displayName, named) || sameText(user.emailAddress, named));

const dialectOf = (deployment: JiraApi.Deployment) =>
  deployment === "cloud" ? CLOUD : DATA_CENTER;

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, JiraApi.JiraApi> = Effect.gen(
  function* () {
    const jira = yield* JiraApi.JiraApi;

    const notFound = (operation: string) =>
      JiraApi.fail(
        operation,
        "not-found",
        "Jira has no issue by that key, or this account cannot see it.",
      );

    const projectKey = (scope: string) => scope.trim().toUpperCase();

    const requireKey = (operation: string, key: string) => {
      const trimmed = key.trim().toUpperCase();
      return /^[A-Z][A-Z0-9_]*-[1-9]\d*$/u.test(trimmed)
        ? Effect.succeed(trimmed)
        : Effect.fail(notFound(operation));
    };

    /** The key a write names, refused unless it is one of the bound project's. */
    const requireProjectKey = Effect.fn("JiraIssueTracker.requireProjectKey")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const key = yield* requireKey(operation, input.key);
      const project = projectKey(input.scope);
      if (!key.startsWith(`${project}-`)) {
        return yield* JiraApi.fail(
          operation,
          "failed",
          `${key} does not belong to Jira project ${project}.`,
        );
      }
      return key;
    });

    const exactAssignable = Effect.fn("JiraIssueTracker.exactAssignable")(function* (
      deployment: JiraApi.Deployment,
      target: JiraApi.AssignableTarget,
      named: string,
    ) {
      // Cloud account ids have no whitespace or `@`; Data Center logins have no whitespace.
      if (deployment === "cloud" ? /[\s@]/u.test(named) : /\s/u.test(named)) return undefined;
      const { users } = yield* jira.assignable(target, { accountId: named });
      return findById(users, named);
    });

    /** The account a client named by display name, email or id, among those the target assigns. */
    const accountId = Effect.fn("JiraIssueTracker.accountId")(function* (
      operation: string,
      deployment: JiraApi.Deployment,
      target: JiraApi.AssignableTarget,
      assignees: ReadonlyArray<string>,
    ): Effect.fn.Return<string | null, IssueTrackerError> {
      const [first, ...rest] = assignees;
      if (first === undefined) return null;
      if (rest.length > 0) {
        return yield* JiraApi.fail(operation, "failed", "A Jira issue has one assignee at most.");
      }
      const { users } = yield* jira.assignable(target);
      // An exact id wins across every lookup before falling back to a display name or email.
      const exact = findById(users, first) ?? (yield* exactAssignable(deployment, target, first));
      if (exact !== undefined) return exact.accountId;
      const byName = findByName(users, first) ?? findByName(yield* jira.findUsers(first), first);
      if (byName === undefined) {
        return yield* JiraApi.fail(
          operation,
          "failed",
          "issueKey" in target
            ? `"${first}" cannot be assigned to ${target.issueKey}.`
            : `"${first}" cannot be assigned issues in this Jira project.`,
        );
      }
      return byName.accountId;
    });

    const labelNames = (operation: string, labels: ReadonlyArray<string>) =>
      Effect.forEach(labels, (label) =>
        /\s/u.test(label.trim())
          ? Effect.fail(
              JiraApi.fail(operation, "failed", `A Jira label has no spaces: "${label}".`),
            )
          : Effect.succeed(label.trim()),
      );

    const api: StandaloneIssueTrackerApi = {
      kind: JiraApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: parseJiraIssueUrl,

      probeCredential: (credential) =>
        // In order: `myself` checks a Data Center's version before any request carries the token.
        Effect.all([jira.myself(credential), jira.projects(credential)]).pipe(
          Effect.map(([me, projects]) => {
            const origin = URL.parse(JiraApi.credentialOrigin(credential) ?? "");
            return {
              account: me.displayName?.trim() || me.emailAddress?.trim() || me.accountId,
              workspace: origin === null ? undefined : workspaceOf(origin, origin.pathname),
              scopes: projects.flatMap((project) =>
                project.key.trim() && project.name.trim()
                  ? [{ key: project.key, name: project.name }]
                  : [],
              ),
            };
          }),
        ),

      getViewer: () => jira.myself().pipe(Effect.map((me) => toActor(me).login)),

      listIssues: Effect.fn("JiraIssueTracker.listIssues")(function* (input) {
        const project = projectKey(input.scope);
        return yield* jira.withSession("listIssues", ({ origin }) =>
          Effect.gen(function* () {
            // The filter names a person as issues do; JQL is only exact about an account id.
            const assignee =
              input.assignee === undefined
                ? null
                : ((yield* jira.findUsers(input.assignee)).find((user) =>
                    sameText(user.displayName, input.assignee!),
                  )?.accountId ?? input.assignee);
            // `ENG-12`, `#12` or `12` also asks for that one issue of this project.
            const reference =
              input.query === undefined
                ? null
                : new RegExp(`^(?:${project}-|#)?([1-9]\\d*)$`, "iu").exec(input.query.trim());
            const jql = (withReference: boolean) =>
              [
                `project = ${quoted(project)}`,
                ...(input.state === "all"
                  ? []
                  : [`statusCategory ${input.state === "closed" ? "=" : "!="} Done`]),
                ...[involvementClause(input.involvement)].filter((clause) => clause !== null),
                ...(assignee === null ? [] : [`assignee = ${quoted(assignee)}`]),
                ...(input.labels ?? []).map((label) => `labels = ${quoted(label)}`),
                ...(input.query === undefined
                  ? []
                  : [
                      reference !== null && withReference
                        ? `(text ~ ${quoted(input.query)} OR key = ${quoted(`${project}-${reference[1]}`)})`
                        : `text ~ ${quoted(input.query)}`,
                    ]),
              ].join(" AND ") +
              ` ORDER BY ${input.sort === "created" ? "created" : "updated"} DESC`;
            const run = (withReference: boolean) =>
              jira.search({ jql: jql(withReference), limit: input.limit, pageToken: input.cursor });
            const page = yield* run(true).pipe(
              // Jira refuses the whole query over a key that names no issue.
              Effect.catchIf(
                (error) => reference !== null && error.reason === "failed",
                () => run(false),
              ),
            );
            return {
              items: page.issues.map((issue) => toSummary(issue, origin)),
              nextCursor: page.nextPageToken,
            };
          }),
        );
      }),

      getIssue: Effect.fn("JiraIssueTracker.getIssue")(function* (input) {
        const key = yield* requireKey("getIssue", input.key);
        return yield* jira.withSession("getIssue", ({ origin, deployment }) =>
          Effect.gen(function* () {
            const text = dialectOf(deployment);
            const [issue, page, allowed, me] = yield* Effect.all(
              [
                jira.getIssue(key),
                jira.getComments({ key, startAt: 0, limit: COMMENTS_PAGE }),
                jira
                  .permissions(key, [
                    "TRANSITION_ISSUES",
                    "ADD_COMMENTS",
                    "EDIT_ISSUES",
                    "ASSIGN_ISSUES",
                  ])
                  .pipe(Effect.orElseSucceed(() => null)),
                jira.myself().pipe(Effect.orElseSucceed(() => null)),
              ],
              { concurrency: 4 },
            );
            const summary = toSummary(issue, origin, page.total);
            const projectType = yield* jira
              .projectType(key, issue.fields.project)
              .pipe(Effect.orElseSucceed(() => undefined));
            return {
              ...summary,
              body: text.toMarkdown(issue.fields.description),
              viewer: me === null ? null : toActor(me).login,
              viewerPermissions:
                allowed === null
                  ? EVERYTHING
                  : {
                      setState: allowed["TRANSITION_ISSUES"] === true,
                      comment: allowed["ADD_COMMENTS"] === true,
                      edit: allowed["EDIT_ISSUES"] === true,
                      labels: allowed["EDIT_ISSUES"] === true,
                      assignees: allowed["ASSIGN_ISSUES"] === true,
                    },
              states: toStates(issue),
              comments: page.comments.map((comment) => toComment(comment, summary.url, text)),
              ...(projectType === "service_desk" ? { commentAudiences: true } : {}),
              commentsCursor:
                page.total > page.comments.length ? String(page.comments.length) : null,
              events: toEvents(issue.changelog?.histories ?? []),
              linkedPullRequests: [],
            };
          }),
        );
      }),

      getComments: Effect.fn("JiraIssueTracker.getComments")(function* (input) {
        const key = yield* requireKey("getComments", input.key);
        const startAt = /^\d+$/u.test(input.cursor) ? Number(input.cursor) : 0;
        return yield* jira.withSession("getComments", ({ origin, deployment }) =>
          jira.getComments({ key, startAt, limit: COMMENTS_PAGE }).pipe(
            Effect.map((page) => {
              const text = dialectOf(deployment);
              const read = startAt + page.comments.length;
              return {
                comments: page.comments.map((comment) =>
                  toComment(comment, `${origin}/browse/${key}`, text),
                ),
                nextCursor: page.comments.length > 0 && read < page.total ? String(read) : null,
              };
            }),
          ),
        );
      }),

      create: Effect.fn("JiraIssueTracker.create")(function* (input) {
        const project = projectKey(input.scope);
        return yield* jira.withSession("create", ({ origin, deployment }) =>
          Effect.gen(function* () {
            const text = dialectOf(deployment);
            const [types, labels, assignee] = yield* Effect.all([
              jira.issueTypes(project),
              labelNames("create", input.labels),
              accountId("create", deployment, { project }, input.assignees),
            ]);
            // Jira files nothing without a type; a Task is the one nearly every project has.
            const type =
              types.find((candidate) => candidate.name === "Task") ??
              types.find((candidate) => !candidate.subtask);
            if (type === undefined) {
              return yield* JiraApi.fail(
                "create",
                "failed",
                `Jira project ${project} has no issue type this account can create.`,
              );
            }
            const created = yield* jira.createIssue({
              project: { key: project },
              issuetype: { id: type.id },
              summary: input.title,
              ...(input.body.trim().length === 0
                ? {}
                : { description: yield* written("create", text, input.body) }),
              ...(labels.length === 0 ? {} : { labels }),
              ...(assignee === null ? {} : { assignee: text.assignee(assignee) }),
            });
            return {
              key: created.key,
              displayKey: created.key,
              url: `${origin}/browse/${created.key}`,
            };
          }),
        );
      }),

      comment: Effect.fn("JiraIssueTracker.comment")(function* (input) {
        const key = yield* requireProjectKey("comment", input);
        yield* jira.withSession("comment", ({ deployment }) =>
          written("comment", dialectOf(deployment), input.body).pipe(
            Effect.flatMap((body) => jira.addComment(key, body, input.audience)),
          ),
        );
      }),

      update: Effect.fn("JiraIssueTracker.update")(function* (input) {
        const key = yield* requireProjectKey("update", input);
        yield* jira.withSession("update", ({ deployment }) =>
          Effect.gen(function* () {
            const text = dialectOf(deployment);
            if (input.body !== undefined) {
              const current = yield* jira.getIssue(key);
              if (text.loses(current.fields.description)) {
                return yield* JiraApi.fail(
                  "update",
                  "failed",
                  "This description holds formatting Markdown cannot keep, such as attachments, mentions, panels or colored text. Edit it in Jira.",
                );
              }
            }
            yield* jira.updateIssue(key, {
              ...(input.title === undefined ? {} : { summary: input.title }),
              ...(input.body === undefined
                ? {}
                : { description: yield* written("update", text, input.body) }),
              ...(input.labels === undefined
                ? {}
                : { labels: yield* labelNames("update", input.labels) }),
              ...(input.assignees === undefined
                ? {}
                : yield* accountId("update", deployment, { issueKey: key }, input.assignees).pipe(
                    Effect.map((id) => ({ assignee: text.assignee(id) })),
                  )),
            });
          }),
        );
      }),

      setState: Effect.fn("JiraIssueTracker.setState")(function* (input) {
        const key = yield* requireProjectKey("setState", input);
        yield* jira.withSession("setState", ({ deployment }) =>
          Effect.gen(function* () {
            const issue = yield* jira.getIssue(key);
            if (issue.fields.status.name === input.state) return;
            // Data Center moves often ask for a resolution, which only the transitions route lists.
            const transitions =
              deployment === "cloud" ? (issue.transitions ?? []) : yield* jira.transitions(key);
            const required = (transition: JiraApi.JiraTransition) =>
              Object.entries(transition.fields ?? {}).filter(
                ([, field]) => field.required === true && field.hasDefaultValue !== true,
              );
            // A move's own name picks one of several that reach the same status (Resolve, Cancel).
            const named = transitions.find((transition) => transition.name === input.state);
            const reaching = transitions.filter((transition) => transition.to.name === input.state);
            if (named === undefined && reaching.length > 1) {
              return yield* JiraApi.fail(
                "setState",
                "failed",
                `Several moves reach "${input.state}": ${reaching.map((transition) => `"${transition.name}"`).join(", ")}. Name the move to make.`,
              );
            }
            const wanted = named ?? reaching[0];
            if (wanted === undefined) {
              return yield* JiraApi.fail(
                "setState",
                "failed",
                `This issue's workflow has no move to "${input.state}" from "${issue.fields.status.name}".`,
              );
            }
            // shortcut: a required resolution is filled with the workflow's first, upgrade to ask for it
            const missing = required(wanted);
            const resolutionField = missing.find(([id]) => id === "resolution")?.[1];
            const resolution =
              resolutionField === undefined ? undefined : JiraApi.allowedNames(resolutionField)[0];
            const others = missing.filter(
              ([id]) => id !== "resolution" || resolution === undefined,
            );
            if (others.length > 0) {
              return yield* JiraApi.fail(
                "setState",
                "failed",
                `Moving to "${input.state}" asks for ${others.map(([id, field]) => field.name ?? id).join(", ")}, which Jira only collects in its own screen.`,
              );
            }
            yield* jira.transition(
              key,
              wanted.id,
              resolution === undefined ? undefined : { resolution: { name: resolution } },
            );
          }),
        );
      }),

      listCandidates: (input) =>
        jira.withSession("listCandidates", () =>
          Effect.all(
            [
              // A person search does not need the label catalogue.
              input.query === undefined
                ? jira.labels
                : Effect.succeed({ names: [], truncated: false }),
              jira.assignable(
                { project: projectKey(input.scope) },
                input.query === undefined ? undefined : { query: input.query },
              ),
            ],
            { concurrency: 2 },
          ).pipe(
            Effect.map(([labels, people]) => ({
              labels: labels.names.flatMap((name) =>
                name.trim() ? [{ name, color: null, description: null }] : [],
              ),
              assignees: people.users.map((user) => ({ ...toActor(user), id: user.accountId })),
              // Jira filters each assignable page after reading it, so no page shows the list ended.
              assigneeSearch: true,
              truncated: labels.truncated || people.truncated,
            })),
          ),
        ),
    };
    return api;
  },
);
