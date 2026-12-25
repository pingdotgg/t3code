import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS, SourceControlProviderKind } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { refineUnknownRemoteProvider } from "@t3tools/source-control-core/server/discovery";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabHttpApi from "./GitLabHttpApi.ts";
import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";
import { definition } from "../shared/definition.ts";

function makeProvider(gitlab: Partial<GitLabCli.GitLabCli["Service"]>) {
  return GitLabSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.mergeAll(Layer.mock(GitLabCli.GitLabCli)(gitlab), TestSourceControlHost.layer()),
    ),
  );
}

it("accepts authenticated GitLab hosts when another configured host fails", () => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(1),
    stdout: `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
    stderr: "",
  });

  assert.deepStrictEqual(
    {
      status: auth.status,
      account: auth.account,
      host: auth.host,
    },
    {
      status: "authenticated",
      account: Option.some("gitlab-user"),
      host: Option.some("self-hosted.example.test"),
    },
  );
});

it("refines unknown GitLab remotes with mixed-case provider hosts", () => {
  const provider = GitLabSourceControlProvider.discovery.refineUnknownRemote?.({
    cwd: "/repo",
    context: {
      provider: {
        kind: SourceControlProviderKind.make("unknown"),
        name: "Self-Hosted.Example.Test",
        baseUrl: "https://Self-Hosted.Example.Test",
      },
      remoteName: "origin",
      remoteUrl: "https://Self-Hosted.Example.Test/group/project.git",
    },
    auth: {
      exitCode: ChildProcessSpawner.ExitCode(0),
      stdout: `self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
      stderr: "",
    },
  });

  assert.deepStrictEqual(provider, {
    kind: "gitlab",
    name: "GitLab Self-Hosted",
    baseUrl: "https://Self-Hosted.Example.Test",
  });
});

it("tells a host glab has no login for apart from output that cannot say", () => {
  const refine = (stderr: string) =>
    GitLabSourceControlProvider.discovery.refineUnknownRemote?.({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "git.example.test",
          baseUrl: "https://git.example.test",
        },
        remoteName: "origin",
        remoteUrl: "https://git.example.test/group/project.git",
      },
      auth: { exitCode: ChildProcessSpawner.ExitCode(1), stdout: "", stderr },
    });

  assert.strictEqual(
    refine("x git.example.test has not been authenticated with glab. Run `glab auth login`"),
    null,
  );
  assert.strictEqual(
    refine("No GitLab instances have been authenticated with glab. Run `glab auth login`"),
    null,
  );
  assert.strictEqual(refine("git.example.test\n  x API call failed: 503"), undefined);
});

// regression: #15395 self-hosted GitLab remotes resolve bare MR numbers once glab is signed in
it.effect.each([
  [
    "https://code.example.test:8443@Code.Example.Test:8443/Team/Repo.git",
    true,
    "gitlab",
    "Code.Example.Test:8443",
  ],
  ["git@code.example.test:team/repo.git", true, "gitlab"],
  ["https://code.example.test/team/repo.git", false, "unknown"],
  ["https://github.com/team/repo.git", true, "github"],
] as const)(
  "resolves MR numbers for %s with authenticated=%s as %s",
  ([remoteUrl, authenticated, expectedProvider, expectedAuthHost = "code.example.test"]) =>
    Effect.gen(function* () {
      const provider = yield* makeProvider({});
      const identity = {
        canonicalKey: normalizeGitRemoteUrl(remoteUrl),
        locator: { source: "git-remote" as const, remoteName: "upstream", remoteUrl },
        rootPath: "/repo",
        // Only a remote no host recognised is left for glab to refine.
        provider: SourceControlProviderKind.make(
          expectedProvider === "github" ? "github" : "unknown",
        ),
      };
      let authCalls = 0;
      const refined = yield* (
        provider.refineRepositoryIdentity?.({
          identity,
          resolveContext: (input) =>
            refineUnknownRemoteProvider({
              ...input,
              specs: [GitLabSourceControlProvider.discovery],
              process: {
                run: ({ command, args, cwd }) => {
                  authCalls++;
                  assert.deepStrictEqual(
                    { command, args, cwd },
                    {
                      command: "glab",
                      args: ["auth", "status", "--hostname", expectedAuthHost],
                      cwd: "/repo",
                    },
                  );
                  return Effect.succeed(
                    processOutput(
                      authenticated
                        ? `${expectedAuthHost}\n  ✓ Logged in to ${expectedAuthHost} as gitlab-user\n`
                        : "x code.example.test has not been authenticated with glab.",
                      { exitCode: ChildProcessSpawner.ExitCode(authenticated ? 0 : 1) },
                    ),
                  );
                },
              },
            }).pipe(
              Effect.map(({ provider }) =>
                provider ? { ...input.context, provider } : input.context,
              ),
            ),
        }) ?? Effect.succeed(identity)
      );
      if (expectedProvider === "gitlab") {
        const [host, ...repository] = refined.canonicalKey.split("/");
        assert.strictEqual(
          definition.changeRequestUrl({
            host: host!,
            repository: repository.join("/"),
            number: 42,
          }),
          "https://code.example.test/team/repo/-/merge_requests/42",
        );
      }
      assert.deepStrictEqual(refined, {
        ...identity,
        provider: SourceControlProviderKind.make(expectedProvider),
      });
      if (expectedProvider === "github") assert.strictEqual(authCalls, 0);
    }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => `/usr/bin/${command}`)),
);

it("parses authenticated GitLab auth status hosts with ports and single-label names", () => {
  assert.deepStrictEqual(
    parseGitLabAuthStatusHosts(`localhost:8080
  ✓ Logged in to localhost:8080 as local-user
selfhosted
  ✓ Logged in to selfhosted as single-label-user
`),
    [
      { host: "localhost:8080", account: "local-user", apiHost: null },
      { host: "selfhosted", account: "single-label-user", apiHost: null },
    ],
  );
});

it.effect(
  "looks up a branch's merge requests a full page at a time, past forks' same-named branches",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeProvider({});
      assert.deepStrictEqual(
        provider.headBranchProbe?.({
          headSelectors: ["octocat:feature", "feature"],
          state: "open",
        }),
        { headSelectors: ["octocat:feature"], limit: 100 },
      );
      assert.deepStrictEqual(
        provider.headBranchProbe?.({
          headSelectors: ["feature", "octocat:feature"],
          state: "open",
        }),
        { headSelectors: ["feature"], limit: 100 },
      );
    }),
);

it.effect.each(["merge_requests", "issues"])(
  "resolves %s subjects on the linked host without using the checkout",
  (kind) =>
    Effect.gen(function* () {
      const provider = yield* makeProvider({
        execute: (input) => {
          assert.deepStrictEqual(input.args, [
            "api",
            "--hostname",
            "gitlab.com",
            `projects/group%2Fsubgroup%2Fproject/${kind}/42`,
          ]);
          assert.strictEqual(input.maxOutputBytes, 32_000);
          assert.strictEqual(input.timeoutMs, 3_000);
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: JSON.stringify({
              title: "Pairing expiry",
              description: "Preserve remote access",
            }),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const lookup = provider.resolveLink?.({
        cwd: "/unrelated",
        url: new URL(`https://gitlab.com/group/subgroup/project/-/${kind}/42`),
      });
      assert.ok(lookup);
      assert.deepStrictEqual(yield* lookup, {
        title: "Pairing expiry",
        body: "Preserve remote access",
      });
      for (const url of [
        "https://gitlab.com/owner/repo",
        "https://gitlab.attacker.test/team/project/-/issues/1",
      ]) {
        assert.strictEqual(
          provider.resolveLink?.({ cwd: "/unrelated", url: new URL(url) }),
          undefined,
        );
      }
    }),
);

it.effect.each(["read", "decode"] as const)(
  "retains the %s failure without exposing its raw contents",
  (stage) =>
    Effect.gen(function* () {
      const cause = new GitLabCli.GitLabCliCommandError({
        command: "glab",
        cwd: "/repo",
        operation: "execute",
        cause: new Error("private response text"),
      });
      const provider = yield* makeProvider({
        execute: () =>
          stage === "read"
            ? Effect.fail(cause)
            : Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "private response text",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
      });
      const lookup = provider.resolveLink?.({
        cwd: "/repo",
        url: new URL("https://gitlab.com/owner/repo/-/issues/42"),
      });
      assert.ok(lookup);
      const error = yield* Effect.flip(lookup);
      assert.strictEqual(error.operation, stage === "read" ? "resolveLink" : "resolveLink.decode");
      assert.strictEqual(error.detail, "The linked subject could not be read.");
      assert.notInclude(error.message, "private response text");
      if (stage === "read") assert.strictEqual(error.cause, cause);
      else assert.propertyVal(error.cause, "_tag", "SchemaError");
    }),
);

it.effect.each([
  { headSelector: "octocat:feature/fix", source: undefined, sourceProject: "octocat/t3code" },
  {
    headSelector: "feature/fix",
    source: { owner: "team/subgroup", refName: "feature/fix" },
    sourceProject: "team/subgroup/t3code",
  },
  {
    headSelector: "feature/fix",
    source: { repository: "octocat/renamed-fork", refName: "feature/fix" },
    sourceProject: "octocat/renamed-fork",
  },
])("creates a fork MR from $sourceProject into the current project", (testCase) =>
  Effect.gen(function* () {
    const requests: ReadonlyArray<string>[] = [];
    const host = TestSourceControlHost.layer({
      process: {
        run: (input) => {
          requests.push(input.args);
          if (input.args[1] === "projects/:fullpath") {
            return Effect.succeed(processOutput(JSON.stringify({ id: 100, path: "t3code" })));
          }
          assert.deepStrictEqual(input.args, [
            "api",
            "--method",
            "POST",
            `projects/${encodeURIComponent(testCase.sourceProject)}/merge_requests`,
            "--raw-field",
            "source_branch=feature/fix",
            "--raw-field",
            "target_branch=main",
            "--raw-field",
            "target_project_id=100",
            "--raw-field",
            "title=Fix remote flow",
            "--field",
            "description=@-",
          ]);
          assert.strictEqual(input.stdin, "Body");
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                iid: 42,
                web_url: "https://gitlab.com/team/t3code/-/merge_requests/42",
                target_branch: "main",
                source_branch: "feature/fix",
                title: "Fix remote flow",
                state: "opened",
                source_project_id: 50,
                target_project_id: 100,
              }),
            ),
          );
        },
      },
    });
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(
        Layer.merge(
          host,
          GitLabCli.layer.pipe(
            Layer.provide(host),
            Layer.provide(FileSystem.layerNoop({ readFileString: () => Effect.succeed("Body") })),
          ),
        ),
      ),
    );
    const created = yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: testCase.headSelector,
      ...(testCase.source ? { source: testCase.source } : {}),
      title: "Fix remote flow",
      bodyFile: "/tmp/body.md",
    });
    assert.deepInclude(created, {
      number: 42,
      url: "https://gitlab.com/team/t3code/-/merge_requests/42",
      baseRefName: "main",
      headRefName: "feature/fix",
      title: "Fix remote flow",
      state: "open",
      isCrossRepository: true,
    });
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(requests[0], ["api", "projects/:fullpath"]);
  }),
);

it.effect("discovers saved GitLab token over HTTP when glab binary is absent", () =>
  Effect.gen(function* () {
    const requestedUrls: Array<string> = [];
    const hostLayer = TestSourceControlHost.layer({
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        sourceControlHosts: {
          gitlab: {
            tokens: { "http://git.internal:8080": "glpat-selfhosted" },
          },
        },
      }),
    });
    const discoverySpec = yield* GitLabSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          GitLabCredentials.layer,
          GitLabHttpApi.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((req) => {
                  requestedUrls.push(req.url);
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      req,
                      new Response(JSON.stringify({ username: "ada" }), { status: 200 }),
                    ),
                  );
                }),
              ),
            ),
          ),
        ).pipe(Layer.provideMerge(hostLayer)),
      ),
    );

    const probed = yield* discoverySpec.probe("/repo");
    expect(requestedUrls).toEqual(["http://git.internal:8080/api/v4/user"]);
    expect(probed.status).toBe("available");
    expect(probed.auth.status).toBe("authenticated");
    expect(Option.getOrUndefined(probed.auth.account)).toBe("ada");
    expect(Option.getOrUndefined(probed.auth.host)).toBe("git.internal:8080");
  }).pipe(Effect.provideService(SpawnExecutableResolution, () => undefined)),
);

it.effect("refines self-hosted remotes via saved token or disabled host claim without glab", () =>
  Effect.gen(function* () {
    const hostLayer = TestSourceControlHost.layer({
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        sourceControlHosts: {
          gitlab: {
            tokens: {
              "http://git.internal:8080": "glpat-http",
              "disabled.internal": "glpat-disabled",
            },
            hosts: { "disabled.internal": { enabled: false } },
          },
        },
      }),
    });
    const discoverySpec = yield* GitLabSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          GitLabCredentials.layer,
          GitLabHttpApi.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((req) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 })),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(Layer.provideMerge(hostLayer)),
      ),
    );
    const provider = yield* makeProvider({});

    const sshIdentity = {
      canonicalKey: normalizeGitRemoteUrl("git@git.internal:team/app.git"),
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "git@git.internal:team/app.git",
      },
      rootPath: "/repo",
      provider: SourceControlProviderKind.make("unknown"),
    };
    const refinedSsh = yield* provider.refineRepositoryIdentity!({
      identity: sshIdentity,
      resolveContext: ({ cwd, context }) =>
        discoverySpec.refineUnknownRemote({ cwd, context }).pipe(
          Effect.map((p) => (p ? { ...context, provider: p } : context)),
          Effect.orDie,
        ),
    });
    expect(refinedSsh.provider).toBe("gitlab");

    const disabledVerdict = yield* discoverySpec.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "disabled.internal",
          baseUrl: "https://disabled.internal",
        },
        remoteName: "origin",
        remoteUrl: "https://disabled.internal/team/app.git",
      },
    });
    expect(disabledVerdict).toEqual({
      kind: "gitlab",
      name: "GitLab Self-Hosted",
      baseUrl: "https://disabled.internal",
    });
  }),
);

it.effect(
  "keeps both creation calls on the checkout host even when the configured login differs",
  () =>
    Effect.gen(function* () {
      let host = "other.example.test";
      let upstream = "";
      const api: string[][] = [];
      const layer = TestSourceControlHost.layer({
        process: {
          run: ({ command, args }) => {
            if (command === "git")
              return Effect.succeed(
                processOutput(`${upstream}origin\thttps://${host}/team/source.git (fetch)\n`),
              );
            if (args[0] === "config")
              return Effect.succeed(processOutput("default.example.test\n"));
            if (args[0] === "auth")
              return Effect.succeed(processOutput(`${host}\n  ✓ Logged in to ${host} as sample\n`));
            api.push([...args]);
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  id: 1,
                  path_with_namespace: "team/demo",
                  web_url: `https://${host}/team/demo`,
                  http_url_to_repo: `https://${host}/team/demo.git`,
                  ssh_url_to_repo: `git@${host}:team/demo.git`,
                }),
              ),
            );
          },
        },
      });
      const provider = yield* GitLabSourceControlProvider.make.pipe(
        Effect.provide(
          GitLabCli.layer.pipe(Layer.provideMerge(layer), Layer.provide(NodeServices.layer)),
        ),
      );
      const cwd = "/repo";
      const expectedHost = yield* provider.publishHost!({ cwd });
      assert.ok(expectedHost);
      assert.strictEqual(expectedHost, host);
      const input = { cwd, repository: "team/demo", visibility: "private", expectedHost } as const;
      yield* provider.createRepository(input);
      assert.deepStrictEqual(
        api.map((args) => args.slice(0, 4)),
        [
          ["api", "--hostname", host, "namespaces/team"],
          ["api", "--hostname", host, "--method"],
        ],
      );
      host = "changed.example.test";
      yield* Effect.flip(provider.createRepository(input));
      assert.strictEqual(api.length, 2);
      upstream = "upstream\thttps://gitlab.com/team/source.git (fetch)\n";
      assert.isNull(yield* provider.publishHost!({ cwd }));
    }),
);
