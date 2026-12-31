import { TrimmedNonEmptyString as Text } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { consoleUrl } from "../shared/definition.ts";
import { CodeCommitCli, CodeCommitCliError } from "./CodeCommitCli.ts";

const timestamp = Schema.Union([Text, Schema.Number]);
function utc(value: string | number) {
  return Option.getOrNull(
    Option.map(DateTime.make(typeof value === "number" ? value * 1000 : value), DateTime.formatIso),
  );
}
const decodePull = Schema.decodeUnknownOption(
  Schema.Struct({
    pullRequest: Schema.Struct({
      pullRequestId: Text,
      title: Text,
      description: Schema.optional(Schema.String),
      authorArn: Text,
      creationDate: timestamp,
      lastActivityDate: timestamp,
      pullRequestStatus: Schema.Literals(["OPEN", "CLOSED"]),
      pullRequestTargets: Schema.NonEmptyArray(
        Schema.Struct({
          repositoryName: Text,
          sourceReference: Text,
          destinationReference: Text,
          sourceCommit: Text.check(Schema.isPattern(/^[a-f0-9]{40}$/iu)),
          mergeMetadata: Schema.optional(Schema.Struct({ isMerged: Schema.Boolean })),
        }),
      ),
    }),
  }),
);
const decodeList = Schema.decodeUnknownOption(
  Schema.Struct({ pullRequestIds: Schema.Array(Text), NextToken: Schema.optional(Text) }),
);
export type Target = { region: string; repository: string; cwd: string };
export function invalid(cwd: string, detail: string) {
  return new CodeCommitCliError({ cwd, operation: "CodeCommit", detail });
}
export const parsePull = Effect.fn("CodeCommit.parsePull")(function* (
  target: Target,
  raw: unknown,
  id?: string,
) {
  const parsed = decodePull(raw);
  if (parsed._tag === "None") return yield* invalid(target.cwd, "Invalid CodeCommit pull request.");
  const pull = parsed.value.pullRequest;
  const ref = pull.pullRequestTargets[0];
  const number = Number(pull.pullRequestId);
  if (
    (id && pull.pullRequestId !== id) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    ref.repositoryName !== target.repository
  )
    return yield* invalid(target.cwd, "CodeCommit pull request does not match this repository.");
  const createdAt = utc(pull.creationDate);
  const updatedAt = utc(pull.lastActivityDate);
  if (!createdAt || !updatedAt) return yield* invalid(target.cwd, "Invalid CodeCommit timestamp.");
  const state = ref.mergeMetadata?.isMerged
    ? "merged"
    : pull.pullRequestStatus === "OPEN"
      ? "open"
      : "closed";
  return {
    number,
    title: pull.title,
    url: consoleUrl(target.region, target.repository, `pull-requests/${number}/details`),
    author: { login: pull.authorArn.split("/").at(-1)!, name: null, avatarUrl: null },
    headBranch: ref.sourceReference.replace(/^refs\/heads\//u, ""),
    baseBranch: ref.destinationReference.replace(/^refs\/heads\//u, ""),
    headSha: ref.sourceCommit,
    state,
    isDraft: false,
    createdAt,
    updatedAt,
    closedAt: state === "open" ? null : updatedAt,
    mergedAt: state === "merged" ? updatedAt : null,
    body: pull.description ?? "",
    mergeability: "unknown",
    labels: [],
    reviewRequestLogins: [],
    additions: 0,
    deletions: 0,
  } as const;
});
export type Pull = Effect.Success<ReturnType<typeof parsePull>>;
export const makePulls = Effect.gen(function* () {
  const cli = yield* CodeCommitCli;
  const read = Effect.fn("CodeCommit.read")(function* (target: Target, id: string) {
    const raw = yield* cli.run({
      ...target,
      operation: "getPullRequest",
      args: ["get-pull-request", "--pull-request-id", id],
    });
    return yield* parsePull(target, raw, id);
  });
  const list = Effect.fn("CodeCommit.list")(function* (
    target: Target,
    state: string,
    limit: number,
    token?: string,
  ) {
    const raw = yield* cli.run({
      ...target,
      operation: "listPullRequests",
      args: [
        "list-pull-requests",
        "--repository-name",
        target.repository,
        ...(state === "all" ? [] : ["--pull-request-status", state === "open" ? "OPEN" : "CLOSED"]),
        "--max-items",
        String(limit),
        ...(token ? ["--starting-token=" + token] : []),
      ],
    });
    const page = decodeList(raw);
    if (page._tag === "None")
      return yield* invalid(target.cwd, "Invalid CodeCommit pull request list.");
    const pulls = yield* Effect.forEach(
      page.value.pullRequestIds.slice(0, limit),
      (id) => read(target, id),
      {
        concurrency: 3,
      },
    );
    return {
      items: pulls.filter((p) => state === "all" || p.state === state),
      next: page.value.NextToken,
    };
  });
  return { read, list };
});
