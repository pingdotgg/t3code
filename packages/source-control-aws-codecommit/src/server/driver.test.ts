import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Test from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Child from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import { layer } from "./CodeCommitCli.ts";
import { makeInstance } from "./driver.ts";
import { KIND } from "../shared/definition.ts";

const host = "git-codecommit.eu-west-1.amazonaws.com";
const cwd = "/repo";
const repository = "MyRepo";
const target = { cwd, host, repository, number: 7 };
const context = {
  provider: { kind: KIND, name: "AWS CodeCommit", baseUrl: "https://" + host },
  remoteName: "upstream",
  remoteUrl: "https://" + host + "/v1/repos/" + repository,
};
const token = "Ab+/".repeat(60) + "==";
const sha = "a".repeat(40);
const pullRequest = {
  pullRequestId: "7",
  title: "Example",
  authorArn: "arn:aws:iam::123456789012:user/dev",
  creationDate: 1704067200,
  lastActivityDate: "2024-01-01T06:30:00.000000+05:30",
  pullRequestStatus: "OPEN",
  pullRequestTargets: [
    {
      repositoryName: repository,
      sourceReference: "refs/heads/feature",
      destinationReference: "refs/heads/main",
      sourceCommit: sha,
    },
  ],
};
function fixture(profile = "sandbox", stderr = "") {
  const calls: (readonly string[])[] = [];
  const branches: string[] = [];
  const hostLayer = Test.layer({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlHosts: { [KIND]: { profile, region: "us-west-2" } },
    },
    process: {
      run: ({ args }) => {
        calls.push(args);
        if (stderr)
          return Effect.succeed(Test.processOutput("", { stderr, exitCode: Child.ExitCode(1) }));
        const result = args.includes("--version")
          ? "aws-cli/2.20.0"
          : args.includes("--query")
            ? pullRequest.authorArn
            : JSON.stringify(
                args.includes("list-pull-requests")
                  ? { pullRequestIds: ["7"], NextToken: token }
                  : args.includes("get-caller-identity")
                    ? { Arn: pullRequest.authorArn }
                    : args.includes("get-repository") || args.includes("create-repository")
                      ? {
                          repositoryMetadata: {
                            repositoryName: repository,
                            defaultBranch: "main",
                            cloneUrlHttp: context.remoteUrl,
                            cloneUrlSsh: context.remoteUrl.replace("https:", "ssh:"),
                          },
                        }
                      : { pullRequest },
              );
        return Effect.succeed(Test.processOutput(result));
      },
    },
    git: {
      resolvePrimaryRemoteName: () => Effect.succeed("upstream"),
      readConfigValue: () => Effect.succeed(context.remoteUrl),
      listLocalBranchNames: () => Effect.succeed(["feature"]),
      fetchRemoteTrackingBranch: (input) =>
        Effect.sync(() => {
          branches.push(input.remoteName + "/" + input.remoteBranch);
        }),
      switchRef: (input) =>
        Effect.sync(() => {
          branches.push(input.refName);
          return { refName: input.refName };
        }),
    },
  });
  const instance = makeInstance.pipe(
    Effect.provide(Layer.merge(NodeServices.layer, layer.pipe(Layer.provideMerge(hostLayer)))),
  );
  return { instance, calls, branches };
}
it.effect(
  "uses the remote region for reads and checks out existing branches without resetting them",
  () =>
    Effect.gen(function* () {
      const { instance, calls, branches } = fixture();
      const api = yield* instance;
      expect(yield* api.sourceControl.getDefaultBranch({ cwd, context })).toBe("main");
      expect(yield* api.pullRequests.getViewer({ cwd, host })).toBe("dev");
      const env: Readonly<Record<string, Redacted.Redacted<string>>> =
        yield* api.agentEnvironment(cwd);
      expect(Redacted.value(env.AWS_PROFILE!)).toBe("sandbox");
      expect(Redacted.value(env.AWS_REGION!)).toBe("eu-west-1");
      yield* api.sourceControl.checkoutChangeRequest({ cwd, context, reference: "#7" });
      expect(branches).toEqual(["upstream/feature", "feature"]);
      for (const args of calls)
        expect(args.join(" ")).toContain("--profile sandbox --region eu-west-1");
    }),
);
it.effect(
  "bounds a branch probe and carries a long AWS token through an explicit list continuation",
  () =>
    Effect.gen(function* () {
      const { instance, calls } = fixture();
      const { sourceControl, pullRequests } = yield* instance;
      expect(
        sourceControl.headBranchProbe?.({ headSelectors: ["v1:feature", "feature"], state: "all" })
          ?.headSelectors,
      ).toEqual(["feature"]);
      expect(
        yield* sourceControl.listChangeRequests({
          cwd,
          context,
          headSelector: "other",
          state: "all",
          limit: 20,
        }),
      ).toEqual([]);
      expect(calls).toHaveLength(2);
      const input = {
        ...target,
        repository: "v1/repos/MyRepo",
        state: "open",
        involvement: "all",
        viewer: "dev",
        limit: 1,
      } as const;
      yield* pullRequests.listChangeRequests({ ...input, involvement: "reviewing" });
      expect(calls).toHaveLength(2);
      const page = yield* pullRequests.listChangeRequests(input);
      expect(page.items[0]).toMatchObject({
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "2024-01-01T01:00:00.000Z",
        state: "open",
      });
      expect(page.resumeAfter).toBe("cc:" + token);
      yield* pullRequests.listChangeRequests({
        ...input,
        cursor: {
          updatedBefore: page.items[0]!.updatedAt,
          delivered: 1,
          resumeAfter: page.resumeAfter,
        },
      });
      expect(calls[4]).toContain("--starting-token=" + token);
    }),
);
it.effect(
  "refuses wrong-repository and stale-head writes, and pins an accepted merge to its head",
  () =>
    Effect.gen(function* () {
      const { instance, calls } = fixture();
      const { pullRequests } = yield* instance;
      yield* Effect.flip(
        pullRequests.runAction({ ...target, repository: "another", action: "close" }),
      );
      yield* Effect.flip(
        pullRequests.runAction({ ...target, action: "merge", expectedHeadSha: "b".repeat(40) }),
      );
      expect(calls).toHaveLength(2);
      yield* pullRequests.runAction({
        ...target,
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: sha,
      });
      expect(calls.at(-1)).toContain("merge-pull-request-by-squash");
      expect(calls.at(-1)?.slice(-2)).toEqual(["--source-commit-id", sha]);
      yield* pullRequests.runAction({ ...target, action: "close" });
      expect(calls.at(-1)?.slice(-2)).toEqual(["--pull-request-status", "CLOSED"]);
    }),
);
it.effect("rejects malformed profiles without falling back to another account", () =>
  Effect.gen(function* () {
    const { instance, calls } = fixture("--endpoint-url=bad");
    const api = yield* instance;
    expect((yield* Effect.flip(api.pullRequests.getViewer({ cwd, host }))).reason).toBe(
      "unauthenticated",
    );
    expect(calls).toHaveLength(0);
  }),
);
it.effect("distinguishes missing credentials from throttling and preserves safe errors", () =>
  Effect.gen(function* () {
    for (const [message, reason] of [
      ["The config profile (foo) could not be found", "unauthenticated"],
      ["ThrottlingException: Rate exceeded", "rate-limited"],
      ["AccessDeniedException", "forbidden"],
    ] as const) {
      const { pullRequests } = yield* fixture("sandbox", message).instance;
      expect((yield* Effect.flip(pullRequests.getChangeRequest(target))).reason).toBe(reason);
    }
    const { sourceControl, discovery } = yield* fixture().instance;
    expect((yield* discovery.probe(cwd)).auth.status).toBe("authenticated");
    expect(
      (yield* Effect.flip(
        sourceControl.createRepository({ cwd, repository, visibility: "public" }),
      )).cause,
    ).toMatchObject({ userFacingDetail: "CodeCommit repositories are private." });
  }),
);
