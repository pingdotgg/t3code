#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Release notes cover web, desktop, and server. Mobile ships its own store notes.
const MOBILE_SCOPES = new Set(["mobile", "mobile-nitro", "android", "ios"]);
const COMMIT_SCOPES = /^[a-z]+\(([^)]*)\)!?:/i;
const PULL_REQUEST_NUMBER = /\(#(\d+)\)$/;
const PULL_REQUEST_BODY_LIMIT = 300;
const PULL_REQUEST_BATCH_SIZE = 40;
const PULL_REQUEST_BATCH_CONCURRENCY = 3;
const PULL_REQUEST_FETCH_BUDGET = "3 minutes";
const COMMAND_TIMEOUT = "30 seconds";
const MULTI_PR_BATCH_RETRIES = 1;
const SINGLE_PR_RETRIES = 2;
const GITHUB_RETRIES = 2;
const STDERR_SNIPPET_LIMIT = 500;
const SUMMARY_MODEL = "gpt-6.1-terra";

const AUTH_ERROR_PATTERN =
  /\b(?:HTTP\s+40[13]|Bad credentials|FORBIDDEN|UNAUTHORIZED|Resource not accessible)\b/i;
const RATE_LIMIT_PATTERN = /\b(?:HTTP\s+429|RATE_LIMITED|rate limit)\b/i;
const GLOBAL_GRAPHQL_ERROR_TYPES = new Set(["FORBIDDEN", "UNAUTHORIZED", "RATE_LIMITED"]);

const SUMMARY_INSTRUCTIONS = `Write up to 7 bullet points for the T3 Code update popover. Cover web, desktop, and server. Mobile has its own release notes.

Give a feature a bullet only when it lets users do something they could not do before, removes a real limitation they hit in normal use, or cuts meaningful steps or wait time from a common task. Judge the outcome, regardless of the commit prefix. A new setting, a large diff, or support for one more edge case is not enough.

Lead with new capabilities. Give a bug fix its own bullet only when the source shows lost work or a core workflow that users could not complete in normal use. Leave isolated failures, cosmetic polish, and routine fixes in the count. Skip internal work, docs, tests, and dependency bumps. Group commits only when they deliver the same user outcome. Seven is a ceiling. Stop when the qualifying changes run out, even if that leaves zero bullets.

Each bullet has a short feature name and one sentence of at most 20 words. Say what the user can do or what now works. Use product names people see in the app and leave out protocol or implementation details. Describe the shipped behavior at the end of the range. Mark user-accessible Labs or beta features "(beta)". Skip dev-only features. No title, headings, introduction, example prompts, hype, PR numbers, or em dashes.

Return JSON with a "highlights" array. For each highlight, give "label" (plain text, no final period), "detail" (one sentence), and "commits" (the bracketed input numbers of all commits it covers). Use the subjects and PR descriptions as source material. The release script adds the formatting, count of remaining fixes and performance improvements, and contributor credit.`;

// Stable releases also draft the in-app "what's new" entry a maintainer edits into apps/marketing/src/whats-new.
const WHATS_NEW_INSTRUCTIONS = `

Also return "whatsNew", a draft for the dialog the app shows after this update. Give "headline" (at most 10 words, no final period), "note" (two or three sentences in first person plural, warm and specific about what changed, no hype, no exclamation marks), and "highlights": three to five of your highlights as "title" and "body" (one sentence a user can act on). Use only changes from the input.`;

class EmptyReleaseRangeError extends Schema.TaggedError<EmptyReleaseRangeError>()(
  "EmptyReleaseRangeError",
  { range: Schema.String },
) {}

class CommandFailedError extends Schema.TaggedError<CommandFailedError>()("CommandFailedError", {
  command: Schema.String,
  exitCode: Schema.Number,
  stderr: Schema.String,
  stdoutSnippet: Schema.String,
}) {
  override get message() {
    const detail = this.stderr.trim() || this.stdoutSnippet.trim();
    return `${this.command} exited with code ${String(this.exitCode)}${detail ? `: ${detail}` : ""}`;
  }
}

interface ReleaseCommit {
  readonly subject: string;
  readonly authorName: string;
}

const PullRequest = Schema.Struct({
  body: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFiles: Schema.Number,
  author: Schema.NullOr(
    Schema.Struct({
      __typename: Schema.String,
      login: Schema.String,
      name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
export type PullRequest = typeof PullRequest.Type;

const PullRequestQueryError = Schema.Struct({
  type: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
});

const PullRequestQueryResponse = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        repository: Schema.optional(
          Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(PullRequest))),
        ),
      }),
    ),
  ),
  errors: Schema.optional(Schema.Array(PullRequestQueryError)),
});

const GeneratedNotes = Schema.Struct({ body: Schema.String });

const SummaryResponse = Schema.Struct({
  status: Schema.String,
  output: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optional(
        Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
      ),
    }),
  ),
  usage: Schema.optional(
    Schema.Struct({ input_tokens: Schema.Number, output_tokens: Schema.Number }),
  ),
});

const ReleaseHighlights = Schema.Struct({
  highlights: Schema.Array(
    Schema.Struct({
      label: Schema.NonEmptyString,
      detail: Schema.NonEmptyString,
      commits: Schema.NonEmptyArray(Schema.Int),
    }),
  ),
});
const decodeHighlights = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseHighlights));

const WhatsNewDraft = Schema.Struct({
  whatsNew: Schema.Struct({
    headline: Schema.NonEmptyString,
    note: Schema.NonEmptyString,
    highlights: Schema.Array(
      Schema.Struct({ title: Schema.NonEmptyString, body: Schema.NonEmptyString }),
    ),
  }),
});
const decodeWhatsNewDraft = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsNewDraft));

class SummaryRequestError extends Schema.TaggedError<SummaryRequestError>()("SummaryRequestError", {
  status: Schema.Number,
  body: Schema.String,
}) {}

export function formatReleaseSummary(
  commits: ReadonlyArray<ReleaseCommit>,
  selected: (typeof ReleaseHighlights.Type)["highlights"],
): Option.Option<string> {
  // A citation out of range or of a mobile-only commit loses that citation, not the summary.
  const highlights = selected
    .flatMap((highlight) => {
      const cited = highlight.commits.filter((id) => {
        const commit = commits[id - 1];
        return commit !== undefined && isReleaseNoteCommit(commit);
      });
      return cited.length === 0 ? [] : [{ ...highlight, commits: cited }];
    })
    .slice(0, 7);
  const covered = new Set(highlights.flatMap((highlight) => highlight.commits));
  const bullets = highlights.map(
    ({ label, detail }) => `- **${label.replace(/\.$/, "")}.** ${detail}`,
  );
  const remaining = commits.flatMap((commit, index) => {
    if (covered.has(index + 1) || !isReleaseNoteCommit(commit)) return [];
    return /^(fix|perf)(?:\([^)]*\))?!?:/i.exec(commit.subject)?.[1]?.toLowerCase() ?? [];
  });
  if (remaining.length === 0) return Option.some(bullets.join("\n"));

  const count = remaining.length;
  let kind = "bug fixes and performance improvements";
  if (!remaining.includes("perf")) kind = count === 1 ? "bug fix" : "bug fixes";
  if (!remaining.includes("fix"))
    kind = count === 1 ? "performance improvement" : "performance improvements";
  // Older popovers skip headings. A footer paragraph would hide the bullets on those clients.
  return Option.some(
    bullets.length
      ? `${bullets.join("\n")}\n\n### Plus ${count} more ${kind}.`
      : `**${count} ${kind}.**`,
  );
}

const pullRequestNumber = (subject: string) => {
  const match = PULL_REQUEST_NUMBER.exec(subject);
  return match ? Number(match[1]) : undefined;
};

/** Drops a commit only when every scope is mobile, so `fix(web,mobile)` stays. */
export function isReleaseNoteCommit(commit: ReleaseCommit): boolean {
  const scopes = COMMIT_SCOPES.exec(commit.subject)?.[1]?.split(",");
  return !scopes?.every((scope) => MOBILE_SCOPES.has(scope.trim().toLowerCase()));
}

/** Keeps the prose of a PR body: no images, tables, headings, HTML, or verification sections. */
function trimPullRequestBody(body: string, limit = PULL_REQUEST_BODY_LIMIT): string {
  const [prose = ""] = body.split(/\n#+\s*(?:Verification|Council|Test|Testing|Screenshots)\b/i);
  const text = prose
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^\s*[!|#<]/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  // Keep half an emoji out: a lone surrogate is not well-formed Unicode, so the request can be rejected.
  return `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

function buildSummaryInput(
  commits: ReadonlyArray<ReleaseCommit>,
  pullRequests: ReadonlyMap<number, PullRequest>,
): string {
  return commits
    .flatMap((commit, index) => {
      if (!isReleaseNoteCommit(commit)) return [];
      const { subject } = commit;
      const source = `[${index + 1}] ${subject}`;
      const number = pullRequestNumber(subject);
      const pullRequest = number === undefined ? undefined : pullRequests.get(number);
      if (!pullRequest) return [source];
      const line = `${source} [+${pullRequest.additions} -${pullRequest.deletions}, ${pullRequest.changedFiles} files]`;
      const body = trimPullRequestBody(pullRequest.body);
      return body ? [line, `  > ${body}`] : [line];
    })
    .join("\n");
}

/** PR authors without bots, plus authors of direct pushes who have no PR in the range. */
export function countContributors(
  commits: ReadonlyArray<ReleaseCommit>,
  pullRequests: ReadonlyMap<number, PullRequest>,
): number {
  const people = new Set<string>();
  // A PR's squash commit carries its author's git name, which may differ from the profile name.
  const prAuthorNames = new Set<string>();
  const directAuthors: string[] = [];
  for (const commit of commits) {
    const number = pullRequestNumber(commit.subject);
    const author = number === undefined ? undefined : pullRequests.get(number)?.author;
    if (!author) {
      directAuthors.push(commit.authorName);
      continue;
    }
    if (author.__typename === "Bot" || author.login.endsWith("[bot]")) continue;
    people.add(author.login);
    prAuthorNames.add(commit.authorName);
    if (author.name) prAuthorNames.add(author.name);
  }
  for (const name of directAuthors) {
    if (!name.endsWith("[bot]") && !prAuthorNames.has(name)) people.add(name);
  }
  return people.size;
}

/** No date here: the app shows how long ago a release shipped, and GitHub shows the date. */
function buildReleaseHeader(version: string, changes: number, contributors: number): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  return `**v${version.replace(/^v/, "")}** · ${plural(changes, "change")} from ${plural(contributors, "contributor")}`;
}

/** The summary leads; GitHub's full list folds under it. Clients cut the body at `<details>`. */
function assembleReleaseNotes(header: string, summary: string, fullChangelog: string): string {
  const folded = `<details>\n<summary>Full changelog</summary>\n\n${fullChangelog.trim()}\n\n</details>\n`;
  return [header, summary, folded].filter(Boolean).join("\n\n");
}

const decodePullRequestQueryResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(PullRequestQueryResponse),
);

const runProcess = Effect.fn("generateReleaseNotes.runProcess")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(command, args));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }),
  ).pipe(Effect.timeout(COMMAND_TIMEOUT));
});

const runChecked = Effect.fn("generateReleaseNotes.runChecked")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const { stdout, stderr, exitCode } = yield* runProcess(command, args);
  if (exitCode !== 0) {
    return yield* new CommandFailedError({
      command,
      exitCode,
      stderr: stderr.slice(0, STDERR_SNIPPET_LIMIT),
      stdoutSnippet: stdout.slice(0, STDERR_SNIPPET_LIMIT),
    });
  }
  return stdout;
});

const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const readCommits = Effect.fn("generateReleaseNotes.readCommits")(function* (
  previousTag: string,
  ref: string,
) {
  const log = yield* runChecked("git", [
    "log",
    "--reverse",
    "--format=%s%x1f%an",
    `${previousTag}..${ref}`,
  ]);
  return log
    .split("\n")
    .filter((line) => line !== "")
    .map((line): ReleaseCommit => {
      const [subject = "", authorName = ""] = line.split("\x1f");
      return { subject, authorName };
    });
});

type BatchOutcome =
  | { readonly _tag: "done" }
  | { readonly _tag: "global"; readonly rateLimited: boolean; readonly reason: string }
  | {
      readonly _tag: "retry";
      readonly remaining: ReadonlyArray<number>;
      readonly reason: string;
    };

function aliasNumberFromPath(path: ReadonlyArray<string | number> | undefined): number | undefined {
  for (const segment of path ?? []) {
    if (typeof segment !== "string") continue;
    const match = /^pr(\d+)$/.exec(segment);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function classifyPullRequestBatchResponse(
  batch: ReadonlyArray<number>,
  result: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
  pullRequests: Map<number, PullRequest>,
): BatchOutcome {
  // gh exits 1 on partial GraphQL errors (such as a deleted PR number) while still emitting JSON on stdout.
  const decoded = decodePullRequestQueryResponse(result.stdout);
  if (Option.isSome(decoded)) {
    const repository = decoded.value.data?.repository ?? undefined;
    const errors = decoded.value.errors ?? [];
    if (repository !== undefined || errors.length > 0) {
      if (repository) {
        for (const [alias, pullRequest] of Object.entries(repository)) {
          if (pullRequest) pullRequests.set(Number(alias.slice(2)), pullRequest);
        }
      }
      for (const error of errors) {
        const type = error.type ?? "";
        const message = error.message ?? "";
        if (type === "RATE_LIMITED" || RATE_LIMIT_PATTERN.test(message)) {
          return { _tag: "global", rateLimited: true, reason: message || type };
        }
        if (GLOBAL_GRAPHQL_ERROR_TYPES.has(type) || AUTH_ERROR_PATTERN.test(message)) {
          return { _tag: "global", rateLimited: false, reason: message || type };
        }
      }

      const notFoundIds = new Set<number>();
      const transientErrors: Array<string> = [];
      for (const error of errors) {
        if (error.type === "NOT_FOUND") {
          const id = aliasNumberFromPath(error.path);
          if (id !== undefined) {
            notFoundIds.add(id);
            continue;
          }
          if (repository === undefined) {
            return { _tag: "global", rateLimited: false, reason: error.message ?? "NOT_FOUND" };
          }
          continue;
        }
        transientErrors.push(error.message ?? error.type ?? "GraphQL error");
      }

      if (transientErrors.length === 0 && repository !== undefined) {
        return { _tag: "done" };
      }
      const remaining = batch.filter((id) => !pullRequests.has(id) && !notFoundIds.has(id));
      if (remaining.length === 0) return { _tag: "done" };
      return {
        _tag: "retry",
        remaining,
        reason: transientErrors.join("; ") || "missing GraphQL repository data",
      };
    }
  }

  const combined = `${result.stderr}\n${result.stdout.slice(0, STDERR_SNIPPET_LIMIT)}`;
  const detail = result.stderr.trim() || result.stdout.slice(0, STDERR_SNIPPET_LIMIT).trim();
  const reason = `gh api graphql exited with code ${String(result.exitCode)}${detail ? `: ${detail}` : ""}`;
  if (RATE_LIMIT_PATTERN.test(combined)) {
    return { _tag: "global", rateLimited: true, reason };
  }
  if (AUTH_ERROR_PATTERN.test(combined)) {
    return { _tag: "global", rateLimited: false, reason };
  }
  return { _tag: "retry", remaining: batch, reason };
}

const executePullRequestBatch = Effect.fn("generateReleaseNotes.executePullRequestBatch")(
  function* (
    owner: string,
    name: string,
    batch: ReadonlyArray<number>,
    pullRequests: Map<number, PullRequest>,
  ): Effect.fn.Return<BatchOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
    const fields = batch
      .map(
        (number) =>
          `pr${number}: pullRequest(number: ${number}) { body additions deletions changedFiles author { __typename login ... on User { name } } }`,
      )
      .join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    return yield* runProcess("gh", [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
    ]).pipe(
      Effect.map((result) => classifyPullRequestBatchResponse(batch, result, pullRequests)),
      Effect.catch((error): Effect.Effect<BatchOutcome> => {
        if (error._tag === "TimeoutError") {
          return Effect.succeed({
            _tag: "retry",
            remaining: batch,
            reason: `gh api graphql timed out after ${COMMAND_TIMEOUT}`,
          });
        }
        return Effect.succeed({ _tag: "global", rateLimited: false, reason: error.message });
      }),
    );
  },
);

/** Retries transient batch failures, narrows partial failures, and aborts on global auth or rate-limit errors. */
const collectPullRequestBatch = Effect.fn("generateReleaseNotes.collectPullRequestBatch")(
  function* (
    owner: string,
    name: string,
    batch: ReadonlyArray<number>,
    pullRequests: Map<number, PullRequest>,
    state: { aborted: boolean },
  ): Effect.fn.Return<void, never, ChildProcessSpawner.ChildProcessSpawner> {
    if (state.aborted || batch.length === 0) return;

    const maxRetries = batch.length > 1 ? MULTI_PR_BATCH_RETRIES : SINGLE_PR_RETRIES;
    let lastReason = "";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (state.aborted) return;
      if (attempt > 0) {
        yield* Effect.sleep(`${2 ** attempt} seconds`);
        if (state.aborted) return;
      }
      const outcome = yield* executePullRequestBatch(owner, name, batch, pullRequests);
      if (outcome._tag === "done") return;

      if (outcome._tag === "global") {
        if (outcome.rateLimited && attempt === 0) {
          lastReason = outcome.reason;
          continue;
        }
        if (!state.aborted) {
          state.aborted = true;
          yield* Effect.logWarning(
            `stopping pull request metadata fetches and falling back to commit subjects: ${outcome.reason}`,
          );
        }
        return;
      }

      // Partial progress narrows the next attempt immediately instead of re-fetching solved PRs.
      if (outcome.remaining.length < batch.length) {
        yield* collectPullRequestBatch(owner, name, outcome.remaining, pullRequests, state);
        return;
      }
      lastReason = outcome.reason;
    }

    if (state.aborted) return;
    if (batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      yield* Effect.logWarning(
        `pull request batch (${batch.length} PRs) failed, splitting in half: ${lastReason}`,
      );
      yield* collectPullRequestBatch(owner, name, batch.slice(0, mid), pullRequests, state);
      yield* collectPullRequestBatch(owner, name, batch.slice(mid), pullRequests, state);
      return;
    }

    yield* Effect.logWarning(
      `skipping PR #${String(batch[0])} after retries failed: ${lastReason}`,
    );
  },
);

const readPullRequests = Effect.fn("generateReleaseNotes.readPullRequests")(function* (
  repository: string,
  numbers: ReadonlyArray<number>,
) {
  const [owner = "", name = ""] = repository.split("/");
  const pullRequests = new Map<number, PullRequest>();
  const batches: Array<ReadonlyArray<number>> = [];
  for (let start = 0; start < numbers.length; start += PULL_REQUEST_BATCH_SIZE) {
    batches.push(numbers.slice(start, start + PULL_REQUEST_BATCH_SIZE));
  }
  const state = { aborted: false };
  const completed = yield* Effect.forEach(
    batches,
    (batch) => collectPullRequestBatch(owner, name, batch, pullRequests, state),
    { concurrency: PULL_REQUEST_BATCH_CONCURRENCY, discard: true },
  ).pipe(Effect.timeoutOption(PULL_REQUEST_FETCH_BUDGET));
  if (Option.isNone(completed)) {
    yield* Effect.logWarning(
      `pull request metadata fetch exceeded ${PULL_REQUEST_FETCH_BUDGET} after loading ${String(pullRequests.size)}/${String(numbers.length)} PRs; continuing with commit subjects for the rest`,
    );
  }
  return pullRequests;
});

const readFullChangelog = Effect.fn("generateReleaseNotes.readFullChangelog")(function* (options: {
  readonly repository: string;
  readonly tag: string;
  readonly ref: string;
  readonly previousTag: string;
}) {
  return yield* Effect.gen(function* () {
    const response = yield* runChecked("gh", [
      "api",
      `repos/${options.repository}/releases/generate-notes`,
      "-f",
      `tag_name=${options.tag}`,
      "-f",
      `target_commitish=${options.ref}`,
      "-f",
      `previous_tag_name=${options.previousTag}`,
    ]);
    return (yield* decodeJson(GeneratedNotes)(response)).body;
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("2 seconds"),
      times: GITHUB_RETRIES,
      while: (error) => {
        if (error._tag === "TimeoutError") return true;
        if (error._tag !== "CommandFailedError") return false;
        const text = `${error.stderr}\n${error.stdoutSnippet}`;
        return RATE_LIMIT_PATTERN.test(text) || !AUTH_ERROR_PATTERN.test(text);
      },
    }),
  );
});

function readResponseText(response: typeof SummaryResponse.Type) {
  // An incomplete response can carry partial text; publishing it would cut the notes short.
  if (response.status !== "completed") return Option.none();
  return Option.some(
    response.output
      .flatMap((item) => item.content ?? [])
      .flatMap((part) => (part.type === "output_text" && part.text ? [part.text] : []))
      .join("")
      .trim(),
  );
}

export function readReleaseHighlights(response: typeof SummaryResponse.Type) {
  return Option.map(
    Option.flatMap(readResponseText(response), decodeHighlights),
    ({ highlights }) => highlights,
  );
}

/** The draft manifest entry for apps/marketing/src/whats-new; a maintainer adds media. */
function formatWhatsNewDraft(version: string, date: string, response: typeof SummaryResponse.Type) {
  return Option.map(
    Option.flatMap(readResponseText(response), decodeWhatsNewDraft),
    ({ whatsNew }) =>
      `${JSON.stringify({ version: version.replace(/^v/, ""), date, ...whatsNew }, null, 2)}\n`,
  );
}

const summarize = Effect.fn("generateReleaseNotes.summarize")(function* (
  input: string,
  stable: boolean,
) {
  const apiKey = yield* Config.Redacted("OPENAI_API_KEY");
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.post("https://api.openai.com/v1/responses").pipe(
    HttpClientRequest.bearerToken(apiKey),
    HttpClientRequest.bodyJson({
      model: SUMMARY_MODEL,
      reasoning: { effort: "low" },
      instructions: stable ? SUMMARY_INSTRUCTIONS + WHATS_NEW_INSTRUCTIONS : SUMMARY_INSTRUCTIONS,
      text: { format: { type: "json_object" } },
      input: `Choose highlights as JSON from these commits:\n${input}`,
    }),
    Effect.flatMap(httpClient.execute),
    // The API explains a 400 in its body; without it a failed release cannot be diagnosed.
    Effect.flatMap((response) =>
      response.status >= 200 && response.status < 300
        ? response.json
        : Effect.flatMap(response.text, (body) =>
            Effect.fail(
              new SummaryRequestError({ status: response.status, body: body.slice(0, 2000) }),
            ),
          ),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(SummaryResponse)),
    Effect.timeout("3 minutes"),
    Effect.retry({
      schedule: Schedule.exponential("2 seconds"),
      times: 1,
      while: (error) => {
        if (error._tag === "TimeoutError") return true;
        if (error._tag !== "HttpClientError" && error._tag !== "SummaryRequestError") return false;
        const status = error._tag === "SummaryRequestError" ? error.status : error.response?.status;
        return status === undefined || status === 429 || status >= 500;
      },
    }),
  );
  yield* Effect.logInfo("release summary generated").pipe(
    Effect.annotateLogs({
      model: SUMMARY_MODEL,
      inputTokens: response.usage?.input_tokens,
      outputTokens: response.usage?.output_tokens,
    }),
  );
  return response;
});

const command = Command.make(
  "generate-release-notes",
  {
    repository: Flag.String("repository").pipe(Flag.withDescription("GitHub owner/name.")),
    tag: Flag.String("tag").pipe(Flag.withDescription("Tag being released.")),
    ref: Flag.String("ref").pipe(Flag.withDescription("Commit being released.")),
    previousTag: Flag.String("previous-tag").pipe(Flag.withDescription("Previous release tag.")),
    version: Flag.String("version").pipe(Flag.withDescription("Version shown in the header.")),
    output: Flag.String("output").pipe(Flag.withDescription("File to write the notes to.")),
    whatsNewOutput: Flag.String("whats-new-output").pipe(
      Flag.withDescription("File for a stable release's draft what's new entry."),
      Flag.optional,
    ),
  },
  ({ repository, tag, ref, previousTag, version, output, whatsNewOutput }) =>
    Effect.gen(function* () {
      const allCommits = yield* readCommits(previousTag, ref);
      if (allCommits.length === 0) {
        return yield* new EmptyReleaseRangeError({ range: `${previousTag}..${ref}` });
      }
      const numbers = [
        ...new Set(allCommits.flatMap(({ subject }) => pullRequestNumber(subject) ?? [])),
      ];
      const [pullRequests, fullChangelog] = yield* Effect.all(
        [
          readPullRequests(repository, numbers),
          readFullChangelog({ repository, tag, ref, previousTag }),
        ],
        { concurrency: "unbounded" },
      );
      const header = buildReleaseHeader(
        version,
        allCommits.length,
        countContributors(allCommits, pullRequests),
      );
      const input = buildSummaryInput(allCommits, pullRequests);
      const stable = !version.includes("-");
      const response = input === "" ? undefined : yield* summarize(input, stable);
      const selected = response === undefined ? Option.some([]) : readReleaseHighlights(response);
      const fs = yield* FileSystem.FileSystem;
      const draft =
        response === undefined || !stable
          ? Option.none()
          : formatWhatsNewDraft(
              version,
              DateTime.formatIso(yield* DateTime.now).slice(0, 10),
              response,
            );
      if (Option.isSome(draft) && Option.isSome(whatsNewOutput)) {
        yield* fs.writeFileString(whatsNewOutput.value, draft.value);
      }
      const summary = Option.flatMap(selected, (highlights) =>
        formatReleaseSummary(allCommits, highlights),
      );
      if (Option.isNone(summary)) {
        return yield* Effect.logWarning("no release summary, leaving GitHub's notes in place");
      }
      // Publish uses the file when it exists, so a partial write must never land at `output`.
      yield* fs.writeFileString(
        `${output}.tmp`,
        assembleReleaseNotes(header, summary.value, fullChangelog),
      );
      yield* fs.rename(`${output}.tmp`, output);
      yield* Effect.logInfo("release notes written").pipe(
        Effect.annotateLogs({ output, commits: allCommits.length }),
      );
    }),
).pipe(
  Command.withDescription("Write release notes with a model summary over GitHub's full list."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        FetchHttpClient.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
