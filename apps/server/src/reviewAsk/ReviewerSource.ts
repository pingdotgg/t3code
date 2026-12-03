import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

const GitLabPerson = Schema.Struct({
  username: Schema.String,
  name: Schema.String,
});

const ReviewdeskPerson = Schema.Struct({
  ...GitLabPerson.fields,
  reasons: Schema.Array(Schema.Struct({ text: Schema.String })),
});

const decodeReviewdesk = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      state: Schema.String,
      suggested: Schema.Array(ReviewdeskPerson),
      alternatives: Schema.Array(ReviewdeskPerson),
    }),
  ),
);

const ApprovalRule = Schema.Struct({
  name: Schema.String,
  rule_type: Schema.String,
  code_owner: Schema.optional(Schema.Boolean),
  eligible_approvers: Schema.optional(Schema.Array(GitLabPerson)),
  approved_by: Schema.optional(Schema.Array(Schema.Struct({ username: Schema.String }))),
});

const decodeApprovalState = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ rules: Schema.Array(ApprovalRule) })),
);

interface Reviewer {
  readonly name: string;
  readonly gitlabUsername: string;
  readonly reasons: ReadonlyArray<string>;
}

interface Suggestions {
  readonly source: "reviewdesk" | "gitlab" | "none";
  readonly people: ReadonlyArray<Reviewer>;
}

export class ReviewerSource extends Context.Service<
  ReviewerSource,
  {
    readonly suggest: (input: {
      readonly prUrl: string;
      readonly authorUsername?: string | undefined;
    }) => Effect.Effect<Suggestions>;
  }
>()("t3/reviewAsk/ReviewerSource") {}

function parseMergeRequest(prUrl: string) {
  const url = URL.parse(prUrl);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  const match = /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/([1-9]\d*)(?:\/.*)?$/.exec(
    url.pathname,
  );
  if (!match?.[1] || !match[2]) return undefined;
  try {
    return {
      host: url.host,
      project: encodeURIComponent(decodeURIComponent(match[1])),
      iid: match[2],
    };
  } catch {
    return undefined;
  }
}

function isMissingBinary(error: ProcessRunner.ProcessRunError) {
  if (error._tag !== "ProcessSpawnError") return false;
  const { cause } = error;
  return PlatformError.isPlatformError(cause)
    ? cause.reason._tag === "NotFound"
    : typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

function usableStdout(output: ProcessRunner.ProcessRunOutput | null) {
  return output?.code === 0 &&
    !output.timedOut &&
    !output.stdoutTruncated &&
    !output.stdoutInvalidUtf8
    ? output.stdout
    : undefined;
}

function uniqueReviewers(people: ReadonlyArray<Reviewer>, excluded: Set<string>) {
  return people.filter(({ gitlabUsername }) => {
    if (excluded.has(gitlabUsername)) return false;
    excluded.add(gitlabUsername);
    return true;
  });
}

function isCodeOwner(rule: typeof ApprovalRule.Type) {
  return rule.rule_type === "code_owner" || rule.code_owner === true;
}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;

  const collect = Effect.fn("ReviewerSource.collect")(function* ({
    prUrl,
    authorUsername,
  }: Parameters<ReviewerSource["Service"]["suggest"]>[0]): Effect.fn.Return<
    Suggestions & { readonly exitCode: number | null }
  > {
    const mr = parseMergeRequest(prUrl);
    if (!mr) return { source: "none", people: [], exitCode: null };

    const excluded = new Set(authorUsername === undefined ? [] : [authorUsername]);
    const args = ["reviewers", prUrl, "--json"];
    const output = yield* runner.run({ command: "reviewdesk", args, timeout: "10 seconds" }).pipe(
      Effect.catchIf(isMissingBinary, () =>
        runner.run({
          command: path.join(home, ".reviewdesk", "bin", "reviewdesk"),
          args,
          timeout: "10 seconds",
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    const stdout = usableStdout(output);
    if (stdout !== undefined) {
      const decoded = decodeReviewdesk(stdout);
      if (Option.isSome(decoded)) {
        const { state, suggested, alternatives } = decoded.value;
        if (state !== "facts-pending" || suggested.length > 0) {
          const people = uniqueReviewers(
            [...suggested, ...alternatives].map(({ name, username, reasons }) => ({
              name,
              gitlabUsername: username,
              reasons: reasons.map(({ text }) => text),
            })),
            excluded,
          );
          return { source: "reviewdesk", people, exitCode: output?.code ?? null };
        }
      }
    }

    const gitlab = yield* runner
      .run({
        command: "glab",
        args: [
          "api",
          `projects/${mr.project}/merge_requests/${mr.iid}/approval_state`,
          "--hostname",
          mr.host,
        ],
        timeout: "15 seconds",
      })
      .pipe(Effect.orElseSucceed(() => null));
    const gitlabStdout = usableStdout(gitlab);
    const exitCode = gitlab?.code ?? null;
    const approvalState =
      gitlabStdout === undefined ? Option.none() : decodeApprovalState(gitlabStdout);
    if (Option.isNone(approvalState)) return { source: "none", people: [], exitCode };

    const { rules } = approvalState.value;
    for (const rule of rules) {
      for (const approver of rule.approved_by ?? []) excluded.add(approver.username);
    }

    const people = uniqueReviewers(
      rules
        .toSorted((first, second) => Number(isCodeOwner(second)) - Number(isCodeOwner(first)))
        .flatMap((rule) => {
          const reason = isCodeOwner(rule) ? `Code owner: ${rule.name}` : rule.name;
          return (rule.eligible_approvers ?? []).map(({ name, username }) => ({
            name,
            gitlabUsername: username,
            reasons: [reason],
          }));
        }),
      excluded,
    );
    return { source: "gitlab", people, exitCode };
  });

  const suggest = Effect.fn("ReviewerSource.suggest")(function* (
    input: Parameters<ReviewerSource["Service"]["suggest"]>[0],
  ) {
    const { source, people, exitCode } = yield* collect(input);
    yield* Effect.logDebug("Reviewer suggestions").pipe(
      Effect.annotateLogs({ source, exitCode, count: people.length }),
    );
    return { source, people };
  });

  return ReviewerSource.of({ suggest });
});

export const layer = Layer.effect(ReviewerSource, make);
