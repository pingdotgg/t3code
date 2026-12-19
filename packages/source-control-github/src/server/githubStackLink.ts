import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GitHubRest from "./GitHubRest.ts";
import {
  decodePullRequestStacksJson,
  type GitHubPullRequestStack,
} from "./gitHubPullRequestJson.ts";
import { GitHubStackResponseInvalidError } from "./githubStackActions.ts";

/** GitHub stacks are linear, so a layer that already has one above it cannot take another. */
export class GitHubStackBranchedError extends Schema.TaggedError<GitHubStackBranchedError>()(
  "GitHubStackBranchedError",
  {
    repository: Schema.String,
    number: Schema.Int,
    stackNumber: Schema.Int,
    below: Schema.Int,
    above: Schema.Int,
  },
) {
  override get message(): string {
    return `PR #${this.below} already has PR #${this.above} above it in stack #${this.stackNumber}, so PR #${this.number} cannot join that stack.`;
  }
}

export class GitHubStackTooTallError extends Schema.TaggedError<GitHubStackTooTallError>()(
  "GitHubStackTooTallError",
  { repository: Schema.String, number: Schema.Int, limit: Schema.Int },
) {
  override get message(): string {
    return `PR #${this.number} sits on more than ${this.limit} open PRs, so it was not stacked.`;
  }
}

const PullRequestRef = Schema.Struct({
  number: Schema.Int,
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({ default_branch: Schema.String }),
  }),
});
const decodePullRequest = Schema.decodeEffect(Schema.fromJsonString(PullRequestRef));
const decodePullRequests = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(PullRequestRef)));
const decodeBranch = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ protected: Schema.Boolean })),
);
const decodeBranchRules = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ type: Schema.String }))),
);
// Rulesets leave a branch's `protected` flag false. A branch that only changes through pull
// requests, or can't be deleted, outlives any one PR, so it is never a stack layer.
const INTEGRATION_BRANCH_RULES = new Set(["pull_request", "deletion"]);

// Well past any stack a person reviews; it only stops a base-branch cycle.
const MAX_LAYERS = 30;

/**
 * Puts a pull request into a native stack with the open pull requests below it, which its base
 * branch chain names: extends the stack the layer below is the top of, or creates one. Null when
 * there is nothing below it to stack on, or the host has no stacks.
 */
export const linkGitHubPullRequestStack = Effect.fn("linkGitHubPullRequestStack")(
  function* (input: {
    readonly repository: string;
    readonly host: string;
    readonly number: number;
  }) {
    const api = yield* GitHubRest.GitHubRest;
    const [owner] = input.repository.split("/");
    const endpoint = `repos/${input.repository}`;
    const identity = { repository: input.repository, number: input.number, stackNumber: 0 };
    const invalid = (cause: unknown) => new GitHubStackResponseInvalidError({ ...identity, cause });
    const rest = (path: string, body?: unknown) =>
      api.rest({
        host: input.host,
        operation: "linkPullRequestStack",
        path,
        ...(body === undefined ? {} : { method: "POST" as const, body, allowReserve: true }),
      });
    const stackOf = Effect.fnUntraced(function* (number: number) {
      const response = yield* rest(`${endpoint}/stacks?pull_request=${number}`);
      const decoded = decodePullRequestStacksJson(response.body);
      if (Result.isFailure(decoded)) return yield* invalid(decoded.failure);
      return decoded.success;
    });
    const stackFrom = Effect.fnUntraced(function* (body: string) {
      const decoded = decodePullRequestStacksJson(`[${body}]`);
      if (Result.isFailure(decoded) || decoded.success === null)
        return yield* invalid(Result.isFailure(decoded) ? decoded.failure : undefined);
      return decoded.success;
    });

    return yield* Effect.gen(function* () {
      const own = yield* stackOf(input.number);
      if (own !== null) return own;
      let current = yield* rest(`${endpoint}/pulls/${input.number}`).pipe(
        Effect.flatMap((response) =>
          decodePullRequest(response.body).pipe(Effect.mapError(invalid)),
        ),
      );
      // A develop or release branch's own PR into main is a release, not the layer below.
      const isIntegrationBranch = Effect.fnUntraced(function* (branch: string) {
        const path = encodeURIComponent(branch);
        const info = yield* rest(`${endpoint}/branches/${path}`).pipe(
          Effect.flatMap((response) => decodeBranch(response.body).pipe(Effect.mapError(invalid))),
        );
        if (info.protected) return true;
        const rules = yield* rest(`${endpoint}/rules/branches/${path}`).pipe(
          Effect.flatMap((response) =>
            decodeBranchRules(response.body).pipe(Effect.mapError(invalid)),
          ),
        );
        return rules.some((rule) => INTEGRATION_BRANCH_RULES.has(rule.type));
      });
      // Top first; reversed into the host's bottom-to-top order when sent.
      const above = [input.number];
      while (
        current.base.ref !== current.base.repo.default_branch &&
        !(yield* isIntegrationBranch(current.base.ref))
      ) {
        const head = encodeURIComponent(`${owner}:${current.base.ref}`);
        const [below] = yield* rest(`${endpoint}/pulls?state=open&head=${head}&per_page=1`).pipe(
          Effect.flatMap((response) =>
            decodePullRequests(response.body).pipe(Effect.mapError(invalid)),
          ),
        );
        if (below === undefined) break;
        const stack = yield* stackOf(below.number);
        if (stack !== null) {
          const top = stack.layers.at(-1);
          if (top?.number !== below.number)
            return yield* new GitHubStackBranchedError({
              ...identity,
              stackNumber: stack.number,
              below: below.number,
              above: top?.number ?? input.number,
            });
          const added = yield* rest(`${endpoint}/stacks/${stack.number}/add`, {
            pull_requests: above.toReversed(),
          });
          return yield* stackFrom(added.body);
        }
        // Stacking only the top of a longer chain would leave its bottom out of every merge.
        if (above.length === MAX_LAYERS)
          return yield* new GitHubStackTooTallError({
            repository: input.repository,
            number: input.number,
            limit: MAX_LAYERS,
          });
        above.push(below.number);
        current = below;
      }
      if (above.length < 2) return null;
      const created = yield* rest(`${endpoint}/stacks`, { pull_requests: above.toReversed() });
      return yield* stackFrom(created.body);
    }).pipe(
      // Host replies carry only the API url; this is the page gh stack links to.
      Effect.map((stack) =>
        stack === null
          ? null
          : { ...stack, url: `https://${input.host}/${input.repository}/stack/${stack.number}` },
      ),
      // 404 means this host has no stacks.
      Effect.catchTags({
        GitHubApiNotFoundError: () => Effect.succeed<GitHubPullRequestStack | null>(null),
      }),
    );
  },
);
