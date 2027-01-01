import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
function fixture(profile = "sandbox", stderr = "", region = "us-west-2") {
  const calls: (readonly string[])[] = [];
  const sessions = [
    { AccessKeyId: "assumed-1", Expiration: "2099-01-01T00:00:00Z" },
    { AccessKeyId: "assumed-2", Expiration: "2099-01-01T00:00:00Z" },
    { AccessKeyId: "parent", Expiration: "2099-01-01T00:00:00Z" },
    { AccessKeyId: "expired", Expiration: "1970-01-01T00:00:00Z" },
  ];
  const branches: string[] = [];
  const hostLayer = Test.layer({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlHosts: { [KIND]: { profile, region } },
    },
    process: {
      run: ({ args }) => {
        calls.push(args);
        if (stderr)
          return Effect.succeed(Test.processOutput("", { stderr, exitCode: Child.ExitCode(1) }));
        if (args.includes("credential_source"))
          return Effect.succeed(Test.processOutput(profile === "role" ? "Environment\n" : ""));
        if (args.includes("export-credentials"))
          return Effect.succeed(
            Test.processOutput(
              JSON.stringify({
                ...sessions.shift(),
                SecretAccessKey: "temporary",
                SessionToken: "token",
              }),
            ),
          );
        const result = args.includes("--version")
          ? "aws-cli/2.20.0"
          : args.includes("--query")
            ? pullRequest.authorArn
            : JSON.stringify(
                args.includes("list-pull-requests")
                  ? args.includes("--starting-token=" + token)
                    ? { pullRequestIds: ["8"] }
                    : { pullRequestIds: ["7"], NextToken: token }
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
                      : args.includes("8")
                        ? {
                            pullRequest: {
                              ...pullRequest,
                              pullRequestId: "8",
                              pullRequestStatus: "CLOSED",
                              authorArn: "arn:aws:sts::123456789012:assumed-role/BuildRole/dev",
                              pullRequestTargets: [
                                {
                                  ...pullRequest.pullRequestTargets[0],
                                  sourceReference: "refs/heads/other",
                                  mergeMetadata: { isMerged: true },
                                },
                              ],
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
      expect(yield* api.pullRequests.getViewer({ cwd, host })).toBe(pullRequest.authorArn);
      const env: Readonly<Record<string, Redacted.Redacted<string>>> =
        yield* api.agentEnvironment(cwd);
      expect(Redacted.value(env.AWS_PROFILE!)).toBe("sandbox");
      expect(Redacted.value(env.AWS_DEFAULT_PROFILE!)).toBe("sandbox");
      for (const key of [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_SECURITY_TOKEN",
      ])
        expect(Redacted.value(env[key]!)).toBe("");
      const ambient = yield* (yield* fixture("").instance).agentEnvironment(cwd);
      expect(ambient).not.toHaveProperty("AWS_ACCESS_KEY_ID");
      expect(Redacted.value(env.AWS_REGION!)).toBe("eu-west-1");
      yield* api.sourceControl.checkoutChangeRequest({ cwd, context, reference: "#7" });
      expect(branches).toEqual(["upstream/feature", "feature"]);
      for (const args of calls) {
        if (args.includes("credential_source")) continue;
        expect(args).not.toContain("export-credentials");
        expect(args.join(" ")).toContain("--profile sandbox --region eu-west-1");
        expect(args).toContain("--no-cli-auto-prompt");
      }
    }),
);
it.effect(
  "finds a branch on a later page and carries a long AWS token through an explicit list continuation",
  () =>
    Effect.gen(function* () {
      const { instance, calls } = fixture();
      const { sourceControl, pullRequests } = yield* instance;
      expect(
        sourceControl.headBranchProbe?.({ headSelectors: ["v1:feature", "feature"], state: "all" })
          ?.headSelectors,
      ).toEqual(["feature"]);
      expect(
        sourceControl.headBranchProbe?.({ headSelectors: ["feature"], state: "all" })?.scanLimit,
      ).toBe(10);
      expect(
        yield* sourceControl.listChangeRequests({
          cwd,
          context,
          headSelector: "other",
          state: "all",
          limit: 1,
        }),
      ).toMatchObject([{ number: 8, state: "merged", closedAt: null, mergedAt: null }]);
      expect(calls).toHaveLength(4);
      const input = {
        ...target,
        repository: "v1/repos/MyRepo",
        state: "open",
        involvement: "all",
        viewer: pullRequest.authorArn,
        limit: 1,
      } as const;
      yield* pullRequests.listChangeRequests({ ...input, involvement: "reviewing" });
      expect(calls).toHaveLength(4);
      const page = yield* pullRequests.listChangeRequests(input);
      expect(calls[4]?.slice(-2)).toEqual(["--max-items", "1"]);
      expect(page.items[0]).toMatchObject({
        author: { login: input.viewer, name: "dev" },
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "2024-01-01T01:00:00.000Z",
        state: "open",
      });
      expect(page.resumeAfter).toBe("cc:" + token);
      const next = yield* pullRequests.listChangeRequests({
        ...input,
        state: "all",
        involvement: "authored",
        cursor: {
          updatedBefore: page.items[0]!.updatedAt,
          delivered: 1,
          resumeAfter: page.resumeAfter,
        },
      });
      expect(next.items).toEqual([]);
      expect(calls[6]).toContain("--starting-token=" + token);
      calls.length = 0;
      expect(
        yield* sourceControl.listChangeRequests({
          cwd,
          context,
          headSelector: "other",
          state: "all",
          limit: 1,
          scanLimit: 1,
        }),
      ).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.slice(-2)).toEqual(["--max-items", "1"]);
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
      expect(calls.at(-1)?.slice(-4)).toEqual([
        "--conflict-detail-level",
        "LINE_LEVEL",
        "--source-commit-id",
        sha,
      ]);
      yield* pullRequests.runAction({
        ...target,
        action: "merge",
        mergeMethod: "fast-forward",
        expectedHeadSha: sha,
      });
      expect(calls.at(-1)).not.toContain("--conflict-detail-level");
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
      const error = yield* Effect.flip(pullRequests.getChangeRequest(target));
      expect(error.reason).toBe(reason);
      expect(error.cause).toMatchObject({ _tag: "CodeCommitCliError" });
    }
    const { instance, calls } = fixture("sandbox", "", "");
    const { sourceControl, discovery } = yield* instance;
    expect(
      (yield* discovery
        .probe(cwd)
        .pipe(Effect.provideService(SpawnExecutableResolution, (command) => "/usr/bin/" + command)))
        .auth.status,
    ).toBe("authenticated");
    expect(calls.at(-1)).not.toContain("--region");
    expect(calls.at(-1)).toContain("--no-cli-auto-prompt");
    expect(
      (yield* Effect.flip(
        sourceControl.createRepository({ cwd, repository, visibility: "public" }),
      )).cause,
    ).toMatchObject({ userFacingDetail: "CodeCommit repositories are private." });
  }),
);

it.effect("keeps source keys out of agents and renews only the selected role", () =>
  Effect.gen(function* () {
    const { instance, calls } = fixture("role");
    const api = yield* instance;
    const env: Readonly<Record<string, Redacted.Redacted<string>>> =
      yield* api.agentEnvironment(cwd);
    expect(Redacted.value(env.AWS_ACCESS_KEY_ID!)).toBe("");
    expect(Redacted.value(env.AWS_SECRET_ACCESS_KEY!)).toBe("");
    expect(Redacted.value(env.AWS_SESSION_TOKEN!)).toBe("");
    const url = Redacted.value(env.AWS_CONTAINER_CREDENTIALS_FULL_URI!);
    const authorization = Redacted.value(env.AWS_CONTAINER_AUTHORIZATION_TOKEN!);
    expect((yield* HttpClient.get(url)).status).toBe(403);
    expect(calls.some((args) => args.includes("export-credentials"))).toBe(false);
    for (const n of [1, 2]) {
      const response = yield* HttpClient.get(url, { headers: { authorization } });
      const session = yield* response.json;
      expect(session).toEqual({
        AccessKeyId: "assumed-" + n,
        SecretAccessKey: "temporary",
        Token: "token",
        Expiration: "2099-01-01T00:00:00Z",
      });
      expect(calls.at(-1)?.join(" ")).toContain("--profile role");
      expect(calls.at(-1)).toContain("export-credentials");
    }
    // Neither a source key nor an expired session can be served as a role.
    for (const failure of ["source", "expired"]) {
      const response = yield* HttpClient.get(url, { headers: { authorization } });
      expect(response.status, failure).toBe(503);
      expect(yield* response.text).toBe("");
    }
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HostProcess.Environment, {
      AWS_ACCESS_KEY_ID: "parent",
      AWS_SECRET_ACCESS_KEY: "parent-secret",
    }),
  ),
);
