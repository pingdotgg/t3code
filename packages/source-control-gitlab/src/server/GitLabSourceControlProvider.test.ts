import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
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

const splitAlias = { remote: "git@SSH.Example.Test:team/repo.git", cli: "SSH.Example.Test" };
const separateApi = { remote: "git@gitlab.example.test:team/repo.git", cli: "gitlab.example.test" };

it.effect.each([
  { ...splitAlias, web: "gitlab.example.test:8443", requested: undefined, expected: null },
  {
    ...splitAlias,
    web: "gitlab.example.test:8443",
    requested: "gitlab.example.test:8443",
    expected: "gitlab.example.test:8443",
  },
  {
    ...splitAlias,
    web: "gitlab.example.test:8443",
    requested: "SSH.Example.Test",
    expected: "ssh.example.test",
  },
  { ...splitAlias, web: "gitlab.example.test:8443", requested: "other.test", expected: null },
  // api_host may name an API-only server; the remote's own host stays the web host.
  { ...separateApi, web: "api.example.test", requested: undefined, expected: null },
  {
    ...separateApi,
    web: "api.example.test",
    requested: "gitlab.example.test",
    expected: "gitlab.example.test",
  },
  {
    remote: "ssh://git@altssh.gitlab.com:443/team/repo.git",
    cli: "altssh.gitlab.com",
    web: "altssh.gitlab.com",
    requested: "gitlab.com",
    expected: "gitlab.com",
  },
  {
    remote: "https://gitlab.example.test/team/repo.git",
    cli: null,
    web: null,
    requested: "gitlab.example.test",
    expected: null,
  },
] as const)(
  "answers $expected for $remote when asked for $requested",
  ({ remote, cli, web, requested, expected }) =>
    Effect.gen(function* () {
      const provider = yield* makeProvider({
        resolveHost: (input) => {
          if (cli === null || web === null) return Effect.die("Only a requested SSH remote asks");
          assert.strictEqual(input.host, cli);
          return Effect.succeed({ cliHost: cli, webHost: web });
        },
      });
      const host = yield* provider.resolveRemoteWebHost!({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("gitlab"),
            name: "GitLab Self-Hosted",
            baseUrl: "https://gitlab.example.test",
          },
          remoteName: "origin",
          remoteUrl: remote,
          ...(requested === undefined ? {} : { requestedHost: requested }),
        },
        resolveContext: () => Effect.die("Unexpected remote discovery"),
      });
      assert.strictEqual(host, expected);
    }),
);

it.effect("keeps the login host's casing when configuration fails after provider routing", () =>
  Effect.gen(function* () {
    const cliHost = "SSH.Example.Test";
    const remoteUrl = `git@${cliHost}:team/repo.git`;
    const configHosts: string[] = [];
    const requestHosts: Array<string | undefined> = [];
    let configFails = false;
    const services = GitLabCli.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          git: { remotes: TestSourceControlHost.gitRemotes([remoteUrl]) },
          process: {
            run: (input) => {
              if (input.args[0] !== "config") {
                requestHosts.push(input.env?.GITLAB_HOST);
                return Effect.succeed(processOutput('{"username":"reviewer"}'));
              }
              const configHost = input.args[4];
              assert.ok(configHost);
              configHosts.push(configHost);
              return configFails
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "Configuration lookup failed.",
                      failureKind: "command-failed",
                    }),
                  )
                : Effect.succeed(processOutput("gitlab.example.test:8443"));
            },
          },
        }),
      ),
      Layer.provide(FileSystem.layerNoop({})),
    );
    yield* Effect.gen(function* () {
      const cli = yield* GitLabCli.GitLabCli;
      const provider = yield* GitLabSourceControlProvider.make;
      const resolve = provider.resolveRemoteWebHost;
      assert.ok(resolve);
      const host = yield* resolve({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("gitlab"),
            name: "GitLab",
            baseUrl: "https://ssh.example.test",
          },
          remoteName: "origin",
          remoteUrl,
          requestedHost: cliHost,
        },
        resolveContext: () => Effect.die("Unexpected remote discovery"),
      });
      assert.ok(host);
      assert.strictEqual(host, "ssh.example.test");
      configFails = true;
      yield* cli.execute({ cwd: "/repo", host, args: ["api", "user"] });
      yield* cli.execute({ cwd: "/repo", host, args: ["api", "user"] });
    }).pipe(Effect.provide(services));
    assert.deepStrictEqual(requestHosts, [cliHost, cliHost]);
    assert.deepStrictEqual(configHosts, [cliHost, cliHost, cliHost]);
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
