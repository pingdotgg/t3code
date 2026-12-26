import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  PullRequestAction,
  PullRequestCheck,
  PullRequestDiffSide,
  PullRequestInvolvement,
  PullRequestLabel,
  PullRequestListState,
  PullRequestMergeMethod,
} from "@t3tools/contracts/pullRequest";

import { sortChecks } from "@t3tools/source-control-core/server/pullRequestChecks";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import { blobContent, readBlobZip } from "./azureDevOpsBlobZip.ts";
import {
  decodeItemContentJson,
  decodeIterationChangesJson,
  decodeIterationsJson,
  decodeLabelsJson,
  decodePolicyChecksJson,
  decodePullRequestCompletionJson,
  decodePullRequestJson,
  decodePullRequestListJson,
  decodeThreadsJson,
  decodeViewerJson,
  type AzureDevOpsChangeEntry,
  type AzureDevOpsItemContent,
  type AzureDevOpsIteration,
  type AzureDevOpsMergeStrategy,
  type AzureDevOpsPullRequest,
  type AzureDevOpsRepositoryLocation,
  type AzureDevOpsThreads,
} from "./azureDevOpsPullRequestJson.ts";
import type { ProviderListCursor } from "@t3tools/source-control-core/server/PullRequestProvider";

export class AzureDevOpsPullRequestReadError extends Schema.TaggedError<AzureDevOpsPullRequestReadError>()(
  "AzureDevOpsPullRequestReadError",
  {
    command: Schema.Literal("az"),
    cwd: Schema.String,
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get detail(): string {
    return `Azure CLI returned an unreadable ${this.operation} response.`;
  }

  override get message(): string {
    return `Azure CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsViewerUnavailableError extends Schema.TaggedError<AzureDevOpsViewerUnavailableError>()(
  "AzureDevOpsViewerUnavailableError",
  {
    command: Schema.Literal("az"),
    cwd: Schema.String,
  },
) {
  get detail(): string {
    return "Azure CLI could not name the signed-in account. Run `az login` and retry.";
  }

  override get message(): string {
    return `Azure CLI failed in getViewer: ${this.detail}`;
  }
}

export class AzureDevOpsPullRequestIncompleteError extends Schema.TaggedError<AzureDevOpsPullRequestIncompleteError>()(
  "AzureDevOpsPullRequestIncompleteError",
  {
    command: Schema.Literal("az"),
    cwd: Schema.String,
    number: Schema.Int,
  },
) {
  get detail(): string {
    return "Azure DevOps returned no branch or link for the pull request.";
  }

  override get message(): string {
    return `Azure CLI failed in getPullRequest: ${this.detail}`;
  }
}

export class AzureDevOpsReviewerNameError extends Schema.TaggedError<AzureDevOpsReviewerNameError>()(
  "AzureDevOpsReviewerNameError",
  {
    command: Schema.Literal("az"),
    cwd: Schema.String,
  },
) {
  get detail(): string {
    return "A reviewer is named by an email address or an identity id.";
  }

  override get message(): string {
    return `Azure CLI failed in setPullRequestReviewers: ${this.detail}`;
  }
}

export type AzureDevOpsPullRequestCliError =
  | AzureDevOpsCli.AzureDevOpsCliError
  | AzureDevOpsPullRequestReadError
  | AzureDevOpsPullRequestIncompleteError
  | AzureDevOpsReviewerNameError
  | AzureDevOpsViewerUnavailableError;

const REST_API_VERSION = "7.1";
const PULL_REQUEST_LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** A 2,000-file page exceeds the default 1 MiB output budget. */
const CHANGE_ENTRIES_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** JSON escaping and base64 can exceed the decoded file's size. */
const ITEM_CONTENT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** A larger batch is left to per-file reads rather than held in memory at once. */
const BLOB_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
/** Matches what a per-file read could carry. */
const BLOB_MAX_BYTES = ITEM_CONTENT_MAX_OUTPUT_BYTES;
/** Blobs past this, together, are left to per-file reads, which hold a few at a time. */
const BLOB_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const BLOB_ID = /^[0-9a-f]{40}$/i;
/** Review history is unpaged and independent of diff size. */
const REVIEW_HISTORY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const POLICY_EVALUATIONS_PER_PAGE = 100;
const MAX_POLICY_EVALUATIONS = 1000;

/** Azure's iteration-change page limit. */
const CHANGE_ENTRIES_PER_PAGE = 2000;

/** Count raw entries, including folders and malformed rows. */
const MAX_CHANGE_ENTRIES = 10_000;

interface RestWrite {
  readonly method: "POST" | "PATCH";
  readonly body: unknown;
}

export interface AzureDevOpsThreadAnchor {
  readonly path: string;
  readonly line: number;
  readonly side: PullRequestDiffSide;
}

export interface AzureDevOpsIterationChanges {
  readonly changes: ReadonlyArray<AzureDevOpsChangeEntry>;
  readonly truncated: boolean;
}

export interface AzureDevOpsPolicies {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  /** What the target branch's policies rule out for completing the pull request. */
  readonly forbiddenMergeStrategies: ReadonlySet<AzureDevOpsMergeStrategy>;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class AzureDevOpsPullRequestCli extends Context.Service<
  AzureDevOpsPullRequestCli,
  {
    readonly getViewer: (input: {
      readonly cwd: string;
    }) => Effect.Effect<string, AzureDevOpsPullRequestCliError>;

    readonly listPullRequests: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      /** Matched by `--creator`, which takes the email a row shows as its login. */
      readonly author?: string | undefined;
      /**
       * Where to carry on from. Azure has no date filter for a pull request listing, so the only
       * part of a cursor it can use is how many rows have already been handed over.
       */
      readonly cursor?: ProviderListCursor | undefined;
    }) => Effect.Effect<
      {
        readonly items: ReadonlyArray<AzureDevOpsPullRequest>;
        readonly truncated: boolean;
        readonly cursorAdvance: number;
      },
      AzureDevOpsPullRequestCliError
    >;

    readonly getPullRequest: (input: {
      readonly cwd: string;
      readonly number: number;
    }) => Effect.Effect<AzureDevOpsPullRequest, AzureDevOpsPullRequestCliError>;

    readonly readPolicies: (input: {
      readonly cwd: string;
      readonly number: number;
      /** Azure holds builds back on a draft, which reads the same as a build about to start. */
      readonly isDraft: boolean;
    }) => Effect.Effect<AzureDevOpsPolicies, AzureDevOpsPullRequestCliError>;

    readonly listThreads: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
      /** Track thread lines to this push; without it, lines are where they were written. */
      readonly iterationId?: number | undefined;
    }) => Effect.Effect<AzureDevOpsThreads, AzureDevOpsPullRequestCliError>;

    /** On a line when `anchor` is set, otherwise on the pull request. */
    readonly createThread: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
      readonly body: string;
      readonly anchor?: AzureDevOpsThreadAnchor | undefined;
    }) => Effect.Effect<void, AzureDevOpsPullRequestCliError>;

    readonly replyToThread: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
      readonly threadId: string;
      readonly body: string;
    }) => Effect.Effect<void, AzureDevOpsPullRequestCliError>;

    readonly setThreadResolution: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
      readonly threadId: string;
      readonly resolved: boolean;
    }) => Effect.Effect<void, AzureDevOpsPullRequestCliError>;

    /** `az repos pr show` returns null labels, so the detail reads them here. */
    readonly listLabels: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
    }) => Effect.Effect<ReadonlyArray<PullRequestLabel>, AzureDevOpsPullRequestCliError>;

    readonly listIterations: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
    }) => Effect.Effect<ReadonlyArray<AzureDevOpsIteration>, AzureDevOpsPullRequestCliError>;

    /** Changes cover the whole PR from its merge base. */
    readonly listIterationChanges: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly number: number;
      readonly iterationId: number;
    }) => Effect.Effect<AzureDevOpsIterationChanges, AzureDevOpsPullRequestCliError>;

    readonly readItemContent: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly path: string;
      readonly commit: string;
    }) => Effect.Effect<AzureDevOpsItemContent, AzureDevOpsPullRequestCliError>;

    /**
     * Many files in one `az` run, by blob id, keyed by lowercase id. A blob only Azure's item read
     * decodes faithfully, or one too large to carry, is left out.
     */
    readonly readBlobs: (input: {
      readonly cwd: string;
      readonly location: AzureDevOpsRepositoryLocation;
      readonly objectIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      ReadonlyMap<string, AzureDevOpsItemContent>,
      AzureDevOpsPullRequestCliError
    >;

    readonly runPullRequestAction: (input: {
      readonly cwd: string;
      readonly number: number;
      readonly action: PullRequestAction;
      readonly mergeMethod?: PullRequestMergeMethod;
    }) => Effect.Effect<AzureDevOpsPullRequest | void, AzureDevOpsPullRequestCliError>;

    readonly updatePullRequest: (input: {
      readonly cwd: string;
      readonly number: number;
      readonly title?: string | undefined;
      readonly body?: string | undefined;
    }) => Effect.Effect<void, AzureDevOpsPullRequestCliError>;

    readonly setPullRequestReviewers: (input: {
      readonly cwd: string;
      readonly number: number;
      readonly reviewers: ReadonlyArray<string>;
      readonly requested: boolean;
    }) => Effect.Effect<void, AzureDevOpsPullRequestCliError>;
  }
>()("@t3tools/source-control-azure-devops/server/AzureDevOpsPullRequestCli") {}

function statusArgs(state: PullRequestListState): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return ["--status", "active"];
    case "merged":
      return ["--status", "completed"];
    case "closed":
      return ["--status", "abandoned"];
    case "all":
      return ["--status", "all"];
  }
}

function involvementFilters(input: {
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
  readonly author?: string | undefined;
}): ReadonlyArray<readonly [option: string, value: string]> {
  const author = input.author === undefined ? [] : [["--creator", input.author] as const];
  switch (input.involvement) {
    case "authored":
      return [["--creator", input.viewer]];
    case "reviewing":
      return [["--reviewer", input.viewer], ...author];
    case "all":
      return author;
  }
}

function actionArgs(
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod | undefined,
): ReadonlyArray<string> {
  switch (action) {
    case "merge":
      return ["--status", "completed", "--squash", mergeMethod === "squash" ? "true" : "false"];
    case "enable-auto-merge":
      return [
        "--auto-complete",
        "true",
        ...(mergeMethod === undefined
          ? []
          : ["--squash", mergeMethod === "squash" ? "true" : "false"]),
      ];
    case "disable-auto-merge":
      return ["--auto-complete", "false"];
    case "ready":
      return ["--draft", "false"];
    case "draft":
      return ["--draft", "true"];
    case "close":
      return ["--status", "abandoned"];
    case "update-branch":
      return [];
    case "reopen":
      return ["--status", "active"];
    case "revert":
    case "approve-workflows":
    case "delete-branch":
      throw new Error(`Azure DevOps pull request action ${action} is unsupported`);
  }
}

function isReviewerName(value: string): boolean {
  const name = value.trim();
  return name.length > 0 && !name.startsWith("-");
}

/** @public */
export const make = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const fileSystem = yield* FileSystem.FileSystem;

  const detectArgs = ["--detect", "true"] as const;

  const executeJson = (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly maxOutputBytes?: number;
    readonly stdin?: string | undefined;
  }) =>
    azure.execute({
      cwd: input.cwd,
      args: [...input.args, "--only-show-errors", "--output", "json"],
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
    });

  /**
   * `textOption`s for one command. az has one stdin, so each further value starting with `@`
   * goes in a file of its own, which az reads in place of the `@path` it was handed.
   */
  const textOptions = Effect.fn("AzureDevOpsPullRequestCli.textOptions")(function* (
    cwd: string,
    operation: string,
    values: ReadonlyArray<readonly [option: string, value: string]>,
  ) {
    const options = values.map(([option, value]) => ({
      option,
      ...AzureDevOpsCli.textOption(option, value),
    }));
    const piped = options.find((option) => option.stdin !== undefined);
    const filed = options.filter((option) => option.stdin !== undefined && option !== piped);
    const readFailure = (cause: unknown) =>
      new AzureDevOpsPullRequestReadError({ command: "az", cwd, operation, cause });
    const directory =
      filed.length === 0
        ? ""
        : yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-azure-values-" })
            .pipe(Effect.mapError(readFailure));
    const fileOf = (option: (typeof options)[number]) => {
      const index = filed.indexOf(option);
      return index === -1 ? null : `${directory}/${index}`;
    };
    for (const option of filed) {
      yield* fileSystem
        .writeFileString(`${fileOf(option)}`, option.stdin ?? "")
        .pipe(Effect.mapError(readFailure));
    }
    return {
      args: options.map((option) => {
        const file = fileOf(option);
        return file === null ? option.arg : `${option.option}=@${file}`;
      }),
      stdin: piped?.stdin,
    };
  });

  /** The extension reads a body only from `--in-file`; Windows has no `/dev/stdin`. */
  const bodyArgs = Effect.fn("AzureDevOpsPullRequestCli.bodyArgs")(function (
    cwd: string,
    send: RestWrite,
  ) {
    return fileSystem.makeTempFileScoped({ prefix: "t3-azure-devops-", suffix: ".json" }).pipe(
      Effect.tap((path) => fileSystem.writeFileString(path, JSON.stringify(send.body))),
      Effect.map((path) => ["--http-method", send.method, "--in-file", path]),
      Effect.mapError(
        (cause) =>
          new AzureDevOpsCli.AzureDevOpsCommandFailedError({
            operation: "execute",
            command: "az",
            cwd,
            // The body never reached a file, so az was never run.
            argumentCount: 0,
            cause,
          }),
      ),
    );
  });

  /** Use the extension's credentials; `az rest` uses the default tenant. */
  const invoke = <A>(input: {
    readonly cwd: string;
    readonly operation: string;
    readonly resource: string;
    readonly routeParameters: ReadonlyArray<string>;
    readonly queryParameters?: ReadonlyArray<string>;
    readonly maxOutputBytes?: number;
    readonly send?: RestWrite;
    readonly decode: (raw: string) => Result.Result<A, unknown>;
  }): Effect.Effect<A, AzureDevOpsPullRequestCliError> =>
    (input.send === undefined ? Effect.succeed([]) : bodyArgs(input.cwd, input.send)).pipe(
      Effect.flatMap((sendArgs) =>
        executeJson({
          cwd: input.cwd,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
          args: [
            "devops",
            "invoke",
            ...detectArgs,
            "--area",
            "git",
            "--resource",
            input.resource,
            "--api-version",
            REST_API_VERSION,
            "--route-parameters",
            ...input.routeParameters,
            ...(input.queryParameters === undefined
              ? []
              : ["--query-parameters", ...input.queryParameters]),
            ...sendArgs,
          ],
        }),
      ),
      Effect.flatMap((result) => {
        const decoded = input.decode(result.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(
              new AzureDevOpsPullRequestReadError({
                command: "az",
                cwd: input.cwd,
                operation: input.operation,
                cause: decoded.failure,
              }),
            );
      }),
      Effect.scoped,
    );

  const ignoreAnswer = () => Result.void;

  /** Azure's items route requires a leading slash. */
  const toItemPath = (path: string) => (path.startsWith("/") ? path : `/${path}`);

  /** A one-line span on one side; Azure adds the change tracking ID and iterations itself. */
  const threadContext = (anchor: AzureDevOpsThreadAnchor) => {
    const position = { line: anchor.line, offset: 1 };
    return anchor.side === "right"
      ? { filePath: toItemPath(anchor.path), rightFileStart: position, rightFileEnd: position }
      : { filePath: toItemPath(anchor.path), leftFileStart: position, leftFileEnd: position };
  };

  const repositoryRoute = (location: AzureDevOpsRepositoryLocation): ReadonlyArray<string> => [
    `project=${location.project}`,
    `repositoryId=${location.repository}`,
  ];

  const pullRequestRoute = (input: {
    readonly location: AzureDevOpsRepositoryLocation;
    readonly number: number;
  }): ReadonlyArray<string> => [
    ...repositoryRoute(input.location),
    `pullRequestId=${input.number}`,
  ];

  /** Decoding can shorten a non-final page; advance by raw rows. */
  const listPullRequestPage = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
    readonly author?: string | undefined;
    readonly limit: number;
    readonly skip: number;
    readonly cursorAdvance: number;
    readonly items: ReadonlyArray<AzureDevOpsPullRequest>;
  }): Effect.Effect<
    {
      readonly items: ReadonlyArray<AzureDevOpsPullRequest>;
      readonly truncated: boolean;
      readonly cursorAdvance: number;
    },
    AzureDevOpsPullRequestCliError
  > => {
    const remaining = input.limit - input.items.length;
    const top = remaining + 1;
    // The name, viewer and author filter come from a remote, Azure and the user.
    return textOptions(input.cwd, "listPullRequests", [
      ["--repository", input.repository],
      ...involvementFilters(input),
    ]).pipe(
      Effect.flatMap((filters) =>
        executeJson({
          cwd: input.cwd,
          maxOutputBytes: PULL_REQUEST_LIST_MAX_OUTPUT_BYTES,
          stdin: filters.stdin,
          args: [
            "repos",
            "pr",
            "list",
            ...detectArgs,
            ...filters.args,
            ...statusArgs(input.state),
            "--include-links",
            ...(input.skip === 0 ? [] : ["--skip", String(input.skip)]),
            "--top",
            String(top),
          ],
        }),
      ),
      // Scoped to the one az call that reads the files.
      Effect.scoped,
      Effect.flatMap((result) => {
        const raw = result.stdout.trim();
        if (raw.length === 0) {
          return Effect.succeed({
            items: input.items,
            truncated: false,
            cursorAdvance: input.cursorAdvance,
          });
        }
        const decoded = decodePullRequestListJson(raw);
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new AzureDevOpsPullRequestReadError({
              command: "az",
              cwd: input.cwd,
              operation: "listPullRequests",
              cause: decoded.failure,
            }),
          );
        }

        const lastItemIndex = decoded.success.rawIndexes[remaining - 1];
        if (lastItemIndex !== undefined) {
          const consumed = lastItemIndex + 1;
          return Effect.succeed({
            items: [...input.items, ...decoded.success.items.slice(0, remaining)],
            truncated: consumed < decoded.success.rawCount || decoded.success.rawCount === top,
            cursorAdvance: input.cursorAdvance + consumed,
          });
        }

        const items = [...input.items, ...decoded.success.items];
        if (decoded.success.rawCount < top) {
          return Effect.succeed({
            items,
            truncated: false,
            cursorAdvance: input.cursorAdvance + decoded.success.rawCount,
          });
        }
        return listPullRequestPage({
          ...input,
          skip: input.skip + decoded.success.rawCount,
          cursorAdvance: input.cursorAdvance + decoded.success.rawCount,
          items,
        });
      }),
    );
  };

  const readPolicies: AzureDevOpsPullRequestCli["Service"]["readPolicies"] = Effect.fn(
    "AzureDevOpsPullRequestCli.readPolicies",
  )(function* (input) {
    const unreadable = (cause: unknown) =>
      new AzureDevOpsPullRequestReadError({
        command: "az",
        cwd: input.cwd,
        operation: "readPolicies",
        cause,
      });
    const checks: PullRequestCheck[] = [];
    const forbiddenMergeStrategies = new Set<AzureDevOpsMergeStrategy>();
    for (let skip = 0; skip < MAX_POLICY_EVALUATIONS; skip += POLICY_EVALUATIONS_PER_PAGE) {
      const result = yield* executeJson({
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "policy",
          "list",
          ...detectArgs,
          "--id",
          String(input.number),
          "--top",
          String(POLICY_EVALUATIONS_PER_PAGE),
          "--skip",
          String(skip),
        ],
      });
      if (result.stdoutTruncated) return yield* unreadable("Policy output was truncated");
      const page = decodePolicyChecksJson(result.stdout.trim(), { isDraft: input.isDraft });
      if (!Result.isSuccess(page)) return yield* unreadable(page.failure);
      checks.push(...page.success.checks);
      for (const strategy of page.success.forbiddenMergeStrategies) {
        forbiddenMergeStrategies.add(strategy);
      }
      if (page.success.rawCount < POLICY_EVALUATIONS_PER_PAGE) {
        return { checks: sortChecks(checks), forbiddenMergeStrategies };
      }
    }
    return yield* unreadable("Policy evaluations exceeded the read limit");
  });

  /**
   * `az repos pr update` can only say squash or not, and drops a strategy already set when it
   * completes, so a rebase goes to the REST API.
   */
  const rebasePullRequest = Effect.fn("AzureDevOpsPullRequestCli.rebasePullRequest")(
    function* (input: {
      readonly cwd: string;
      readonly number: number;
      readonly action: "merge" | "enable-auto-merge";
    }) {
      const readFailure = (cause: unknown) =>
        new AzureDevOpsPullRequestReadError({
          command: "az",
          cwd: input.cwd,
          operation: "runPullRequestAction",
          cause,
        });
      const [shown, forbidden] = yield* Effect.all(
        [
          executeJson({
            cwd: input.cwd,
            args: ["repos", "pr", "show", ...detectArgs, "--id", String(input.number)],
          }),
          // Unread policies leave the plain rebase, which Azure refuses where it is forbidden.
          readPolicies({ cwd: input.cwd, number: input.number, isDraft: false }).pipe(
            Effect.map((policies) => policies.forbiddenMergeStrategies),
            Effect.orElseSucceed(() => new Set<AzureDevOpsMergeStrategy>()),
          ),
        ],
        { concurrency: 2 },
      );
      const completion = decodePullRequestCompletionJson(shown.stdout.trim());
      if (!Result.isSuccess(completion)) return yield* readFailure(completion.failure);
      const { location, headCommit, options } = completion.success;
      if (location === null) {
        return yield* new AzureDevOpsPullRequestIncompleteError({
          command: "az",
          cwd: input.cwd,
          number: input.number,
        });
      }
      const mergeStrategy: AzureDevOpsMergeStrategy =
        forbidden.has("rebase") && !forbidden.has("rebaseMerge") ? "rebaseMerge" : "rebase";
      const directory = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-azure-merge-" })
        .pipe(Effect.mapError(readFailure));
      const request = `${directory}/${mergeStrategy}.json`;
      yield* fileSystem
        .writeFileString(
          request,
          encodeJson({
            completionOptions: { ...options, mergeStrategy },
            ...(input.action === "merge"
              ? {
                  status: "completed",
                  ...(headCommit === null
                    ? {}
                    : { lastMergeSourceCommit: { commitId: headCommit } }),
                }
              : {}),
          }),
        )
        .pipe(Effect.mapError(readFailure));
      return yield* executeJson({
        cwd: input.cwd,
        args: [
          "devops",
          "invoke",
          ...detectArgs,
          "--area",
          "git",
          // For `pullRequests`, invoke always picks the project's route, which is read-only. It
          // puts route values in the URL as they are, so the repository's route reaches the rest.
          "--resource",
          "repositories",
          "--api-version",
          REST_API_VERSION,
          "--route-parameters",
          `project=${location.project}`,
          `repositoryId=${location.repository}/pullRequests/${input.number}`,
          "--http-method",
          "PATCH",
          "--in-file",
          request,
        ],
      });
    },
    Effect.scoped,
  );

  return AzureDevOpsPullRequestCli.of({
    getViewer: Effect.fn("AzureDevOpsPullRequestCli.getViewer")(function (input) {
      return executeJson({ cwd: input.cwd, args: ["account", "show", "--query", "user"] }).pipe(
        Effect.flatMap((result): Effect.Effect<string, AzureDevOpsPullRequestCliError> => {
          const decoded = decodeViewerJson(`{"user":${result.stdout.trim() || "null"}}`);
          if (!Result.isSuccess(decoded)) {
            return Effect.fail(
              new AzureDevOpsPullRequestReadError({
                command: "az",
                cwd: input.cwd,
                operation: "getViewer",
                cause: decoded.failure,
              }),
            );
          }
          return decoded.success === null
            ? Effect.fail(new AzureDevOpsViewerUnavailableError({ command: "az", cwd: input.cwd }))
            : Effect.succeed(decoded.success);
        }),
        // `az account show` cannot identify PAT logins; the extension resolves `--creator me`.
        Effect.catchIf(
          (error) => error._tag !== "AzureDevOpsCliUnavailableError",
          () =>
            executeJson({
              cwd: input.cwd,
              args: [
                "repos",
                "pr",
                "list",
                ...detectArgs,
                "--creator",
                "me",
                "--status",
                "all",
                "--top",
                "1",
              ],
            }).pipe(
              Effect.flatMap((result): Effect.Effect<string, AzureDevOpsPullRequestCliError> => {
                const decoded = decodePullRequestListJson(result.stdout.trim() || "[]");
                const login = Result.isSuccess(decoded)
                  ? decoded.success.items[0]?.author?.login
                  : undefined;
                return login === undefined
                  ? Effect.fail(
                      new AzureDevOpsViewerUnavailableError({ command: "az", cwd: input.cwd }),
                    )
                  : Effect.succeed(login);
              }),
            ),
        ),
      );
    }),

    listPullRequests: Effect.fn("AzureDevOpsPullRequestCli.listPullRequests")(function (input) {
      return listPullRequestPage({
        cwd: input.cwd,
        repository: input.repository,
        state: input.state,
        involvement: input.involvement,
        viewer: input.viewer,
        author: input.author,
        limit: input.limit,
        skip: input.cursor?.delivered ?? 0,
        cursorAdvance: 0,
        items: [],
      });
    }),

    getPullRequest: Effect.fn("AzureDevOpsPullRequestCli.getPullRequest")(function (input) {
      return executeJson({
        cwd: input.cwd,
        args: ["repos", "pr", "show", ...detectArgs, "--id", String(input.number)],
      }).pipe(
        Effect.flatMap(
          (result): Effect.Effect<AzureDevOpsPullRequest, AzureDevOpsPullRequestCliError> => {
            const decoded = decodePullRequestJson(result.stdout.trim());
            if (!Result.isSuccess(decoded)) {
              return Effect.fail(
                new AzureDevOpsPullRequestReadError({
                  command: "az",
                  cwd: input.cwd,
                  operation: "getPullRequest",
                  cause: decoded.failure,
                }),
              );
            }
            return decoded.success === null
              ? Effect.fail(
                  new AzureDevOpsPullRequestIncompleteError({
                    command: "az",
                    cwd: input.cwd,
                    number: input.number,
                  }),
                )
              : Effect.succeed(decoded.success);
          },
        ),
      );
    }),

    readPolicies,

    listThreads: Effect.fn("AzureDevOpsPullRequestCli.listThreads")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "listThreads",
        resource: "pullRequestThreads",
        routeParameters: pullRequestRoute(input),
        // Threads come back on the line of the push they were written against; tracked to
        // the latest push against the merge base, they land on the line the Code tab shows.
        ...(input.iterationId === undefined
          ? {}
          : { queryParameters: [`$iteration=${input.iterationId}`, "$baseIteration=0"] }),
        maxOutputBytes: REVIEW_HISTORY_MAX_OUTPUT_BYTES,
        decode: (raw: string) => decodeThreadsJson(raw, input.iterationId),
      });
    }),

    listLabels: Effect.fn("AzureDevOpsPullRequestCli.listLabels")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "listLabels",
        resource: "pullRequestLabels",
        routeParameters: pullRequestRoute(input),
        decode: decodeLabelsJson,
      });
    }),

    createThread: Effect.fn("AzureDevOpsPullRequestCli.createThread")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "createThread",
        resource: "pullRequestThreads",
        routeParameters: pullRequestRoute(input),
        send: {
          method: "POST",
          body: {
            comments: [{ parentCommentId: 0, content: input.body, commentType: "text" }],
            status: "active",
            ...(input.anchor === undefined ? {} : { threadContext: threadContext(input.anchor) }),
          },
        },
        decode: ignoreAnswer,
      });
    }),

    replyToThread: Effect.fn("AzureDevOpsPullRequestCli.replyToThread")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "replyToThread",
        resource: "pullRequestThreadComments",
        routeParameters: [...pullRequestRoute(input), `threadId=${input.threadId}`],
        // Comment 1 is the one that opened the thread.
        send: {
          method: "POST",
          body: { content: input.body, parentCommentId: 1, commentType: "text" },
        },
        decode: ignoreAnswer,
      });
    }),

    setThreadResolution: Effect.fn("AzureDevOpsPullRequestCli.setThreadResolution")(
      function (input) {
        return invoke({
          cwd: input.cwd,
          operation: "setThreadResolution",
          resource: "pullRequestThreads",
          routeParameters: [...pullRequestRoute(input), `threadId=${input.threadId}`],
          send: { method: "PATCH", body: { status: input.resolved ? "fixed" : "active" } },
          decode: ignoreAnswer,
        });
      },
    ),

    listIterations: Effect.fn("AzureDevOpsPullRequestCli.listIterations")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "listIterations",
        resource: "pullRequestIterations",
        routeParameters: pullRequestRoute(input),
        maxOutputBytes: REVIEW_HISTORY_MAX_OUTPUT_BYTES,
        decode: decodeIterationsJson,
      });
    }),

    listIterationChanges: Effect.fn("AzureDevOpsPullRequestCli.listIterationChanges")(
      function (input) {
        const page = (skip: number) =>
          invoke({
            cwd: input.cwd,
            operation: "listIterationChanges",
            resource: "pullRequestIterationChanges",
            routeParameters: [...pullRequestRoute(input), `iterationId=${input.iterationId}`],
            queryParameters: [`$top=${CHANGE_ENTRIES_PER_PAGE}`, `$skip=${skip}`],
            maxOutputBytes: CHANGE_ENTRIES_MAX_OUTPUT_BYTES,
            decode: decodeIterationChangesJson,
          });
        const from = (
          skip: number,
          collected: ReadonlyArray<AzureDevOpsChangeEntry>,
        ): Effect.Effect<AzureDevOpsIterationChanges, AzureDevOpsPullRequestCliError> =>
          page(skip).pipe(
            Effect.flatMap((answer) => {
              const changes = [...collected, ...answer.changes];
              if (answer.nextSkip === null) return Effect.succeed({ changes, truncated: false });
              return answer.nextSkip <= skip || answer.nextSkip >= MAX_CHANGE_ENTRIES
                ? Effect.succeed({ changes, truncated: true })
                : from(answer.nextSkip, changes);
            }),
          );
        return from(0, []);
      },
    ),

    readBlobs: Effect.fn("AzureDevOpsPullRequestCli.readBlobs")(function* (input) {
      const requested = new Map<string, string>();
      // Azure states ids in uppercase and names entries in lowercase.
      for (const id of input.objectIds) {
        const key = id.toLowerCase();
        if (BLOB_ID.test(id) && !requested.has(key)) requested.set(key, id);
      }
      if (requested.size === 0) return new Map<string, AzureDevOpsItemContent>();
      const readFailure = (cause: unknown) =>
        new AzureDevOpsPullRequestReadError({
          command: "az",
          cwd: input.cwd,
          operation: "readBlobs",
          cause,
        });
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-azure-blobs-" })
            .pipe(Effect.mapError(readFailure));
          const request = `${directory}/ids.json`;
          // invoke refuses to overwrite its output, so the archive gets a name nothing holds yet.
          const archive = `${directory}/blobs.zip`;
          yield* fileSystem
            .writeFileString(
              request,
              `[${[...requested.values()].map((id) => `"${id}"`).join(",")}]`,
            )
            .pipe(Effect.mapError(readFailure));
          yield* azure.execute({
            cwd: input.cwd,
            args: [
              "devops",
              "invoke",
              ...detectArgs,
              "--area",
              "git",
              "--resource",
              "blobs",
              "--api-version",
              REST_API_VERSION,
              "--route-parameters",
              ...repositoryRoute(input.location),
              "--http-method",
              "POST",
              "--in-file",
              request,
              "--accept-media-type",
              "application/zip",
              "--out-file",
              archive,
              "--only-show-errors",
            ],
          });
          const size = yield* fileSystem.stat(archive).pipe(
            Effect.map((info) => Number(info.size)),
            Effect.mapError(readFailure),
          );
          const contents = new Map<string, AzureDevOpsItemContent>();
          if (size > BLOB_ARCHIVE_MAX_BYTES) return contents;
          const zip = yield* fileSystem.readFile(archive).pipe(Effect.mapError(readFailure));
          const entries = readBlobZip(zip, BLOB_MAX_BYTES, BLOB_BATCH_MAX_BYTES);
          if (entries === null) return yield* readFailure("Azure returned an unreadable archive.");
          for (const [id, bytes] of entries) {
            const content = requested.has(id) ? blobContent(bytes) : null;
            if (content !== null) contents.set(id, content);
          }
          return contents;
        }),
      );
    }),

    readItemContent: Effect.fn("AzureDevOpsPullRequestCli.readItemContent")(function (input) {
      return invoke({
        cwd: input.cwd,
        operation: "readItemContent",
        resource: "items",
        routeParameters: repositoryRoute(input.location),
        queryParameters: [
          // `az devops invoke` does not escape query values, so `#` or `&` in a path would truncate it.
          `path=${encodeURIComponent(toItemPath(input.path))}`,
          "versionDescriptor.versionType=commit",
          `versionDescriptor.version=${input.commit}`,
          "includeContent=true",
          // Encoded content cannot identify binaries; request Azure's binary flag.
          "includeContentMetadata=true",
          // `az devops invoke` requires JSON; otherwise Azure returns raw file bytes.
          "$format=json",
        ],
        maxOutputBytes: ITEM_CONTENT_MAX_OUTPUT_BYTES,
        decode: decodeItemContentJson,
      });
    }),

    setPullRequestReviewers: Effect.fn("AzureDevOpsPullRequestCli.setPullRequestReviewers")(
      function* (input) {
        if (input.reviewers.some((reviewer) => !isReviewerName(reviewer))) {
          return yield* new AzureDevOpsReviewerNameError({ command: "az", cwd: input.cwd });
        }
        return yield* azure
          .execute({
            cwd: input.cwd,
            args: [
              "repos",
              "pr",
              "reviewer",
              input.requested ? "add" : "remove",
              ...detectArgs,
              "--id",
              String(input.number),
              // Repeating `--reviewers` replaces the earlier list.
              "--reviewers",
              ...input.reviewers,
              "--only-show-errors",
              "--output",
              "json",
            ],
          })
          .pipe(Effect.asVoid);
      },
    ),

    runPullRequestAction: Effect.fn("AzureDevOpsPullRequestCli.runPullRequestAction")(
      function* (input) {
        const { cwd, number, action, mergeMethod } = input;
        const update = (args: ReadonlyArray<string>) =>
          executeJson({
            cwd,
            args: ["repos", "pr", "update", ...detectArgs, "--id", String(number), ...args],
          });
        const rebases =
          mergeMethod === "rebase" && (action === "merge" || action === "enable-auto-merge");
        const rebased = rebases ? yield* rebasePullRequest({ cwd, number, action }) : undefined;
        // Auto-complete needs the account's identity id, which `pr update` looks up. Without
        // `--squash` it leaves the strategy just set alone.
        const result =
          rebased !== undefined && action === "merge"
            ? rebased
            : yield* update(actionArgs(action, rebases ? undefined : mergeMethod));
        // Both print the pull request they left, in the shape `pr show` prints.
        const decoded = decodePullRequestJson(result.stdout.trim());
        return Result.isSuccess(decoded) ? (decoded.success ?? undefined) : undefined;
      },
    ),

    updatePullRequest: Effect.fn("AzureDevOpsPullRequestCli.updatePullRequest")(function (input) {
      // One argv entry preserves leading dashes and multi-string descriptions.
      const fields = [
        ...(input.title === undefined ? [] : [AzureDevOpsCli.textOption("--title", input.title)]),
        ...(input.body === undefined
          ? []
          : [AzureDevOpsCli.textOption("--description", input.body)]),
      ];
      // az has one stdin, so each value read from it needs its own call.
      const batches =
        fields.filter((field) => field.stdin !== undefined).length > 1
          ? fields.map((field) => [field])
          : [fields];
      return Effect.forEach(
        batches,
        (batch) => {
          const stdin = batch.find((field) => field.stdin !== undefined)?.stdin;
          return azure.execute({
            cwd: input.cwd,
            args: [
              "repos",
              "pr",
              "update",
              ...detectArgs,
              "--id",
              String(input.number),
              ...batch.map((field) => field.arg),
              "--only-show-errors",
              "--output",
              "json",
            ],
            ...(stdin === undefined ? {} : { stdin }),
          });
        },
        { discard: true },
      );
    }),
  });
});

export const layer = Layer.effect(AzureDevOpsPullRequestCli, make);
