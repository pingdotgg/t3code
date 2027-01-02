import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { probeSourceControlProvider } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

const { parseAuth } = AzureDevOpsSourceControlProvider.discovery;

it("reads the signed-in Azure account and says when az is signed out", () => {
  assert.deepStrictEqual(parseAuth(processOutput("azure-user@example.com\n")), {
    status: "authenticated",
    account: Option.some("azure-user@example.com"),
    host: Option.some("dev.azure.com"),
    detail: Option.none(),
  });
  assert.strictEqual(
    parseAuth(
      processOutput("", {
        stderr: "Please run 'az login' to setup account.\n",
        exitCode: ChildProcessSpawner.ExitCode(1),
      }),
    ).status,
    "unauthenticated",
  );
  assert.strictEqual(parseAuth(processOutput("\n")).status, "unknown");
});

// An `az devops login` token, the only sign-in Azure DevOps Server takes, has no `az login` account.
it.effect("asks the azure-devops extension for a sign-in when az has no account", () =>
  Effect.gen(function* () {
    const commands: Array<string> = [];
    const item = yield* probeSourceControlProvider({
      spec: AzureDevOpsSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args, env }) => {
          commands.push(args[0] ?? "");
          if (args[0] === "devops") {
            // Detection would send the token to the host of the server directory's remote.
            assert.strictEqual(args[args.indexOf("--detect") + 1], "false");
            // A background probe must not make az install the extension.
            assert.strictEqual(env?.AZURE_EXTENSION_USE_DYNAMIC_INSTALL, "no");
            return Effect.succeed(processOutput('{ "providerDisplayName": "José Admin" }\n'));
          }
          return Effect.succeed(
            args[0] === "account"
              ? processOutput("", {
                  stderr: "ERROR: Please run 'az login' to setup account.\n",
                  exitCode: ChildProcessSpawner.ExitCode(1),
                })
              : processOutput("azure-cli: 2.92.0\n"),
          );
        },
      },
    });
    assert.include(commands, "devops");
    assert.strictEqual(item.auth.status, "authenticated");
    assert.deepStrictEqual(item.auth.account, Option.some("José Admin"));
    assert.deepStrictEqual(item.auth.host, Option.none());
  }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => `/usr/bin/${command}`)),
);

it.effect("asks the extension only when a self-hosted server is the default organization", () =>
  Effect.gen(function* () {
    for (const [config, expected] of [
      ["[defaults]\norganization = http://tfs.example:8080/tfs/DefaultCollection\n", true],
      ["[defaults]\norganization = https://dev.azure.com/acme/\nproject = web\n", false],
      ["[defaults]\nproject = web\n", false],
    ] as const) {
      const { authRetryWhen } = yield* AzureDevOpsSourceControlProvider.makeDiscovery.pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.succeed(path === "/azure/azuredevops/config" ? config : ""),
          }),
        ),
      );
      assert.strictEqual(yield* authRetryWhen, expected, config);
    }
  }).pipe(Effect.provideService(HostProcess.Environment, { AZURE_CONFIG_DIR: "/azure" })),
);

it.effect("names the remote's repository when reading the default branch", () => {
  const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
    Effect.succeed(
      processOutput(
        JSON.stringify({
          name: "My Repo",
          webUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
          remoteUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
          sshUrl: "git@ssh.dev.azure.com:v3/acme/project/My%20Repo",
          defaultBranch: "refs/heads/master",
        }),
      ),
    ),
  );
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({ process: { run } }),
    NodeServices.layer,
  );
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    for (const [remoteUrl, repository, scoped] of [
      ["https://acme@dev.azure.com/acme/project/_git/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/My%20Repo?view=x#readme", "My Repo", false],
      ["https://acme.visualstudio.com/DefaultCollection/project/_git/My%20Repo/", "My Repo", false],
      ["git@ssh.dev.azure.com:v3/acme/project/My%20Repo", "My Repo", true],
      ["ssh://git@ssh.dev.azure.com/v3/acme/project/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/service.git", "service.git", true],
      ["https://dev.azure.com/acme/project/_git/-repo", "-repo", true],
      ["https://dev.azure.com/acme/project/_git/%40.env", null, false],
    ] as const) {
      run.mockClear();
      const branch = yield* provider.getDefaultBranch({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("azure-devops"),
            name: "Azure DevOps",
            baseUrl: "https://dev.azure.com",
          },
          remoteName: "origin",
          remoteUrl,
        },
      });
      if (repository === null) {
        assert.strictEqual(branch, null, remoteUrl);
        assert.strictEqual(run.mock.calls.length, 0, remoteUrl);
        continue;
      }
      assert.strictEqual(branch, "master", remoteUrl);
      const args = [...(run.mock.calls.find(([input]) => input.command !== "git")?.[0].args ?? [])];
      assert.include(args, `--repository=${repository}`, remoteUrl);
      // The selected remote names the project, not the checkout's primary remote.
      if (scoped) assert.include(args, "--project=project", remoteUrl);
    }
  }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provideMerge(support))));
});

it.effect.each([
  [
    "creates a missing branch from the fetched head",
    [],
    ["fetchRemoteBranch:upstream/feature/x->feature/x"],
  ],
  ["fetches without resetting an existing branch", ["feature/x"], ["fetchRemoteTrackingBranch"]],
] as const)("checks a pull request out with git and %s", ([, localBranches, fetches]) => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    yield* provider.checkoutChangeRequest({
      cwd: "/repo",
      reference: "42",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("azure-devops"),
          name: "Azure DevOps",
          baseUrl: "https://dev.azure.com",
        },
        remoteName: "upstream",
        remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
      },
    });
    assert.deepStrictEqual(calls, [...fetches, "switchRef:feature/x"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
          getPullRequest: () =>
            Effect.succeed({
              number: 42,
              title: "Change",
              url: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
              baseRefName: "main",
              headRefName: "feature/x",
              state: "open",
              isCrossRepository: false,
              closedAt: null,
              mergedAt: null,
              updatedAt: Option.none(),
            }),
        }),
        TestSourceControlHost.layer({
          git: {
            listLocalBranchNames: () => Effect.succeed([...localBranches]),
            fetchRemoteBranch: (input) => {
              calls.push(
                `fetchRemoteBranch:${input.remoteName}/${input.remoteBranch}->${input.localBranch}`,
              );
              return Effect.void;
            },
            fetchRemoteTrackingBranch: () => {
              calls.push("fetchRemoteTrackingBranch");
              return Effect.void;
            },
            switchRef: (input) => {
              calls.push(`switchRef:${input.refName}`);
              return Effect.succeed({ refName: input.refName });
            },
          },
        }),
      ),
    ),
  );
});
