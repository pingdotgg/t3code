import { SourceControlProviderKind } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { refineUnknownRemoteProvider } from "@t3tools/source-control-core/server/discovery";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";
import { definition } from "../shared/definition.ts";

function makeProvider(
  gitlab: Partial<GitLabCli.GitLabCli["Service"]>,
  host: Parameters<typeof TestSourceControlHost.layer>[0] = {},
) {
  return GitLabSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.mergeAll(Layer.mock(GitLabCli.GitLabCli)(gitlab), TestSourceControlHost.layer(host)),
    ),
  );
}

/** glab with logins for `hosts`, each `[host, ssh_host]`. */
function glabHosts(hosts: ReadonlyArray<readonly [string, string]>) {
  return {
    process: {
      run: ({
        command,
        args,
        env,
      }: {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly env?: NodeJS.ProcessEnv;
      }) => {
        // glab would answer every host's `ssh_host` with an inherited GITLAB_SSH_HOST.
        if (command === "glab") assert.strictEqual(env?.GITLAB_SSH_HOST, "");
        return Effect.succeed(
          command === "glab" && args.join(" ") === "auth status --all"
            ? processOutput(
                hosts
                  .map(([host]) => `${host}\n  ✓ Logged in to ${host} as gitlab-user\n`)
                  .join(""),
              )
            : command === "glab" && args.slice(0, 3).join(" ") === "config get ssh_host"
              ? processOutput(`${hosts.find(([host]) => host === args[4])?.[1] ?? ""}\n`)
              : processOutput("", { exitCode: ChildProcessSpawner.ExitCode(1) }),
        );
      },
    },
  };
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
      const provider = yield* makeProvider({}, glabHosts([]));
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

// regression: #56129 a server whose SSH host is not its web host reads issues on the web host
it.effect("names the web host glab serves an SSH remote from", () =>
  Effect.gen(function* () {
    const remoteUrl = "ssh://git@ssh.git.example.com:2222/group/subgroup/project.git";
    const identity = {
      canonicalKey: normalizeGitRemoteUrl(remoteUrl),
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl },
      rootPath: "/repo",
      provider: SourceControlProviderKind.make("unknown"),
    };
    const refine = (hosts: ReadonlyArray<readonly [string, string]>) =>
      Effect.gen(function* () {
        const provider = yield* makeProvider({}, glabHosts(hosts));
        return yield* provider.refineRepositoryIdentity!({
          identity,
          resolveContext: () => Effect.succeed(null),
        });
      });
    const refined = yield* refine([
      ["gitlab.com", ""],
      ["git.example.com", "ssh.git.example.com"],
    ]);
    assert.deepStrictEqual(refined, {
      ...identity,
      provider: SourceControlProviderKind.make("gitlab"),
      webUrl: "https://git.example.com/group/subgroup/project",
    });
    assert.strictEqual(definition.changeRequestHost?.(refined), "git.example.com");
    // No glab host vouches for the SSH host: nothing is guessed.
    assert.strictEqual(yield* refine([["gitlab.b.example", "ssh.gitlab.b.example"]]), identity);
    // A login for the SSH host itself keeps it, whichever host glab lists first.
    assert.strictEqual(
      yield* refine([
        ["git.example.com", "ssh.git.example.com"],
        ["ssh.git.example.com", ""],
      ]),
      identity,
    );
    // Two hosts naming the same SSH host do not say which one serves it.
    assert.strictEqual(
      yield* refine([
        ["git.example.com", "ssh.git.example.com"],
        ["mirror.example.com", "ssh.git.example.com"],
      ]),
      identity,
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
          return Effect.succeed(processOutput("{}"));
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
    yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: testCase.headSelector,
      ...(testCase.source ? { source: testCase.source } : {}),
      title: "Fix remote flow",
      bodyFile: "/tmp/body.md",
    });
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(requests[0], ["api", "projects/:fullpath"]);
  }),
);
