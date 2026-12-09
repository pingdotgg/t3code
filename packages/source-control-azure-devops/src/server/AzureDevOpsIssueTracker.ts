/**
 * Azure DevOps work items as an issue tracker, over `az`. Work items belong to a project, so the
 * scope is `organization/project` and every call names the organization. Listing is a WIQL
 * query paged by a `(changedDate, id)` keyset cursor, because WIQL has no offset.
 */
import { ADO_SLOW_WINDOW_MS } from "@t3tools/shared/adoFreshness";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  ISSUE_HISTORY_MAX_ITEMS,
  IssueTrackerKind,
  type AzureDevOpsIssueFilters,
  type IssueActor,
  type IssueBoard,
  type IssueCandidates,
  type IssueCapabilities,
  type IssueChildren,
  type IssueChildTask,
  type IssueEvent,
  type IssueHistory,
  type IssueHistoryTransition,
  type IssueInvolvement,
  type IssueLinkedPullRequest,
  type IssueParent,
  type IssueViewerPermissions,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import {
  boardColumns,
  boardTeams,
  requirementBoard,
  workflowCategory,
} from "./azureDevOpsBoard.ts";
import {
  azureDevOpsReactionType,
  bodyFieldOf,
  closedStateNames,
  attachmentsOf,
  parentIdOf,
  truncatedText,
  workItemStates,
  decodeCommentsJson,
  decodeUpdatesJson,
  decodeWorkItemJson,
  decodeWorkItemsJson,
  pullRequestNumberOf,
  type AzureDevOpsWorkItem,
  type ClosedStates,
} from "./azureDevOpsIssueJson.ts";
import { decodeHistoryPage } from "./azureDevOpsHistory.ts";
import { decodePullRequestJson } from "./azureDevOpsPullRequestJson.ts";

const KIND = IssueTrackerKind.make("azure-devops");

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  // On comments only; a work item itself takes none, and `setReaction` says so.
  reactions: true,
  // Azure has no issue templates. Its work item types are picked here, not by the reader.
  templates: false,
  linkedPullRequests: true,
  events: true,
  search: true,
};

/**
 * Everything granted. Azure states no permission anywhere `az boards` reaches: the answer lives
 * in the security namespaces, behind identity descriptors that would be several calls per work
 * item to resolve. Controls stay live and a viewer who may not use one is told so by Azure.
 */
const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

const REST_API_VERSION = "7.1";
const PAGE_SIZE = 100;
// Process states, board layouts, teams and sprints rarely change and each costs `az` calls, so
// they are kept for the shared slow-data window; an explicit refresh reads them again.
const CLOSED_STATES_TTL = Duration.millis(ADO_SLOW_WINDOW_MS);
const BOARD_TTL = Duration.millis(ADO_SLOW_WINDOW_MS);
const ITERATIONS_TTL = Duration.millis(ADO_SLOW_WINDOW_MS);
const CANDIDATES_TTL = Duration.millis(ADO_SLOW_WINDOW_MS);
/** The Azure DevOps resource `az rest` asks Entra ID for a token for. */
const AZURE_DEVOPS_RESOURCE_ID = "00000000-0000-4000-8000-000000000a06";
const VIEWER_TTL = Duration.hours(1);
/** A failed lookup is retried only after a while, since each `az` call costs seconds. */
const VIEWER_RETRY_AFTER = Duration.minutes(5);
/** Updates are read a page per `az` process, oldest first, so a long history is bounded. */
const UPDATE_PAGE_LIMIT = 5;
/** Each item's history is a separate `az` process, so reads run a few at a time across calls. */
const HISTORY_CONCURRENCY = 4;
/** About three boards' worth of items. */
const HISTORY_CACHE_CAPACITY = 1_000;
/** A history keyed by the item's last change stays right until it changes again. */
const HISTORY_TTL = Duration.hours(12);
const HISTORY_UNKEYED_TTL = Duration.minutes(2);
/** Linked pull requests are read one `az` process each, so a work item's links are bounded. */
const LINKED_PULL_REQUEST_LIMIT = 10;
/** Which work item type a new issue is filed as, in order of preference across the stock processes. */
const CREATE_TYPES = ["Issue", "Bug", "Task", "User Story", "Product Backlog Item"];

/**
 * WIQL refuses a link query that answers more than 20,000 links, and a text over 32,000
 * characters. 100 parents stay far under the text limit and cover 200 children each.
 */
const WIQL_PARENT_LIMIT = 100;
/** `workitemsbatch` takes at most 200 ids. */
const TESTED_BY_LINK = "Microsoft.VSTS.Common.TestedBy-Forward";
const CHILD_LINK_TYPES = ["System.LinkTypes.Hierarchy-Forward", TESTED_BY_LINK] as const;
/** Work item types that sit under a story, whose cards say which one. */
const PARENT_TITLED_TYPES: ReadonlySet<string> = new Set(["bug", "task", "issue", "impediment"]);
const BATCH_ID_LIMIT = 200;
const CHILD_FIELDS = [
  "System.Title",
  "System.State",
  "System.AssignedTo",
  "System.TeamProject",
  "System.WorkItemType",
  "System.Description",
  "Microsoft.VSTS.TCM.ReproSteps",
];
/** What a parent link shows; its text is read when it is opened. */
const PARENT_FIELDS = ["System.Title", "System.State", "System.TeamProject", "System.WorkItemType"];
/**
 * A child's text is read for a whole page of parents at once, so each is cut to this many
 * characters; the task itself still has all of it.
 */
const CHILD_DESCRIPTION_LIMIT = 4000;

const LIST_FIELDS = [
  "System.Id",
  "System.Title",
  "System.State",
  "System.CreatedDate",
  "System.ChangedDate",
  "System.CreatedBy",
  "System.AssignedTo",
  "System.CommentCount",
  "System.Tags",
  "System.TeamProject",
  "Microsoft.VSTS.Common.ClosedDate",
  // For the board. Every stock process defines these (a field the organization lacks would fail
  // the batch), and an item that does not carry one, such as a Task's board column, leaves it out.
  "System.WorkItemType",
  "System.BoardColumn",
  "System.AreaPath",
  "System.IterationPath",
  "System.Parent",
  "Microsoft.VSTS.Common.Priority",
];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
interface ClassificationNode {
  readonly name: string;
  readonly children?: readonly ClassificationNode[] | null | undefined;
}

const ClassificationNode: Schema.Codec<ClassificationNode> = Schema.Struct({
  name: Schema.String,
  children: Schema.optional(Schema.NullOr(Schema.Array(Schema.suspend(() => ClassificationNode)))),
});
const decodeClassification = Schema.decodeUnknownResult(ClassificationNode);

function classificationPaths(root: ClassificationNode) {
  const paths = [root.name];
  function visit(node: ClassificationNode, parentPath: string): void {
    const path = `${parentPath}\\${node.name}`;
    paths.push(path);
    for (const child of node.children ?? []) visit(child, path);
  }
  for (const child of root.children ?? []) visit(child, root.name);
  return paths;
}

function workItemFilterClause(filters: AzureDevOpsIssueFilters | undefined) {
  const clause = (field: string, values: ReadonlyArray<string> | undefined) =>
    values?.length ? ` AND [${field}] IN (${values.map(quoted).join(", ")})` : "";
  return (
    (filters?.iterationPath
      ? ` AND [System.IterationPath] = ${quoted(filters.iterationPath)}`
      : "") +
    clause("System.WorkItemType", filters?.workItemType) +
    clause("System.AreaPath", filters?.areaPath)
  );
}

const decodeWiql = Schema.decodeUnknownResult(
  Schema.Struct({
    workItems: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.Int })))),
  }),
);
/** A `WorkItemLinks` answer: a row per source with no `rel`, and a row per link. */
const decodeWiqlLinks = Schema.decodeUnknownResult(
  Schema.Struct({
    workItemRelations: Schema.optional(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            rel: Schema.optional(Schema.NullOr(Schema.String)),
            source: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
            target: Schema.Struct({ id: Schema.Int }),
          }),
        ),
      ),
    ),
  }),
);
const decodeChildPage = Schema.decodeUnknownResult(
  Schema.Struct({ value: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))) }),
);
const decodeChildEntry = Schema.decodeUnknownResult(
  Schema.Struct({
    id: Schema.Int,
    fields: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          "System.Title": Schema.optional(Schema.NullOr(Schema.String)),
          "System.State": Schema.optional(Schema.NullOr(Schema.String)),
          "System.TeamProject": Schema.optional(Schema.NullOr(Schema.String)),
          "System.WorkItemType": Schema.optional(Schema.NullOr(Schema.String)),
          "System.Description": Schema.optional(Schema.NullOr(Schema.String)),
          "Microsoft.VSTS.TCM.ReproSteps": Schema.optional(Schema.NullOr(Schema.String)),
          "System.AssignedTo": Schema.optional(
            Schema.NullOr(
              Schema.Union([
                Schema.Struct({
                  displayName: Schema.optional(Schema.NullOr(Schema.String)),
                  uniqueName: Schema.optional(Schema.NullOr(Schema.String)),
                  imageUrl: Schema.optional(Schema.NullOr(Schema.String)),
                }),
                Schema.String,
              ]),
            ),
          ),
        }),
      ),
    ),
  }),
);
const decodeTypes = Schema.decodeUnknownResult(
  Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        isDisabled: Schema.optional(Schema.Boolean),
        states: Schema.optional(
          Schema.Array(Schema.Struct({ name: Schema.String, category: Schema.String })),
        ),
      }),
    ),
  }),
);
const decodeTags = Schema.decodeUnknownResult(
  Schema.Struct({ value: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);
const decodeTeams = Schema.decodeUnknownResult(
  Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
);
const decodeTeamIterations = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Struct({
      path: Schema.String,
      name: Schema.optional(Schema.String),
      attributes: Schema.optional(
        Schema.Struct({
          startDate: Schema.optional(Schema.NullOr(Schema.String)),
          finishDate: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);
const decodeConnectionData = Schema.decodeUnknownResult(
  Schema.Struct({
    authenticatedUser: Schema.Struct({
      properties: Schema.optional(
        Schema.Struct({
          Account: Schema.optional(Schema.Struct({ $value: Schema.optional(Schema.String) })),
        }),
      ),
    }),
  }),
);
const decodeCursorIterations = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeMembers = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Struct({
      identity: Schema.Struct({
        uniqueName: Schema.String,
        displayName: Schema.optional(Schema.NullOr(Schema.String)),
        imageUrl: Schema.optional(Schema.NullOr(Schema.String)),
        isContainer: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    }),
  ),
);
const decodeUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

/** The parts of an `organization/project` scope, as the organization URL and the project name. */
function parseScope(
  host: string,
  scope: string,
): { readonly organization: string; readonly project: string } | null {
  const parts = scope.split("/").flatMap((part) => part.trim() || []);
  // `az` replaces a value starting with `@` by the contents of that local file.
  if (parts.some((part) => part.startsWith("@"))) return null;
  // A legacy organization is its hostname, so its scope may be the project alone.
  if (host.toLowerCase().endsWith(".visualstudio.com")) {
    const project = parts.length === 1 || parts.length === 2 ? parts.at(-1) : undefined;
    return project === undefined ? null : { organization: `https://${host}`, project };
  }
  if (parts.length !== 2) return null;
  const [organization, project] = parts as [string, string];
  return { organization: `https://${host}/${encodeURIComponent(organization)}`, project };
}

function parseNumber(key: string): number | null {
  return /^[1-9]\d{0,9}$/.test(key) ? Number(key) : null;
}

function chunked<A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

function childAssignee(
  value:
    | string
    | {
        readonly uniqueName?: string | null | undefined;
        readonly displayName?: string | null | undefined;
        readonly imageUrl?: string | null | undefined;
      }
    | null
    | undefined,
): ReadonlyArray<IssueActor> {
  if (value === null || value === undefined) return [];
  const text = (candidate: string | null | undefined) => candidate?.trim() || null;
  if (typeof value === "string") {
    const login = text(value);
    return login === null ? [] : [{ login, name: null, avatarUrl: null }];
  }
  const login = text(value.uniqueName) ?? text(value.displayName);
  return login === null
    ? []
    : [{ login, name: text(value.displayName), avatarUrl: text(value.imageUrl) }];
}

/** WIQL string literals are single-quoted and escape a quote by doubling it. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The search text's WIQL clause. A work item ID, bare or written with a hash or a board's
 * prefix and hash as commits do, also matches that item exactly; other text matches titles.
 */
export function searchClause(text: string): string {
  const query = text.trim();
  if (query.length === 0) return "";
  const id = /^(?:[a-z]+)?#?(\d{1,10})$/i.exec(query)?.[1];
  const title = `[System.Title] CONTAINS ${quoted(query)}`;
  if (id === undefined || Number(id) > 2_147_483_647) return ` AND ${title}`;
  return ` AND ([System.Id] = ${Number(id)} OR ${title})`;
}

/**
 * `@Me` matches nothing in an organization whose identities were migrated, while a substring
 * match on the account's unique name still finds the work. Both are kept so that either
 * form of the identity matches; without a resolved name only `@Me` remains.
 */
function viewerClause(field: string, viewer: string | null): string {
  const me = `${field} = @Me`;
  return viewer === null ? ` AND ${me}` : ` AND (${me} OR ${field} CONTAINS ${quoted(viewer)})`;
}

/** Mine in any of the chosen ways, which is wider than each way alone. */
function involvementsClause(
  involvements: ReadonlyArray<"assigned" | "authored">,
  viewer: string | null,
): string {
  const parts = [...new Set(involvements)].map((way) =>
    involvementClause(way, viewer).replace(/^ AND /, ""),
  );
  return parts.length === 0 ? "" : ` AND (${parts.join(" OR ")})`;
}

export function involvementClause(involvement: IssueInvolvement, viewer: string | null): string {
  switch (involvement) {
    case "assigned":
      return viewerClause("[System.AssignedTo]", viewer);
    case "authored":
      return viewerClause("[System.CreatedBy]", viewer);
    // WIQL over REST has no way to ask who was mentioned (`@RecentMentions` is a web portal
    // macro), so a mention filter has nothing to narrow by.
    case "mentioned":
    case "all":
      return "";
  }
}

export function stateClause(
  state: "all" | "open" | "closed",
  closedStates: ClosedStates,
  openIncludesResolved = false,
): string {
  const closed = `(${[...closedStates].map(quoted).join(", ")})`;
  switch (state) {
    case "open": {
      // The board's open includes Resolved work; every other listing keeps it closed.
      const finished = openIncludesResolved
        ? [...closedStates].filter((name) => !closedStates.resolved?.has(name))
        : [...closedStates];
      return finished.length === 0
        ? ""
        : ` AND [System.State] NOT IN (${finished.map(quoted).join(", ")})`;
    }
    case "closed":
      return ` AND [System.State] IN ${closed}`;
    case "all":
      return "";
  }
}

/** The last row's sort key, with the resolved sprint paths for a team-filtered listing. */
function parseCursor(cursor: string) {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\|([1-9]\d{0,9})(?:\|(.+))?$/.exec(cursor);
  if (match === null) return null;
  const position = { date: match[1]!, id: Number(match[2]) };
  if (match[3] === undefined) return { ...position, iterations: undefined };
  const iterations = decodeCursorIterations(match[3]);
  return Result.isSuccess(iterations) ? { ...position, iterations: iterations.success } : null;
}

function reasonFor(error: AzureDevOpsCli.AzureDevOpsCliError): IssueTrackerError["reason"] {
  switch (error._tag) {
    case "AzureDevOpsCliUnavailableError":
      return "missing-tool";
    case "AzureDevOpsCliAuthenticationError":
      return "unauthenticated";
    case "AzureDevOpsCliRateLimitError":
      return "rate-limited";
    case "AzureDevOpsPullRequestNotFoundError":
      return "not-found";
    default:
      return "failed";
  }
}

export const make: Effect.Effect<
  IssueTrackerApi,
  never,
  AzureDevOpsCli.AzureDevOpsCli | FileSystem.FileSystem
> = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const fs = yield* FileSystem.FileSystem;

  const fail = (operation: string) => (error: AzureDevOpsCli.AzureDevOpsCliError) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: reasonFor(error),
      detail: error.detail,
      cause: error,
    });

  const refused = (operation: string, detail: string, cause?: unknown) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: "failed",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const unreadable = (operation: string, cause: unknown) =>
    refused(operation, `Azure DevOps returned an unreadable ${operation} response.`, cause);

  const notFound = (operation: string) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: "not-found",
      detail: "Azure DevOps could not find the requested work item.",
    });

  const scoped = (
    operation: string,
    input: { readonly host: string; readonly scope: string },
  ): Effect.Effect<
    { readonly organization: string; readonly project: string },
    IssueTrackerError
  > => {
    const parsed = parseScope(input.host, input.scope);
    return parsed === null
      ? Effect.fail(refused(operation, "An Azure DevOps scope is named `organization/project`."))
      : Effect.succeed(parsed);
  };

  const run = (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  }) =>
    azure
      .execute({
        cwd: input.cwd,
        args: [...input.args, "--only-show-errors", "--output", "json"],
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      })
      .pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.mapError(fail(input.operation)),
      );

  const read = <A>(input: {
    readonly cwd: string;
    readonly operation: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
    readonly decode: (raw: string) => Result.Result<A, unknown>;
  }): Effect.Effect<A, IssueTrackerError> =>
    run(input).pipe(
      Effect.flatMap((raw) => {
        const decoded = input.decode(raw);
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(unreadable(input.operation, decoded.failure));
      }),
    );

  const decodeAs =
    <A>(schema: (value: unknown) => Result.Result<A, unknown>) =>
    (raw: string): Result.Result<A, unknown> =>
      Result.flatMap(decodeUnknown(raw), schema);

  /** A `wit` REST route, addressed by resource and route parameters rather than by URL. */
  const invokeArgs = (input: {
    readonly organization: string;
    readonly project: string;
    /** `wit` unless named; the board reads use `work` and `core`. */
    readonly area?: string;
    /** The route parameter that names the project, which `core` spells `projectId`. */
    readonly projectParameter?: string;
    readonly resource: string;
    readonly route?: ReadonlyArray<string>;
    readonly query?: ReadonlyArray<string>;
    readonly method?: string;
    readonly apiVersion?: string;
  }) => [
    "devops",
    "invoke",
    "--detect",
    "false",
    "--organization",
    input.organization,
    "--area",
    input.area ?? "wit",
    "--resource",
    input.resource,
    "--api-version",
    input.apiVersion ?? REST_API_VERSION,
    "--route-parameters",
    `${input.projectParameter ?? "project"}=${input.project}`,
    ...(input.route ?? []),
    ...(input.query === undefined || input.query.length === 0
      ? []
      : ["--query-parameters", ...input.query]),
    ...(input.method === undefined ? [] : ["--http-method", input.method]),
  ];

  /** A request with a body, which `az devops invoke` only takes from a file. */
  const invokeWithBody = Effect.fn("AzureDevOpsIssueTracker.invokeWithBody")(function* (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly args: ReadonlyArray<string>;
    readonly body: unknown;
  }) {
    const unwritable = (cause: unknown) =>
      refused(input.operation, "Could not write the Azure DevOps request body.", cause);
    const file = yield* fs
      .makeTempFileScoped({ prefix: "t3-azure-issue-" })
      .pipe(Effect.mapError(unwritable));
    yield* fs.writeFileString(file, encodeJson(input.body)).pipe(Effect.mapError(unwritable));
    return yield* run({
      cwd: input.cwd,
      operation: input.operation,
      args: [...input.args, "--in-file", file, "--media-type", "application/json"],
    });
  }, Effect.scoped);

  const workItemTypes = (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly organization: string;
    readonly project: string;
  }) =>
    read({
      cwd: input.cwd,
      operation: input.operation,
      // Form layouts can exceed the CLI output cap; only workflow metadata is needed.
      args: [
        ...invokeArgs({ ...input, resource: "workitemtypes" }),
        "--query",
        "{value: value[].{name: name, isDisabled: isDisabled || `false`, states: (states || `[]`)[].{name: name, category: category}}}",
      ],
      decode: decodeAs(decodeTypes),
    }).pipe(Effect.map((types) => types.value));

  const readWorkItemFilters = (cwd: string, scope: { organization: string; project: string }) => {
    const operation = "listWorkItemFilters";
    const paths = (kind: "iteration" | "area") =>
      read({
        cwd,
        operation,
        args: [
          "boards",
          kind,
          "project",
          "list",
          "--detect",
          "false",
          "--organization",
          scope.organization,
          "--project",
          scope.project,
          "--depth",
          "14",
        ],
        decode: decodeAs(decodeClassification),
      }).pipe(Effect.map(classificationPaths));
    return Effect.all(
      {
        iterationPath: paths("iteration"),
        areaPath: paths("area"),
        workItemType: workItemTypes({ cwd, ...scope, operation }).pipe(
          Effect.map((types) => types.filter((type) => !type.isDisabled).map((type) => type.name)),
        ),
      },
      { concurrency: 3 },
    ).pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "Azure DevOps iteration, area, and work item type choices could not be read.",
        ).pipe(Effect.as(undefined)),
      ),
    );
  };

  /**
   * The signed-in account's unique name, or null when it cannot be read, so a listing falls
   * back to `@Me`. Read-only, through the same `az` sign-in the other reads use.
   */
  const viewerReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, organization] = JSON.parse(key) as [string, string];
      return read({
        cwd,
        operation: "listIssues",
        args: [
          "rest",
          "--method",
          "get",
          "--resource",
          AZURE_DEVOPS_RESOURCE_ID,
          "--url",
          `${organization.replace(/\/+$/u, "")}/_apis/connectionData?api-version=7.1-preview`,
        ],
        decode: decodeAs(decodeConnectionData),
      }).pipe(
        Effect.map((data) => data.authenticatedUser.properties?.Account?.$value?.trim() || null),
        Effect.orElseSucceed(() => null),
      );
    },
    {
      capacity: 64,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? VIEWER_TTL : VIEWER_RETRY_AFTER,
    },
  );

  const readCurrentIterationRowsUncached = (
    cwd: string,
    scope: { organization: string; project: string },
    teamId: string,
  ) =>
    read({
      cwd,
      operation: "listIssues",
      args: [
        "boards",
        "iteration",
        "team",
        "list",
        "--detect",
        "false",
        "--organization",
        scope.organization,
        "--project",
        scope.project,
        "--team",
        teamId,
        "--timeframe",
        "current",
      ],
      decode: decodeAs(decodeTeamIterations),
    });

  /** Every sprint the team has, past and future, with its dates where they are set. Read-only. */
  const readTeamIterationSchedule = (
    cwd: string,
    scope: { organization: string; project: string },
    teamId: string,
  ) =>
    read({
      cwd,
      operation: "listCandidates",
      args: [
        "boards",
        "iteration",
        "team",
        "list",
        "--detect",
        "false",
        "--organization",
        scope.organization,
        "--project",
        scope.project,
        "--team",
        teamId,
      ],
      decode: decodeAs(decodeTeamIterations),
    }).pipe(
      Effect.map((rows) =>
        rows.flatMap((row) => {
          const path = row.path.trim();
          const name = row.name?.trim() || path.split("\\").at(-1);
          if (!path || !name) return [];
          const startDate = row.attributes?.startDate?.trim();
          const finishDate = row.attributes?.finishDate?.trim();
          return [
            {
              name,
              path,
              ...(startDate ? { startDate } : {}),
              ...(finishDate ? { finishDate } : {}),
            },
          ];
        }),
      ),
    );

  // A team's current sprint moves at the sprint boundary; every listing of the sprint asks for it.
  const currentIterationReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, organization, project, teamId] = JSON.parse(key) as [
        string,
        string,
        string,
        string,
      ];
      return readCurrentIterationRowsUncached(cwd, { organization, project }, teamId);
    },
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? ITERATIONS_TTL : Duration.zero),
    },
  );
  const currentIterationKey = (
    cwd: string,
    scope: { organization: string; project: string },
    teamId: string,
  ) => encodeJson([cwd, scope.organization, scope.project, teamId]);
  const readCurrentIterationRows = (
    cwd: string,
    scope: { organization: string; project: string },
    teamId: string,
  ) => Cache.get(currentIterationReads, currentIterationKey(cwd, scope, teamId));

  const readCurrentIterations = (
    cwd: string,
    scope: { organization: string; project: string },
    teamId: string,
  ) =>
    readCurrentIterationRows(cwd, scope, teamId).pipe(
      Effect.map((iterations) => iterations.map(({ path }) => path)),
    );

  // Shares one in-flight workflow read per project; only a success replaces the cached states.
  const workflowReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, organization, project] = JSON.parse(key) as [string, string, string];
      return workItemTypes({ cwd, organization, project, operation: "listIssues" }).pipe(
        Effect.map(closedStateNames),
        Effect.tap((closed) => Cache.set(listClosedStates, key, closed)),
      );
    },
    { capacity: Infinity, timeToLive: () => Duration.zero },
  );
  // Each `az` call costs seconds of startup, and a project's states rarely change.
  const listClosedStates: Cache.Cache<string, ClosedStates, IssueTrackerError> =
    yield* Cache.makeWith((key: string) => Cache.get(workflowReads, key), {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? CLOSED_STATES_TTL : Duration.zero),
    });

  /**
   * Each team's requirement-board columns and every type's states, read-only. The board name is
   * read from the first team, since a process names its backlog boards the same for every team.
   * A team or board that cannot be read leaves its columns out; the types are required.
   */
  const boardReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, organization, project] = JSON.parse(key) as [string, string, string];
      const operation = "getBoard";
      const scope = { organization, project };
      const json = <A>(
        args: ReadonlyArray<string>,
        decode: (value: unknown) => Result.Result<A, unknown>,
      ) => read({ cwd, operation, args, decode: decodeAs(decode) });
      const teams = json(
        invokeArgs({
          ...scope,
          area: "core",
          resource: "teams",
          projectParameter: "projectId",
          apiVersion: "7.1-preview",
          query: ["$top=100"],
        }),
        boardTeams,
      );
      const columnsOf = (team: string, board: string) =>
        json(
          invokeArgs({
            ...scope,
            area: "work",
            resource: "columns",
            route: [`team=${team}`, `board=${board}`],
          }),
          boardColumns,
        ).pipe(
          Effect.map((columns) => ({ name: team, columns })),
          Effect.orElseSucceed(() => null),
        );
      const teamColumns = teams.pipe(
        Effect.flatMap((names) => {
          const first = names[0];
          if (first === undefined) return Effect.succeed([]);
          return json(
            invokeArgs({ ...scope, area: "work", resource: "boards", route: [`team=${first}`] }),
            requirementBoard,
          ).pipe(
            Effect.flatMap((board) =>
              board === null
                ? Effect.succeed([])
                : Effect.forEach(names, (team) => columnsOf(team, board), { concurrency: 4 }),
            ),
          );
        }),
        Effect.map((rows) =>
          rows.flatMap((row) => (row === null || row.columns.length === 0 ? [] : [row])),
        ),
        Effect.catch(() =>
          Effect.logWarning("Azure DevOps board columns could not be read.").pipe(Effect.as([])),
        ),
      );
      const types = workItemTypes({ cwd, organization, project, operation }).pipe(
        Effect.map((all) =>
          all.flatMap((type) => {
            const name = type.name.trim();
            if (type.isDisabled || name.length === 0) return [];
            const states = (type.states ?? []).flatMap((state) =>
              state.name.trim()
                ? [{ name: state.name.trim(), category: workflowCategory(state.category) }]
                : [],
            );
            return [{ name, states }];
          }),
        ),
      );
      return Effect.all({ teams: teamColumns, types }, { concurrency: 2 }).pipe(
        Effect.map((board): IssueBoard => board),
      );
    },
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? BOARD_TTL : Duration.zero),
    },
  );

  const workItem = (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly organization: string;
    readonly project: string;
    readonly number: number;
    readonly closed: ClosedStates;
  }): Effect.Effect<AzureDevOpsWorkItem, IssueTrackerError> =>
    read({
      cwd: input.cwd,
      operation: input.operation,
      args: [
        "boards",
        "work-item",
        "show",
        "--detect",
        "false",
        "--organization",
        input.organization,
        "--id",
        String(input.number),
        "--expand",
        "relations",
      ],
      decode: (raw) => decodeWorkItemJson(raw, input.closed),
    }).pipe(
      Effect.filterOrFail(
        (item) => item !== null,
        () => notFound(input.operation),
      ),
      // `az` addresses a work item by organization and id alone, so one from another project
      // answers too; the scope names a project, and an item outside it is not this scope's.
      Effect.filterOrFail(
        (item) => item.project?.toLowerCase() === input.project.toLowerCase(),
        () => notFound(input.operation),
      ),
    );

  /** The work item as `az` addresses it, or a not-found for a key that names no id. */
  const target = (
    operation: string,
    input: { readonly host: string; readonly scope: string; readonly key: string },
  ) =>
    scoped(operation, input).pipe(
      Effect.flatMap((scope) => {
        const number = parseNumber(input.key);
        return number === null
          ? Effect.fail(notFound(operation))
          : Effect.succeed({ ...scope, number });
      }),
    );

  /** Newest first, so the first page is the current discussion and a cursor leads to older ones. */
  const comments = (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly organization: string;
    readonly project: string;
    readonly number: number;
    readonly cursor?: string | undefined;
  }) =>
    read({
      cwd: input.cwd,
      operation: input.operation,
      args: invokeArgs({
        ...input,
        resource: "comments",
        route: [`workItemId=${input.number}`],
        apiVersion: "7.1-preview",
        query: [
          `$top=${PAGE_SIZE}`,
          "order=desc",
          "$expand=reactions",
          "api-version=7.1-preview.4",
          ...(input.cursor === undefined ? [] : [`continuationToken=${input.cursor}`]),
        ],
      }),
      decode: decodeCommentsJson,
    }).pipe(Effect.map((page) => ({ ...page, comments: page.comments.toReversed() })));

  const updates = Effect.fn("AzureDevOpsIssueTracker.updates")(function* (input: {
    readonly cwd: string;
    readonly organization: string;
    readonly project: string;
    readonly number: number;
    readonly closed: ClosedStates;
  }) {
    const events: IssueEvent[] = [];
    for (let page = 0; page < UPDATE_PAGE_LIMIT; page += 1) {
      const answer = yield* read({
        cwd: input.cwd,
        operation: "getIssue",
        args: invokeArgs({
          ...input,
          resource: "updates",
          route: [`id=${input.number}`],
          query: [`$top=${PAGE_SIZE}`, ...(page === 0 ? [] : [`$skip=${page * PAGE_SIZE}`])],
        }),
        decode: (raw) => decodeUpdatesJson(raw, input.closed),
      });
      events.push(...answer.events);
      if (answer.count < PAGE_SIZE) break;
    }
    return events;
  });

  /**
   * One item's replayed history, every page of its updates up to the same bound the detail
   * reads. Kept per item and per last change, so a board opened again reads only what moved.
   */
  // Shared by every history read, so a board's batches arriving together still run a few `az`
  // processes at a time; a copy already kept never waits for a permit.
  const historyPermits = yield* Semaphore.make(HISTORY_CONCURRENCY);
  const historyReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, organization, project, id] = JSON.parse(key) as [string, string, string, number];
      const lookup = Effect.gen(function* () {
        const transitions: IssueHistoryTransition[] = [];
        let storyPoints: number | null | undefined;
        let effort: number | null | undefined;
        let revisionCount = 0;
        let truncated = false;
        for (let page = 0; page < UPDATE_PAGE_LIMIT; page += 1) {
          const answer = yield* read({
            cwd,
            operation: "getHistory",
            args: invokeArgs({
              organization,
              project,
              resource: "updates",
              route: [`id=${id}`],
              query: [`$top=${PAGE_SIZE}`, ...(page === 0 ? [] : [`$skip=${page * PAGE_SIZE}`])],
            }),
            decode: decodeHistoryPage,
          });
          transitions.push(...answer.transitions);
          revisionCount += answer.count;
          if (answer.storyPoints !== undefined) storyPoints = answer.storyPoints;
          if (answer.effort !== undefined) effort = answer.effort;
          if (answer.count < PAGE_SIZE) break;
          truncated = page === UPDATE_PAGE_LIMIT - 1;
        }
        return {
          key: String(id),
          revisionCount,
          transitions,
          ...(storyPoints === undefined || storyPoints === null ? {} : { storyPoints }),
          ...(effort === undefined || effort === null ? {} : { effort }),
          ...(truncated ? { truncated: true } : {}),
        } satisfies IssueHistory;
      });
      return historyPermits.withPermits(1)(lookup);
    },
    {
      capacity: HISTORY_CACHE_CAPACITY,
      timeToLive: (exit, key) =>
        Exit.isFailure(exit)
          ? Duration.zero
          : // Without the listing's change time the copy cannot tell it is stale, so it is short-lived.
            (JSON.parse(key) as ReadonlyArray<unknown>)[4] === null
            ? HISTORY_UNKEYED_TTL
            : HISTORY_TTL,
    },
  );

  const linkedPullRequests = (input: {
    readonly cwd: string;
    readonly organization: string;
    readonly item: AzureDevOpsWorkItem;
  }): Effect.Effect<ReadonlyArray<IssueLinkedPullRequest>, IssueTrackerError> => {
    const numbers = [
      ...new Set(input.item.relations.flatMap((relation) => pullRequestNumberOf(relation) ?? [])),
    ].slice(0, LINKED_PULL_REQUEST_LIMIT);
    return Effect.forEach(
      numbers,
      (number) =>
        read({
          cwd: input.cwd,
          operation: "getIssue",
          args: [
            "repos",
            "pr",
            "show",
            "--detect",
            "false",
            "--organization",
            input.organization,
            "--id",
            String(number),
          ],
          decode: decodePullRequestJson,
        }).pipe(
          Effect.map((pullRequest) =>
            pullRequest === null || pullRequest.location === null
              ? []
              : [
                  {
                    repository: `${pullRequest.location.project}/${pullRequest.location.repository}`,
                    number: pullRequest.number,
                    title: pullRequest.title,
                    url: pullRequest.url,
                    state: pullRequest.state,
                    isDraft: pullRequest.isDraft,
                    // Azure links a pull request to a work item but never says whether completing
                    // it resolves the item; that lives in a completion option nothing reports.
                    closesIssue: false,
                  },
                ],
          ),
          // A link to a pull request this account cannot see is left out, not a failed detail.
          Effect.catchIf(
            (error) => error.reason === "not-found",
            () => Effect.succeed([]),
          ),
        ),
      { concurrency: 2 },
    ).pipe(Effect.map((links) => links.flat()));
  };

  /**
   * The work item this one sits under, for a link at the top of its detail. Only ever an extra:
   * a parent that cannot be read, or lives in another project, is left out rather than failing.
   */
  const parentOf = (input: {
    readonly cwd: string;
    readonly organization: string;
    readonly project: string;
    readonly item: AzureDevOpsWorkItem;
    readonly closed: ClosedStates;
  }): Effect.Effect<IssueParent | undefined> => {
    const id = parentIdOf(input.item.relations);
    if (id === null) return Effect.undefined;
    return invokeWithBody({
      cwd: input.cwd,
      operation: "getIssue",
      args: invokeArgs({ ...input, resource: "workitemsbatch", method: "POST" }),
      body: { ids: [id], fields: PARENT_FIELDS, errorPolicy: "Omit" },
    }).pipe(
      Effect.map((raw): IssueParent | undefined => {
        const page = decodeAs(decodeChildPage)(raw);
        if (!Result.isSuccess(page)) return undefined;
        const entry = decodeChildEntry(page.success.value?.[0]);
        if (!Result.isSuccess(entry) || entry.success.id !== id) return undefined;
        const fields = entry.success.fields;
        const title = fields?.["System.Title"]?.trim();
        const project = fields?.["System.TeamProject"]?.trim();
        if (!title || project?.toLowerCase() !== input.project.toLowerCase()) return undefined;
        const stateName = fields?.["System.State"]?.trim() || "New";
        const workItemType = fields?.["System.WorkItemType"]?.trim();
        return {
          key: String(id),
          displayKey: `#${id}`,
          title,
          url: `${input.organization}/${encodeURIComponent(input.project)}/_workitems/edit/${id}`,
          state: {
            category: input.closed.has(stateName.toLowerCase()) ? "closed" : "open",
            name: stateName,
          },
          ...(workItemType ? { workItemType } : {}),
        };
      }),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const update = (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly organization: string;
    readonly number: number;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  }) =>
    run({
      cwd: input.cwd,
      operation: input.operation,
      args: [
        "boards",
        "work-item",
        "update",
        "--detect",
        "false",
        "--organization",
        input.organization,
        "--id",
        String(input.number),
        ...input.args,
      ],
      stdin: input.stdin,
    }).pipe(Effect.asVoid);

  /** Azure keeps tags as one `; `-joined field and takes exactly one assignee. */
  const fieldArgs = (
    operation: string,
    input: {
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly assignees?: ReadonlyArray<string> | undefined;
    },
  ): Effect.Effect<ReadonlyArray<string>, IssueTrackerError> => {
    if ((input.assignees?.length ?? 0) > 1) {
      return Effect.fail(refused(operation, "An Azure DevOps work item has one assignee at most."));
    }
    const fields = [
      ...(input.labels === undefined ? [] : [["System.Tags", input.labels.join("; ")] as const]),
      ...(input.assignees === undefined
        ? []
        : [["System.AssignedTo", input.assignees[0] ?? ""] as const]),
    ];
    // `az` reads `field=@path` as that local file, and a field value has no stdin to go through.
    if (fields.some(([, value]) => value.startsWith("@"))) {
      return Effect.fail(
        refused(operation, "Azure DevOps takes no label or assignee that starts with `@`."),
      );
    }
    return Effect.succeed(fields.map(([name, value]) => `${name}=${value}`));
  };

  const readCandidates = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly scope: string;
  }): Effect.Effect<IssueCandidates, IssueTrackerError> =>
    scoped("listCandidates", input).pipe(
      Effect.flatMap((scope) =>
        Effect.all(
          [
            readWorkItemFilters(input.cwd, scope),
            read({
              cwd: input.cwd,
              operation: "listCandidates",
              args: invokeArgs({ ...scope, resource: "tags" }),
              decode: decodeAs(decodeTags),
            }).pipe(
              Effect.map((tags) =>
                tags.value.map((tag) => ({ name: tag.name, color: null, description: null })),
              ),
            ),
            // Nothing in `az boards` lists who a work item may go to; the project's teams are
            // the nearest thing, read a handful at a time.
            read({
              cwd: input.cwd,
              operation: "listCandidates",
              args: [
                "devops",
                "team",
                "list",
                "--detect",
                "false",
                "--organization",
                scope.organization,
                "--project",
                scope.project,
                "--query",
                "[].{id:id,name:name}",
              ],
              decode: decodeAs(decodeTeams),
            }).pipe(
              Effect.flatMap((teams) =>
                Effect.forEach(
                  teams.slice(0, 10),
                  (team) =>
                    read({
                      cwd: input.cwd,
                      operation: "listCandidates",
                      args: [
                        "devops",
                        "team",
                        "list-member",
                        "--detect",
                        "false",
                        "--organization",
                        scope.organization,
                        "--project",
                        scope.project,
                        "--team",
                        team.id,
                        "--top",
                        String(PAGE_SIZE),
                      ],
                      decode: decodeAs(decodeMembers),
                    }),
                  { concurrency: 3 },
                ).pipe(Effect.map((members) => ({ teams, members }))),
              ),
              Effect.map(({ teams, members }) => {
                const byLogin = new Map<
                  string,
                  { id: string; login: string; name: string | null; avatarUrl: string | null }
                >();
                for (const { identity } of members.flat()) {
                  const login = identity.uniqueName.trim();
                  if (
                    identity.isContainer ||
                    login.length === 0 ||
                    byLogin.has(login.toLowerCase())
                  ) {
                    continue;
                  }
                  byLogin.set(login.toLowerCase(), {
                    id: login,
                    login,
                    name: identity.displayName?.trim() || null,
                    avatarUrl: identity.imageUrl?.trim() || null,
                  });
                }
                return { teams, assignees: [...byLogin.values()] };
              }),
              // Best effort: a team whose iteration or sprints cannot be read is still listed.
              Effect.flatMap(({ teams, assignees }) =>
                Effect.all(
                  {
                    teams: Effect.forEach(
                      teams,
                      (team, index) =>
                        index >= 10
                          ? Effect.succeed(team)
                          : readCurrentIterationRows(input.cwd, scope, team.id).pipe(
                              Effect.map((rows) => {
                                const current = rows[0];
                                const name =
                                  current?.name?.trim() || current?.path.split("\\").at(-1);
                                const finishDate = current?.attributes?.finishDate?.trim();
                                return name
                                  ? {
                                      ...team,
                                      currentIteration: {
                                        name,
                                        ...(finishDate ? { finishDate } : {}),
                                      },
                                    }
                                  : team;
                              }),
                              Effect.orElseSucceed(() => team),
                            ),
                      { concurrency: 3 },
                    ),
                    schedules: Effect.forEach(
                      teams.slice(0, 10),
                      (team) =>
                        readTeamIterationSchedule(input.cwd, scope, team.id).pipe(
                          Effect.map((iterations) => [team.id, iterations] as const),
                          Effect.orElseSucceed(() => null),
                        ),
                      { concurrency: 3 },
                    ),
                  },
                  { concurrency: 2 },
                ).pipe(
                  Effect.map(({ teams, schedules }) => ({
                    teams,
                    assignees,
                    teamIterations: Object.fromEntries(schedules.filter((entry) => entry !== null)),
                  })),
                ),
              ),
            ),
          ],
          { concurrency: 2 },
        ),
      ),
      // Teams are a sample of who can be assigned, so somebody missing is not ineligible.
      Effect.map(([azureDevOps, labels, { teams, assignees, teamIterations }]) => ({
        labels,
        assignees,
        azureDevOps: azureDevOps && {
          ...azureDevOps,
          iterationTeams: teams.map((team) => ({
            ...team,
            host: input.host,
            scope: input.scope,
          })),
          teamIterations,
        },
        truncated: true,
      })),
    );
  const candidateReads = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, host, scope] = JSON.parse(key) as [string, string, string];
      return readCandidates({ cwd, host, scope });
    },
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? CANDIDATES_TTL : Duration.zero),
    },
  );

  return {
    kind: KIND,
    capabilities: CAPABILITIES,

    // Listing filters with WIQL's `@Me`, so nothing compares against a name. Looking one up
    // needs a profile host that a PAT saved for one organization cannot reach.
    getViewer: () => Effect.succeed("@Me"),

    listIssues: Effect.fn("AzureDevOpsIssueTracker.listIssues")(function* (input) {
      const cursor = input.cursor === undefined ? undefined : parseCursor(input.cursor);
      const currentTeam = input.azureDevOps?.currentIterationTeam;
      if (
        cursor === null ||
        (cursor && (currentTeam !== undefined) !== (cursor.iterations !== undefined))
      ) {
        return yield* refused("listIssues", "The cursor was not one Azure DevOps handed out.");
      }
      const limit = Math.min(Math.max(input.limit, 1), PAGE_SIZE);
      const text = input.query?.trim() ?? "";
      const created = input.sort === "created";
      const dateField = created ? "[System.CreatedDate]" : "[System.ChangedDate]";
      return yield* scoped("listIssues", input).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (scope) {
            const refresh = cursor === undefined && input.refresh === true;
            if (refresh && currentTeam !== undefined) {
              yield* Cache.invalidate(
                currentIterationReads,
                currentIterationKey(input.cwd, scope, currentTeam.id),
              );
            }
            const iterations =
              currentTeam === undefined
                ? undefined
                : (cursor?.iterations ??
                  (yield* readCurrentIterations(input.cwd, scope, currentTeam.id)));
            if (iterations?.length === 0) return null;
            const key = encodeJson([input.cwd, scope.organization, scope.project]);
            const closed = yield* refresh
              ? Cache.get(workflowReads, key)
              : Cache.get(listClosedStates, key);
            const viewer =
              input.involvement === "assigned" ||
              input.involvement === "authored" ||
              input.azureDevOps?.involvement?.length
                ? yield* Cache.get(viewerReads, encodeJson([input.cwd, scope.organization]))
                : null;
            return { scope, closed, iterations, viewer };
          }),
        ),
        Effect.flatMap((listing) => {
          if (listing === null) return Effect.succeed({ items: [], nextCursor: null });
          const { scope, closed, iterations, viewer } = listing;
          const iterationClause = iterations
            ? ` AND [System.IterationPath] IN (${iterations.map(quoted).join(", ")})`
            : "";
          const filters = currentTeam
            ? { ...input.azureDevOps, iterationPath: undefined }
            : input.azureDevOps;
          return invokeWithBody({
            cwd: input.cwd,
            operation: "listIssues",
            args: invokeArgs({
              ...scope,
              resource: "wiql",
              method: "POST",
              // One more than the page, which is how a next page reveals itself.
              query: ["timePrecision=true", `$top=${limit + 1}`],
            }),
            body: {
              query:
                `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = ${quoted(scope.project)}` +
                stateClause(input.state, closed, input.azureDevOps?.openIncludesResolved) +
                (input.azureDevOps?.involvement?.length
                  ? involvementsClause(input.azureDevOps.involvement, viewer)
                  : involvementClause(input.involvement, viewer)) +
                workItemFilterClause(filters) +
                iterationClause +
                searchClause(text) +
                (input.labels ?? [])
                  .map((label) => ` AND [System.Tags] CONTAINS ${quoted(label)}`)
                  .join("") +
                (input.assignee === undefined
                  ? ""
                  : ` AND [System.AssignedTo] = ${quoted(input.assignee)}`) +
                (cursor === undefined
                  ? ""
                  : ` AND (${dateField} < ${quoted(cursor.date)} OR (${dateField} = ${quoted(cursor.date)} AND [System.Id] < ${cursor.id}))`) +
                ` ORDER BY ${dateField} DESC, [System.Id] DESC`,
            },
          }).pipe(
            Effect.flatMap((raw) => {
              const decoded = decodeAs(decodeWiql)(raw);
              return Result.isSuccess(decoded)
                ? Effect.succeed(decoded.success.workItems ?? [])
                : Effect.fail(unreadable("listIssues", decoded.failure));
            }),
            Effect.flatMap((ids) =>
              ids.length === 0
                ? Effect.succeed({ items: [], nextCursor: null })
                : invokeWithBody({
                    cwd: input.cwd,
                    operation: "listIssues",
                    // az resolves `wit/workitems` to the create route (`workitems/${type}`)
                    // and fails before sending; `workitemsbatch` has a single route.
                    args: invokeArgs({ ...scope, resource: "workitemsbatch", method: "POST" }),
                    body: {
                      ids: ids.slice(0, limit).map((row) => row.id),
                      fields: LIST_FIELDS,
                    },
                  }).pipe(
                    Effect.flatMap((raw) => {
                      const decoded = decodeWorkItemsJson(raw, closed);
                      return Result.isSuccess(decoded)
                        ? Effect.succeed(decoded.success)
                        : Effect.fail(unreadable("listIssues", decoded.failure));
                    }),
                    Effect.flatMap((hydrated) => {
                      // Only the items whose card names their parent need its title.
                      const onPage = new Map(hydrated.map((item) => [item.key, item.title]));
                      const wanted = [
                        ...new Set(
                          hydrated.flatMap((item) =>
                            item.parentKey !== undefined &&
                            PARENT_TITLED_TYPES.has(item.workItemType?.toLowerCase() ?? "") &&
                            !onPage.has(item.parentKey)
                              ? [Number(item.parentKey)]
                              : [],
                          ),
                        ),
                      ];
                      const titles = new Map(onPage);
                      return Effect.forEach(chunked(wanted, BATCH_ID_LIMIT), (ids) =>
                        invokeWithBody({
                          cwd: input.cwd,
                          operation: "listIssues",
                          args: invokeArgs({
                            ...scope,
                            resource: "workitemsbatch",
                            method: "POST",
                          }),
                          body: { ids, fields: ["System.Title"], errorPolicy: "Omit" },
                        }).pipe(
                          Effect.map((raw) => {
                            const page = decodeAs(decodeChildPage)(raw);
                            if (!Result.isSuccess(page)) return;
                            for (const entry of page.success.value ?? []) {
                              const row = decodeChildEntry(entry);
                              const title = Result.isSuccess(row)
                                ? row.success.fields?.["System.Title"]?.trim()
                                : undefined;
                              if (Result.isSuccess(row) && title) {
                                titles.set(String(row.success.id), title);
                              }
                            }
                          }),
                          // A parent that cannot be read only leaves its card with the number.
                          Effect.ignore,
                        ),
                      ).pipe(
                        Effect.map(() =>
                          hydrated.map((item) => {
                            const parentTitle =
                              item.parentKey === undefined ? undefined : titles.get(item.parentKey);
                            return PARENT_TITLED_TYPES.has(
                              item.workItemType?.toLowerCase() ?? "",
                            ) && parentTitle !== undefined
                              ? { ...item, parentTitle }
                              : item;
                          }),
                        ),
                      );
                    }),
                    Effect.map((hydrated) => {
                      // The cursor is the last row WIQL sorted, so its order is restored.
                      const position = new Map(ids.map((row, index) => [String(row.id), index]));
                      const items = hydrated.toSorted(
                        (left, right) =>
                          (position.get(left.key) ?? 0) - (position.get(right.key) ?? 0),
                      );
                      const last = items.at(-1);
                      return {
                        items,
                        nextCursor:
                          ids.length > limit && last !== undefined
                            ? `${created ? last.createdAt : last.updatedAt}|${last.key}` +
                              (iterations ? `|${encodeJson(iterations)}` : "")
                            : null,
                      };
                    }),
                  ),
            ),
          );
        }),
      );
    }),

    listChildren: Effect.fn("AzureDevOpsIssueTracker.listChildren")(function* (input) {
      const operation = "listChildren";
      const scope = yield* scoped(operation, input);
      const parents = [...new Set(input.parentKeys.flatMap((key) => parseNumber(key) ?? []))];
      const childIdsByParent = new Map<number, Set<number>>();
      const testIds = new Set<number>();
      for (const rel of CHILD_LINK_TYPES) {
        for (const chunk of chunked(parents, WIQL_PARENT_LIMIT)) {
          const raw = yield* invokeWithBody({
            cwd: input.cwd,
            operation,
            args: invokeArgs({ ...scope, resource: "wiql", method: "POST" }),
            body: {
              query:
                "SELECT [System.Id] FROM WorkItemLinks" +
                ` WHERE [Source].[System.Id] IN (${chunk.join(", ")})` +
                ` AND [System.Links.LinkType] = '${rel}'` +
                " MODE (MustContain)",
            },
          });
          const decoded = decodeAs(decodeWiqlLinks)(raw);
          if (!Result.isSuccess(decoded)) return yield* unreadable(operation, decoded.failure);
          for (const link of decoded.success.workItemRelations ?? []) {
            // The row naming a source alone has no `rel` and no source.
            if (link.rel !== rel || !link.source) continue;
            const children = childIdsByParent.get(link.source.id) ?? new Set<number>();
            children.add(link.target.id);
            childIdsByParent.set(link.source.id, children);
            if (rel === TESTED_BY_LINK) testIds.add(link.target.id);
          }
        }
      }

      const childIds = [...new Set([...childIdsByParent.values()].flatMap((ids) => [...ids]))];
      const tasks = new Map<number, IssueChildTask | "excluded">();
      if (childIds.length > 0) {
        const key = encodeJson([input.cwd, scope.organization, scope.project]);
        const closed = yield* Cache.get(listClosedStates, key);
        for (const ids of chunked(childIds, BATCH_ID_LIMIT)) {
          const raw = yield* invokeWithBody({
            cwd: input.cwd,
            operation,
            args: invokeArgs({ ...scope, resource: "workitemsbatch", method: "POST" }),
            // Under the default policy one deleted or unreadable id fails the whole batch.
            body: { ids, fields: CHILD_FIELDS, errorPolicy: "Omit" },
          });
          const page = decodeAs(decodeChildPage)(raw);
          if (!Result.isSuccess(page)) return yield* unreadable(operation, page.failure);
          for (const entry of page.success.value ?? []) {
            const decoded = decodeChildEntry(entry);
            // A row this cannot read is never stored, so it is counted as hidden below.
            if (!Result.isSuccess(decoded)) continue;
            const { id, fields } = decoded.success;
            const title = fields?.["System.Title"]?.trim();
            const stateName = fields?.["System.State"]?.trim() || "New";
            // A removed task is gone from the board, and one from another project is not
            // this scope's, so neither is shown nor counted as unreadable.
            if (
              !title ||
              stateName.toLowerCase() === "removed" ||
              fields?.["System.TeamProject"]?.trim().toLowerCase() !== scope.project.toLowerCase()
            ) {
              tasks.set(id, "excluded");
              continue;
            }
            const text = fields ? (fields[bodyFieldOf(fields)]?.trim() ?? "") : "";
            const description = truncatedText(text, CHILD_DESCRIPTION_LIMIT);
            tasks.set(id, {
              key: String(id),
              displayKey: `#${id}`,
              title,
              url: `${scope.organization}/${encodeURIComponent(scope.project)}/_workitems/edit/${id}`,
              state: {
                category: closed.has(stateName.toLowerCase()) ? "closed" : "open",
                name: stateName,
              },
              assignees: childAssignee(fields?.["System.AssignedTo"]),
              ...(text.length === 0 ? {} : { description: description.text }),
              ...(description.truncated ? { descriptionTruncated: true } : {}),
              ...(testIds.has(id) ? { kind: "test" as const } : {}),
            });
          }
        }
      }

      return input.parentKeys.map((parentKey): IssueChildren => {
        const parent = parseNumber(parentKey);
        const ids = parent === null ? [] : [...(childIdsByParent.get(parent) ?? [])];
        const found = ids.map((id) => tasks.get(id));
        return {
          parentKey,
          tasks: found.filter((task): task is IssueChildTask => typeof task === "object"),
          // Named by a link but never answered, which is how an unreadable item shows up.
          hiddenCount: found.filter((task) => task === undefined).length,
        };
      });
    }),

    getHistory: Effect.fn("AzureDevOpsIssueTracker.getHistory")(function* (input) {
      const scope = yield* scoped("getHistory", input);
      const seen = new Set<number>();
      const items = input.items
        .flatMap((item) => {
          const id = parseNumber(item.key);
          if (id === null || seen.has(id)) return [];
          seen.add(id);
          return [{ id, changedAt: item.changedAt ?? null }];
        })
        .slice(0, ISSUE_HISTORY_MAX_ITEMS);
      const answers = yield* Effect.forEach(
        items,
        (item) =>
          Cache.get(
            historyReads,
            encodeJson([input.cwd, scope.organization, scope.project, item.id, item.changedAt]),
          ).pipe(Effect.result),
        { concurrency: HISTORY_CONCURRENCY },
      );
      const read: IssueHistory[] = [];
      const unavailable: string[] = [];
      answers.forEach((answer, index) => {
        if (Result.isSuccess(answer)) read.push(answer.success);
        else unavailable.push(String(items[index]!.id));
      });
      // Nothing readable at all is a failure the board says so about, not an empty history.
      if (read.length === 0 && unavailable.length > 0) {
        const first = answers.find(Result.isFailure);
        if (first !== undefined) return yield* first.failure;
      }
      return { items: read, unavailable };
    }),

    getBoard: (input) =>
      scoped("getBoard", input).pipe(
        Effect.tap((scope) =>
          input.refresh === true
            ? Cache.invalidate(
                boardReads,
                encodeJson([input.cwd, scope.organization, scope.project]),
              )
            : Effect.void,
        ),
        Effect.flatMap((scope) =>
          Effect.all([
            Cache.get(boardReads, encodeJson([input.cwd, scope.organization, scope.project])),
            // Who is signed in, so the board can mark their cards; a failed read leaves it out.
            Cache.get(viewerReads, encodeJson([input.cwd, scope.organization])),
          ]),
        ),
        Effect.map(([board, viewer]) => (viewer === null ? board : { ...board, viewer })),
      ),

    getIssue: (input) =>
      target("getIssue", input).pipe(
        Effect.flatMap((scope) =>
          workItemTypes({ ...scope, cwd: input.cwd, operation: "getIssue" }).pipe(
            Effect.flatMap((types) => {
              const closed = closedStateNames(types);
              return workItem({ ...scope, cwd: input.cwd, operation: "getIssue", closed }).pipe(
                Effect.map((item) => ({ item, closed, states: workItemStates(types, item) })),
              );
            }),
            Effect.flatMap(({ item, closed, states }) =>
              Effect.all(
                [
                  comments({ ...scope, cwd: input.cwd, operation: "getIssue" }),
                  updates({ ...scope, cwd: input.cwd, closed }),
                  linkedPullRequests({ cwd: input.cwd, organization: scope.organization, item }),
                  parentOf({ ...scope, cwd: input.cwd, item, closed }),
                ],
                { concurrency: 4 },
              ).pipe(
                Effect.map(([conversation, events, links, parent]) => {
                  const attachments = attachmentsOf(item.relations);
                  return {
                    ...item,
                    // Its type's own entry, so the category is the one that type gives the name.
                    state: states.find((state) => state.name === item.state.name) ?? item.state,
                    states,
                    // Nothing cheap names the viewer here; the service already read it per host.
                    viewer: null,
                    viewerPermissions: VIEWER_PERMISSIONS,
                    comments: conversation.comments,
                    commentsCursor: conversation.nextCursor,
                    events,
                    linkedPullRequests: links,
                    ...(parent === undefined ? {} : { parent }),
                    ...(attachments.length === 0 ? {} : { attachments }),
                  };
                }),
              ),
            ),
          ),
        ),
      ),

    getComments: (input) =>
      target("getComments", input).pipe(
        // `az` would read a `continuationToken=@path` as that local file.
        Effect.filterOrFail(
          () => !input.cursor.startsWith("@"),
          () => refused("getComments", "The cursor was not one Azure DevOps handed out."),
        ),
        Effect.flatMap((scope) =>
          comments({ ...scope, cwd: input.cwd, operation: "getComments", cursor: input.cursor }),
        ),
      ),

    create: (input) => {
      const title = AzureDevOpsCli.textOption("--title", input.title);
      const body =
        input.body.length === 0
          ? undefined
          : AzureDevOpsCli.textOption("--description", input.body);
      // az has one stdin, so a second value read from it goes in a call of its own.
      const bodyFollows = title.stdin !== undefined && body?.stdin !== undefined;
      return scoped("create", input).pipe(
        Effect.flatMap((scope) =>
          workItemTypes({ ...scope, cwd: input.cwd, operation: "create" }).pipe(
            Effect.flatMap((types) => {
              const names = types.flatMap((type) => (type.isDisabled ? [] : [type.name]));
              const type = CREATE_TYPES.find((name) => names.includes(name)) ?? names[0];
              return type === undefined
                ? Effect.fail(refused("create", "The project offers no work item type to file."))
                : fieldArgs("create", {
                    ...(input.labels.length === 0 ? {} : { labels: input.labels }),
                    ...(input.assignees.length === 0 ? {} : { assignees: input.assignees }),
                  }).pipe(
                    Effect.map((fields) => ({ type, fields, closed: closedStateNames(types) })),
                  );
            }),
            Effect.flatMap(({ type, fields, closed }) =>
              read({
                cwd: input.cwd,
                operation: "create",
                args: [
                  "boards",
                  "work-item",
                  "create",
                  "--detect",
                  "false",
                  "--organization",
                  scope.organization,
                  "--project",
                  scope.project,
                  "--type",
                  type,
                  title.arg,
                  ...(body === undefined || bodyFollows ? [] : [body.arg]),
                  ...(fields.length === 0 ? [] : ["--fields", ...fields]),
                ],
                stdin: title.stdin ?? body?.stdin,
                decode: (raw) => decodeWorkItemJson(raw, closed),
              }),
            ),
            Effect.filterOrFail(
              (item) => item !== null,
              () => unreadable("create", "incomplete-response"),
            ),
            Effect.tap((item) =>
              body === undefined || !bodyFollows
                ? Effect.void
                : update({
                    cwd: input.cwd,
                    operation: "create",
                    organization: scope.organization,
                    number: Number(item.key),
                    args: [body.arg],
                    stdin: body.stdin,
                  }),
            ),
            Effect.map((item) => ({ key: item.key, displayKey: item.displayKey, url: item.url })),
          ),
        ),
      );
    },

    comment: (input) =>
      target("comment", input).pipe(
        Effect.flatMap((scope) =>
          invokeWithBody({
            cwd: input.cwd,
            operation: "comment",
            args: invokeArgs({
              ...scope,
              resource: "comments",
              route: [`workItemId=${scope.number}`],
              method: "POST",
              apiVersion: "7.1-preview",
              query: ["format=markdown", "api-version=7.1-preview.4"],
            }),
            body: { text: input.body },
          }),
        ),
        Effect.asVoid,
      ),

    update: (input) =>
      target("update", input).pipe(
        Effect.flatMap((scope) =>
          fieldArgs("update", input).pipe(Effect.map((fields) => ({ scope, fields }))),
        ),
        // `az` names a work item by id alone, so the read proves the item is the scope's own; it
        // also names the field the item keeps its text in.
        Effect.flatMap(({ scope, fields }) =>
          workItem({ ...scope, cwd: input.cwd, operation: "update", closed: new Set() }).pipe(
            Effect.map((item) => ({ scope, fields, bodyField: item.bodyField })),
          ),
        ),
        Effect.flatMap(({ scope, fields, bodyField }) => {
          const texts = [
            ...(input.title === undefined
              ? []
              : [{ ...AzureDevOpsCli.textOption("--title", input.title), field: false }]),
            ...(input.body === undefined
              ? []
              : bodyField === "System.Description"
                ? [{ ...AzureDevOpsCli.textOption("--description", input.body), field: false }]
                : [{ ...AzureDevOpsCli.textOption(bodyField, input.body), field: true }]),
          ];
          // az has one stdin, so each value read from it needs its own call.
          const batches =
            texts.filter((text) => text.stdin !== undefined).length > 1
              ? texts.map((text) => [text])
              : [texts];
          return Effect.forEach(
            batches,
            (batch, index) => {
              // az keeps only the last `--fields`, so every field of a call goes in one.
              const pairs = [
                ...(index === 0 ? fields : []),
                ...batch.flatMap((text) => (text.field ? [text.arg] : [])),
              ];
              return update({
                ...scope,
                cwd: input.cwd,
                operation: "update",
                args: [
                  ...batch.flatMap((text) => (text.field ? [] : [text.arg])),
                  ...(pairs.length === 0 ? [] : ["--fields", ...pairs]),
                ],
                stdin: batch.find((text) => text.stdin !== undefined)?.stdin,
              });
            },
            { discard: true },
          );
        }),
      ),

    setState: (input) =>
      target("setState", input).pipe(
        // `az` names a work item by id alone, so the read also proves the item is the scope's own.
        Effect.flatMap((scope) =>
          workItem({ ...scope, cwd: input.cwd, operation: "setState", closed: new Set() }).pipe(
            Effect.flatMap((item) =>
              workItemTypes({ ...scope, cwd: input.cwd, operation: "setState" }).pipe(
                Effect.map((types) => workItemStates(types, item)),
              ),
            ),
            Effect.filterOrFail(
              (states) => states.some((state) => state.name === input.state),
              () => refused("setState", `This work item has no "${input.state}" state.`),
            ),
            Effect.flatMap(() =>
              update({
                ...scope,
                cwd: input.cwd,
                operation: "setState",
                args: ["--state", input.state],
              }),
            ),
          ),
        ),
      ),

    setReaction: (input) =>
      target("setReaction", input).pipe(
        Effect.flatMap((scope) => {
          const type = azureDevOpsReactionType(input.content);
          if (input.subjectId === undefined) {
            return Effect.fail(
              refused("setReaction", "Azure DevOps reactions go on comments only."),
            );
          }
          if (!/^[1-9]\d{0,9}$/.test(input.subjectId)) {
            return Effect.fail(
              refused("setReaction", "The comment id names no Azure DevOps comment."),
            );
          }
          if (type === null) {
            return Effect.fail(refused("setReaction", "Azure DevOps has no such reaction."));
          }
          return run({
            cwd: input.cwd,
            operation: "setReaction",
            args: invokeArgs({
              ...scope,
              resource: "commentsReactions",
              route: [
                `workItemId=${scope.number}`,
                `commentId=${input.subjectId}`,
                `reactionType=${type}`,
              ],
              method: input.reacted ? "PUT" : "DELETE",
              apiVersion: "7.1-preview",
              query: ["api-version=7.1-preview.1"],
            }),
          }).pipe(Effect.asVoid);
        }),
      ),

    listCandidates: (input) => {
      // Kept for the slow window: teams, people and sprints are read with a dozen `az` calls, and
      // nothing here filters by `query`.
      const key = encodeJson([input.cwd, input.host, input.scope]);
      return (
        input.refresh === true
          ? Effect.all([
              Cache.invalidate(candidateReads, key),
              Cache.invalidateAll(currentIterationReads),
            ])
          : Effect.void
      ).pipe(Effect.andThen(Cache.get(candidateReads, key)));
    },
  };
});
