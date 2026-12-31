import { GitRefName, TrimmedNonEmptyString as Text } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderError, type ChangeRequest } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import {
  SourceControlProvider,
  sourceBranch,
  type SourceControlProviderContext,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import { definition, KIND, remoteTarget, regionOf, repositoryName } from "../shared/definition.ts";
import { CodeCommitCli, codeCommitError } from "./CodeCommitCli.ts";
import { invalid, makePulls, parsePull, type Pull } from "./pullRequests.ts";

const decodeRepository = Schema.decodeUnknownOption(
  Schema.Struct({
    repositoryMetadata: Schema.Struct({
      repositoryName: Text,
      defaultBranch: Schema.optional(GitRefName),
      cloneUrlHttp: Text,
      cloneUrlSsh: Text,
    }),
  }),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Input = { cwd: string; context?: SourceControlProviderContext };
const targetOf = Effect.fn("CodeCommit.target")(function* (input: Input) {
  const remote = input.context && remoteTarget(input.context.remoteUrl);
  if (!remote) return yield* invalid(input.cwd, "A CodeCommit remote is required.");
  return { ...remote, cwd: input.cwd };
});
function change(pull: Pull): ChangeRequest {
  return {
    provider: KIND,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    headRefName: pull.headBranch,
    baseRefName: pull.baseBranch,
    headSha: pull.headSha,
    state: pull.state,
    isDraft: false,
    updatedAt: Option.map(DateTime.make(pull.updatedAt), DateTime.toUtc),
    closedAt: pull.closedAt,
    mergedAt: pull.mergedAt,
    isCrossRepository: false,
  };
}
const handle =
  (operation: string) =>
  <A, E>(effect: Effect.Effect<A, E>, input: Input): Effect.Effect<A, SourceControlProviderError> =>
    Effect.mapError(effect, (cause) => codeCommitError(operation, input.cwd, cause));
export const make = Effect.gen(function* () {
  const cli = yield* CodeCommitCli;
  const pulls = yield* makePulls;
  const fs = yield* FileSystem.FileSystem;
  const host = yield* SourceControlHost;
  const read = Effect.fn("CodeCommit.reference")(function* (input: Input & { reference: string }) {
    const target = yield* targetOf(input);
    const reference = input.reference.trim();
    const url = URL.parse(reference);
    const link = url && definition.parseChangeRequestUrl(url);
    const id =
      link && regionOf(link.host) === target.region && link.repository === target.repository
        ? String(link.number)
        : /^#?([1-9]\d*)$/u.exec(reference)?.[1];
    if (!id)
      return yield* invalid(input.cwd, "Specify a pull request number or URL for this repository.");
    return yield* pulls.read(target, id);
  });
  const metadata = Effect.fn("CodeCommit.metadata")(function* (
    cwd: string,
    repository: string,
    region: string | undefined,
    create = false,
  ) {
    const name = repositoryName(repository);
    if (!name) return yield* invalid(cwd, "Specify a CodeCommit repository name.");
    const command = create ? "create-repository" : "get-repository";
    const raw = yield* cli.run({
      cwd,
      ...(region ? { region } : {}),
      operation: command,
      args: [command, "--repository-name", name],
    });
    const parsed = decodeRepository(raw);
    if (parsed._tag === "None")
      return yield* invalid(cwd, "Invalid CodeCommit repository response.");
    return parsed.value.repositoryMetadata;
  });
  const cloneUrls = (repo: Effect.Success<ReturnType<typeof metadata>>) => ({
    nameWithOwner: repo.repositoryName,
    url: repo.cloneUrlHttp,
    sshUrl: repo.cloneUrlSsh,
  });
  return SourceControlProvider.of({
    kind: KIND,
    repositoryNameFromRemoteUrl: (url) => remoteTarget(url)?.repository ?? null,
    getChangeRequest: Effect.fn("CodeCommit.getChangeRequest")(function* (input) {
      return change(yield* read(input));
    }, handle("getChangeRequest")),
    headBranchProbe: ({ headSelectors, state }) => ({
      headSelectors: [
        ...new Set(headSelectors.map((headSelector) => sourceBranch({ headSelector }))),
      ],
      limit: state === "all" ? 10 : 1,
      scanLimit: 10,
    }),
    listChangeRequests: Effect.fn("CodeCommit.listChangeRequests")(function* (input) {
      const target = yield* targetOf(input);
      const branch = sourceBranch(input);
      // The API returns IDs only. Continue until the requested branch matches or pages end.
      const wanted = input.limit ?? 1;
      const matches: Pull[] = [];
      let token: string | undefined;
      const seen = new Set<string>();
      do {
        // --max-items bounds the IDs before the CLI results trigger individual detail reads.
        const page = yield* pulls.list(target, input.state, input.scanLimit ?? 10, token);
        matches.push(...page.items.filter((p) => p.headBranch === branch));
        token = page.next;
        if (input.scanLimit !== undefined || !token || matches.length >= wanted) break;
        if (seen.has(token))
          return yield* invalid(input.cwd, "Repeated CodeCommit pagination token.");
        seen.add(token);
      } while (true);
      return matches.slice(0, wanted).map(change);
    }, handle("listChangeRequests")),
    createChangeRequest: Effect.fn("CodeCommit.createChangeRequest")(function* (input) {
      const target = yield* targetOf(input);
      const body = yield* fs.readFileString(input.bodyFile);
      const payload = encode({
        title: input.title,
        ...(body ? { description: body } : {}),
        targets: [
          {
            repositoryName: target.repository,
            sourceReference: sourceBranch(input),
            destinationReference: input.target?.refName ?? input.baseRefName,
          },
        ],
      });
      const raw = yield* cli.run({
        ...target,
        operation: "createPullRequest",
        args: ["create-pull-request", "--cli-input-json", payload],
      });
      return change(yield* parsePull(target, raw));
    }, handle("createChangeRequest")),
    getRepositoryCloneUrls: Effect.fn("CodeCommit.getRepositoryCloneUrls")(function* (input) {
      const remote = input.context && remoteTarget(input.context.remoteUrl);
      return cloneUrls(
        yield* metadata(input.cwd, input.repository, remote?.region ?? regionOf(input.host ?? "")),
      );
    }, handle("getRepositoryCloneUrls")),
    createRepository: Effect.fn("CodeCommit.createRepository")(function* (input) {
      if (input.visibility !== "private")
        return yield* invalid(input.cwd, "CodeCommit repositories are private.");
      return cloneUrls(
        yield* metadata(input.cwd, input.repository, regionOf(input.expectedHost ?? ""), true),
      );
    }, handle("createRepository")),
    getDefaultBranch: Effect.fn("CodeCommit.getDefaultBranch")(function* (input) {
      const target = yield* targetOf(input);
      return (yield* metadata(input.cwd, target.repository, target.region)).defaultBranch ?? null;
    }, handle("getDefaultBranch")),
    checkoutChangeRequest: Effect.fn("CodeCommit.checkoutChangeRequest")(function* (input) {
      const pull = yield* read(input);
      const branch = pull.headBranch;
      const remoteBranch = {
        cwd: input.cwd,
        remoteName: input.context!.remoteName,
        remoteBranch: branch,
      };
      const git = host.git;
      // The caller fast-forwards an existing branch without discarding local commits.
      if ((yield* git.listLocalBranchNames(input.cwd)).includes(branch))
        yield* git.fetchRemoteTrackingBranch(remoteBranch);
      else yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch: branch });
      yield* git.switchRef({ cwd: input.cwd, refName: branch });
    }, handle("checkoutChangeRequest")),
  });
});
