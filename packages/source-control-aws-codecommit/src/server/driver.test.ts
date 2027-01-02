import * as NodeOS from "node:os";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Test from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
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
    { AccessKeyId: "assumed-2", Expiration: "2099-01-02T00:00:00Z" },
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
          return Effect.succeed(Test.processOutput(args.includes("role") ? "Environment\n" : ""));
        if (args.includes("source_profile"))
          return Effect.succeed(Test.processOutput(args.includes("chain") ? "role\n" : ""));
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
      const { instance, calls, branches } = fixture(" sandbox ", "", " us-west-2 ");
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
        if (args.includes("configure")) continue;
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

it.effect("does not fall back to container credentials for an environment-backed role", () =>
  Effect.gen(function* () {
    const api = yield* fixture("role").instance;
    const env: Readonly<Record<string, Redacted.Redacted<string>>> =
      yield* api.agentEnvironment(cwd);
    expect(Redacted.value(env.AWS_PROFILE!)).toContain("conflicting-container-credentials");
    expect(Redacted.value(env.AWS_ACCESS_KEY_ID!)).toBe("");
    expect(env).not.toHaveProperty("AWS_CONTAINER_CREDENTIALS_FULL_URI");
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      AWS_ACCESS_KEY_ID: "parent",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/credentials",
    }),
  ),
);

it.effect("keeps source keys out of agents and renews only the selected role", () =>
  Effect.gen(function* () {
    const { instance, calls } = fixture("chain");
    const api = yield* instance;
    const env: Readonly<Record<string, Redacted.Redacted<string>>> =
      yield* api.agentEnvironment(cwd);
    expect(Redacted.value(env.AWS_ACCESS_KEY_ID!)).toBe("");
    expect(Redacted.value(env.AWS_SECRET_ACCESS_KEY!)).toBe("");
    expect(Redacted.value(env.AWS_WEB_IDENTITY_TOKEN_FILE!)).toBe("");
    expect(Redacted.value(env.AWS_ROLE_ARN!)).toBe("");
    expect(Redacted.value(env.AWS_SESSION_TOKEN!)).toBe("");
    const url = Redacted.value(env.AWS_CONTAINER_CREDENTIALS_FULL_URI!);
    const authorization = Redacted.value(env.AWS_CONTAINER_AUTHORIZATION_TOKEN!);
    expect((yield* HttpClient.get(url)).status).toBe(403);
    expect(calls.some((args) => args.includes("export-credentials"))).toBe(false);
    for (const n of [1, 2]) {
      if (n === 2) yield* TestClock.setTime(Date.parse("2098-12-31T23:56:00Z"));
      const readSession = HttpClient.get(url, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      );
      const [session, parallel] = yield* Effect.all([readSession, readSession], { concurrency: 2 });
      expect(parallel).toEqual(session);
      expect(session).toEqual({
        AccessKeyId: "assumed-" + n,
        SecretAccessKey: "temporary",
        Token: "token",
        Expiration: n === 1 ? "2099-01-01T00:00:00Z" : "2099-01-02T00:00:00Z",
      });
      expect(calls.filter((args) => args.includes("export-credentials"))).toHaveLength(n);
      expect(calls.at(-1)?.join(" ")).toContain("--profile chain");
      expect(calls.at(-1)).toContain("export-credentials");
    }
    yield* TestClock.setTime(Date.parse("2099-01-01T23:56:00Z"));
    // Neither a source key nor an expired session can be served as a role.
    for (const failure of ["source", "expired"]) {
      const response = yield* HttpClient.get(url, { headers: { authorization } });
      expect(response.status, failure).toBe(503);
      expect(yield* response.text).toBe("");
    }
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HostProcess.Environment, {
      AWS_WEB_IDENTITY_TOKEN_FILE: "/host/token",
      AWS_ROLE_ARN: "host-role",
      AWS_ACCESS_KEY_ID: "parent",
      AWS_SECRET_ACCESS_KEY: "parent-secret",
    }),
  ),
);

it.effect(
  "fails closed on invalid or unreadable settings while distinguishing git lookup failures",
  () =>
    Effect.gen(function* () {
      // Invalid profile settings fail closed so ambient/default/container credentials cannot be used.
      const invalidApi = yield* fixture("--endpoint-url=bad").instance;
      const invalidEnv = yield* invalidApi.agentEnvironment(cwd);
      expect(Redacted.value(invalidEnv.AWS_ACCESS_KEY_ID!)).toBe("");
      expect(Redacted.value(invalidEnv.AWS_PROFILE!)).toContain("t3-codecommit-");
      expect(Redacted.value(invalidEnv.AWS_DEFAULT_PROFILE!)).toBe(
        Redacted.value(invalidEnv.AWS_PROFILE!),
      );
      expect(Redacted.value(invalidEnv.AWS_CONFIG_FILE!)).toBe(NodeOS.devNull);
      expect(Redacted.value(invalidEnv.AWS_SHARED_CREDENTIALS_FILE!)).toBe(NodeOS.devNull);

      // Unreadable settings also fail closed.
      const unreadableHostLayer = Layer.effect(
        SourceControlHost.SourceControlHost,
        Effect.gen(function* () {
          const base = yield* SourceControlHost.SourceControlHost;
          return SourceControlHost.SourceControlHost.of({
            ...base,
            settings: {
              ...base.settings,
              get: Effect.fail(new Error("settings unreadable") as never),
            },
          });
        }),
      ).pipe(Layer.provide(Test.layer()));
      const unreadableApi = yield* makeInstance.pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, layer.pipe(Layer.provideMerge(unreadableHostLayer))),
        ),
      );
      const unreadableEnv = yield* unreadableApi.agentEnvironment(cwd);
      expect(Redacted.value(unreadableEnv.AWS_ACCESS_KEY_ID!)).toBe("");
      expect(Redacted.value(unreadableEnv.AWS_PROFILE!)).toContain("t3-codecommit-");
      expect(Redacted.value(unreadableEnv.AWS_CONFIG_FILE!)).toBe(NodeOS.devNull);
      expect(Redacted.value(unreadableEnv.AWS_SHARED_CREDENTIALS_FILE!)).toBe(NodeOS.devNull);

      // Git lookup failures (thrown error or missing/null config value) fail closed for named profiles
      // while preserving blank-profile behavior.
      const gitFail = new GitCommandError({
        operation: "resolvePrimaryRemoteName",
        command: "git",
        cwd,
        argumentCount: 1,
        detail: "git lookup failed",
      });
      for (const [profile, gitOverride, failsClosed] of [
        ["sandbox", { resolvePrimaryRemoteName: () => Effect.fail(gitFail) }, true],
        [
          "sandbox",
          {
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            readConfigValue: () => Effect.succeed(null),
          },
          true,
        ],
        ["", { resolvePrimaryRemoteName: () => Effect.fail(gitFail) }, false],
        [
          "",
          {
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            readConfigValue: () => Effect.succeed(null),
          },
          false,
        ],
      ] as const) {
        const gitFailHost = Test.layer({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlHosts: { [KIND]: { profile, region: "us-west-2" } },
          },
          git: gitOverride,
        });
        const gitFailApi = yield* makeInstance.pipe(
          Effect.provide(
            Layer.merge(NodeServices.layer, layer.pipe(Layer.provideMerge(gitFailHost))),
          ),
        );
        const gitFailEnv = yield* gitFailApi.agentEnvironment(cwd);
        if (failsClosed) {
          expect(Redacted.value(gitFailEnv.AWS_ACCESS_KEY_ID!)).toBe("");
          expect(Redacted.value(gitFailEnv.AWS_PROFILE!)).toContain("t3-codecommit-");
          expect(Redacted.value(gitFailEnv.AWS_DEFAULT_PROFILE!)).toBe(
            Redacted.value(gitFailEnv.AWS_PROFILE!),
          );
          expect(Redacted.value(gitFailEnv.AWS_CONFIG_FILE!)).toBe(NodeOS.devNull);
          expect(Redacted.value(gitFailEnv.AWS_SHARED_CREDENTIALS_FILE!)).toBe(NodeOS.devNull);
        } else {
          expect(gitFailEnv).toEqual({});
        }
      }

      // Successfully reading a non-CodeCommit remote only clears static keys when a profile is set.
      const nonCodeCommitHost = Test.layer({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: { [KIND]: { profile: "sandbox", region: "us-west-2" } },
        },
        git: {
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          readConfigValue: () => Effect.succeed("https://github.com/acme/web.git"),
        },
      });
      const nonCodeCommitApi = yield* makeInstance.pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, layer.pipe(Layer.provideMerge(nonCodeCommitHost))),
        ),
      );
      const nonCodeCommitEnv = yield* nonCodeCommitApi.agentEnvironment(cwd);
      expect(Redacted.value(nonCodeCommitEnv.AWS_ACCESS_KEY_ID!)).toBe("");
      expect(nonCodeCommitEnv).not.toHaveProperty("AWS_PROFILE");
      expect(nonCodeCommitEnv).not.toHaveProperty("AWS_CONFIG_FILE");
    }),
);

it.effect(
  "caches and coalesces role chain detection per profile, skips caching transient errors, recovers after export failure, revokes on profile change, and guards disconnected responses",
  () =>
    Effect.gen(function* () {
      const configureCalls: Array<readonly string[]> = [];
      let failNextConfigure = true;
      let failNextExport = false;
      let exportNumber = 0;
      const exportStarted = yield* Deferred.make<void>();
      const releaseExport = yield* Deferred.make<void>();
      let blockNextExport = false;

      const hostLayer = Test.layer({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: { [KIND]: { profile: "chain", region: "us-west-2" } },
        },
        process: {
          run: ({ args }) =>
            Effect.gen(function* () {
              configureCalls.push(args);
              if (args.includes("credential_source")) {
                if (failNextConfigure) {
                  failNextConfigure = false;
                  return Test.processOutput("", {
                    stderr: "temporary aws error",
                    exitCode: Child.ExitCode(255),
                  });
                }
                return Test.processOutput(args.includes("role") ? "Environment\n" : "", {
                  exitCode: args.includes("role") ? Child.ExitCode(0) : Child.ExitCode(1),
                });
              }
              if (args.includes("source_profile")) {
                return Test.processOutput(args.includes("chain") ? "role\n" : "", {
                  exitCode: args.includes("chain") ? Child.ExitCode(0) : Child.ExitCode(1),
                });
              }
              if (args.includes("export-credentials")) {
                if (blockNextExport) {
                  blockNextExport = false;
                  yield* Deferred.succeed(exportStarted, undefined);
                  yield* Deferred.await(releaseExport);
                }
                if (failNextExport) {
                  failNextExport = false;
                  return Test.processOutput("", {
                    stderr: "transient sts error",
                    exitCode: Child.ExitCode(255),
                  });
                }
                exportNumber += 1;
                return Test.processOutput(
                  JSON.stringify({
                    AccessKeyId: `assumed-${exportNumber}`,
                    SecretAccessKey: "temporary",
                    SessionToken: "token",
                    Expiration:
                      exportNumber === 1 ? "2099-01-01T00:00:00Z" : "2099-01-02T00:00:00Z",
                  }),
                );
              }
              return Test.processOutput("");
            }),
        },
        git: {
          resolvePrimaryRemoteName: () => Effect.succeed("upstream"),
          readConfigValue: () => Effect.succeed(context.remoteUrl),
        },
      });

      const fullLayer = Layer.merge(NodeServices.layer, layer.pipe(Layer.provideMerge(hostLayer)));
      yield* Effect.gen(function* () {
        const api = yield* makeInstance;
        const settings = yield* Test.TestSourceControlHostSettings;

        // 1. Transient aws configure get failure is not cached.
        const firstTry = yield* api.agentEnvironment(cwd);
        expect(firstTry).not.toHaveProperty("AWS_CONTAINER_CREDENTIALS_FULL_URI");
        expect(configureCalls).toHaveLength(1);

        // 2. Concurrent calls coalesce source chain detection, and subsequent call hits cache.
        configureCalls.length = 0;
        const [a, b] = yield* Effect.all([api.agentEnvironment(cwd), api.agentEnvironment(cwd)], {
          concurrency: 2,
        });
        expect(Redacted.value(a.AWS_CONTAINER_CREDENTIALS_FULL_URI!)).toBe(
          Redacted.value(b.AWS_CONTAINER_CREDENTIALS_FULL_URI!),
        );
        const chainLookups = configureCalls.length;
        expect(chainLookups).toBe(3); // chain.credential_source, chain.source_profile, role.credential_source
        yield* api.agentEnvironment(cwd);
        expect(configureCalls).toHaveLength(chainLookups);

        // Source chain detection expires briefly after TTL and refreshes on the next turn.
        yield* TestClock.adjust("31 seconds");
        yield* api.agentEnvironment(cwd);
        expect(configureCalls).toHaveLength(chainLookups * 2);

        // 3. Different profile does not reuse "chain"'s cached positive detection.
        yield* settings.update({
          sourceControlHosts: { [KIND]: { profile: "plain", region: "us-west-2" } },
        });
        const plainEnv = yield* api.agentEnvironment(cwd);
        expect(plainEnv).not.toHaveProperty("AWS_CONTAINER_CREDENTIALS_FULL_URI");
        expect(configureCalls.length).toBeGreaterThan(chainLookups);

        // Switch back to "chain" (still cached) to test export recovery, disconnect, and revocation.
        yield* settings.update({
          sourceControlHosts: { [KIND]: { profile: "chain", region: "us-west-2" } },
        });
        const url = Redacted.value(a.AWS_CONTAINER_CREDENTIALS_FULL_URI!);
        const authorization = Redacted.value(a.AWS_CONTAINER_AUTHORIZATION_TOKEN!);

        // 4. Failed export-credentials returns 503 and recovers immediately on the next request.
        failNextExport = true;
        const failed = yield* HttpClient.get(url, { headers: { authorization } });
        expect(failed.status).toBe(503);
        const recovered = yield* HttpClient.get(url, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        );
        expect(recovered).toMatchObject({ AccessKeyId: "assumed-1" });

        // 5. Disconnected HTTP response during an in-flight refresh does not throw or break subsequent reads.
        yield* TestClock.setTime(Date.parse("2098-12-31T23:56:00Z"));
        blockNextExport = true;
        const disconnected = yield* HttpClient.get(url, { headers: { authorization } }).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(exportStarted);
        yield* Fiber.interrupt(disconnected);
        yield* Deferred.succeed(releaseExport, undefined);
        const afterDisconnect = yield* HttpClient.get(url, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        );
        expect(afterDisconnect).toMatchObject({ AccessKeyId: "assumed-2" });

        // 6. Changing profile immediately revokes the cached session without calling export again.
        const exportsBeforeRevoke = configureCalls.filter((args) =>
          args.includes("export-credentials"),
        ).length;
        yield* settings.update({
          sourceControlHosts: { [KIND]: { profile: "other", region: "us-west-2" } },
        });
        const revoked = yield* HttpClient.get(url, { headers: { authorization } });
        expect(revoked.status).toBe(503);
        expect(configureCalls.filter((args) => args.includes("export-credentials"))).toHaveLength(
          exportsBeforeRevoke,
        );
      }).pipe(Effect.provide(fullLayer));
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(HostProcess.Environment, {
        AWS_ACCESS_KEY_ID: "parent",
        AWS_SECRET_ACCESS_KEY: "parent-secret",
      }),
    ),
);
