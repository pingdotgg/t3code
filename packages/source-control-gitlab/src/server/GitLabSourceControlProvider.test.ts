import * as NodeServices from "@effect/platform-node/NodeServices";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { refineUnknownRemoteProvider } from "@t3tools/source-control-core/server/discovery";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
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

// regression: #15395 self-hosted GitLab remotes resolve bare MR numbers once glab is signed in
it.effect.each([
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

// regression: #20226
it.effect.each([
  {
    name: "names an SSH checkout as its project's web address does",
    remote: "git@code.example.test:team/app.git",
    path: "team/app",
    provider: "gitlab",
    serverPath: "gitlab",
    refined: {
      displayName: "gitlab/team/app",
      serverPath: "gitlab",
      webUrl: "https://code.example.test/gitlab/team/app",
    },
  },
  {
    name: "tells a group called like the path from the path",
    remote: "git@code.example.test:gitlab/team/app.git",
    path: "gitlab/team/app",
    serverPath: "gitlab",
    refined: {
      provider: SourceControlProviderKind.make("gitlab"),
      displayName: "gitlab/gitlab/team/app",
      serverPath: "gitlab",
      webUrl: "https://code.example.test/gitlab/gitlab/team/app",
    },
  },
  {
    // The issues of a fork's SSH `origin` get the path from here.
    name: "tells the server's path from an HTTPS checkout's name",
    remote: "https://code.example.test/gitlab/team/app.git",
    path: "gitlab/team/app",
    serverPath: "gitlab",
    refined: { provider: SourceControlProviderKind.make("gitlab"), serverPath: "gitlab" },
  },
  {
    name: "does not take a host for a GitLab by a path glab has for no particular one",
    remote: "git@code.example.test:gitlab/team/app.git",
    path: "gitlab/team/app",
    serverPath: "gitlab",
    isSavedWithoutHost: true,
    refined: {},
  },
  {
    name: "keeps the name of a nested group on a server without a path",
    remote: "git@code.example.test:team/sub/app.git",
    path: "team/sub/app",
    serverPath: "",
    refined: {},
  },
  // Most checkouts on a host that may be no GitLab, which must not wait for glab.
  ...["git@code.example.test:team/app.git", "https://code.example.test/team/app.git"].map(
    (remote) => ({
      name: `does not ask glab about ${remote}`,
      remote,
      path: "team/app",
      provider: "unknown",
      serverPath: null,
      refined: {},
    }),
  ),
])("$name, while its login can't be checked", ({ remote, path, refined, ...row }) =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      serverPath: ({ host }) =>
        row.serverPath === null
          ? Effect.die("glab was asked")
          : Effect.succeed(host === "" && !row.isSavedWithoutHost ? "" : row.serverPath),
    });
    const identity: RepositoryIdentity = {
      canonicalKey: `code.example.test/${path}`,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: remote },
      rootPath: "/repo",
      displayName: path,
      provider: SourceControlProviderKind.make(row.provider ?? "unknown"),
    };
    assert.deepStrictEqual(
      yield* provider.refineRepositoryIdentity!({
        identity,
        resolveContext: () => Effect.succeed(null),
      }),
      { ...identity, ...refined },
    );
  }),
);

it.effect.each(["merge_requests"])(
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
