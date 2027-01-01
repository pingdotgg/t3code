import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation, type AzureCliInstall } from "./azureCliLauncher.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import { primaryRemoteUrl, scopeAzureCliArgs } from "./AzureDevOpsCli.ts";

const processOutput = (stdout: string): SourceControlHost.SourceControlProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();

// The CLI layer is exercised on a host that spawns `az` itself, so the launcher upgrade stays out of these assertions.
const layerSupport = Layer.mergeAll(
  TestSourceControlHost.layer({
    // No remotes: these cases leave `--detect true` to az.
    process: {
      run: (input) =>
        input.command === "git" ? Effect.succeed(processOutput("")) : mockRun(input),
    },
  }),
  NodeServices.layer,
  Layer.succeed(HostProcess.Platform, "linux"),
  Layer.succeed(AzureCliInstallLocation, () => undefined),
);
const layer = Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(layerSupport)), layerSupport);

afterEach(() => {
  mockRun.mockReset();
});

describe("AzureDevOpsCli.layer", () => {
  it.effect("parses pull request view output", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              pullRequestId: 42,
              title: "Add Azure provider",
              sourceRefName: "refs/heads/feature/source-control",
              targetRefName: "refs/heads/main",
              lastMergeSourceCommit: { commitId: "a".repeat(40) },
              status: "active",
              creationDate: "2026-01-02T00:00:00.000Z",
              closedDate: null,
              _links: {
                web: {
                  href: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
                },
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "#42",
        // The selected remote numbers the pull request, whatever the checkout's primary remote.
        remoteUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
      });

      assert.strictEqual(result.number, 42);
      assert.strictEqual(result.title, "Add Azure provider");
      assert.strictEqual(result.url, "https://dev.azure.com/acme/project/_git/repo/pullrequest/42");
      assert.strictEqual(result.baseRefName, "main");
      assert.strictEqual(result.headRefName, "feature/source-control");
      assert.strictEqual(result.headSha, "a".repeat(40));
      assert.strictEqual(result.state, "open");
      assert.deepStrictEqual(result.updatedAt._tag, Option.some(1)._tag);
      const { classifyFailure, ...call } = mockRun.mock.calls.at(-1)?.[0] ?? {};
      assert.strictEqual(
        classifyFailure?.("Please run az login to setup account."),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.("Please run 'az login' to setup account."),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.("TF401180: The requested pull request was not found."),
        "not-found",
      );
      assert.strictEqual(
        classifyFailure?.(
          "ERROR: TF400733: The request has been canceled: Request was blocked due to exceeding usage of resource 'Global' in namespace 'User'.",
        ),
        "rate-limited",
      );
      assert.deepStrictEqual(call, {
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "pr",
          "show",
          "--detect",
          "false",
          "--id",
          "42",
          "--only-show-errors",
          "--output",
          "json",
          "--organization",
          "https://dev.azure.com/acme",
        ],
        cwd: "/repo",
        notFoundDetail: "Pull request not found.",
        timeoutMs: AzureDevOpsCli.AZ_TIMEOUT_MS,
      });
      assert.strictEqual(result.isCrossRepository, false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("builds a web URL when Azure returns only the pull request REST URL", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              pullRequestId: 863,
              title: "Fix Azure link",
              url: "https://dev.azure.com/saplyai/a8fe4088-ad76-4eda-aaaa-e3329713a097/_apis/git/repositories/16108a25-93a3-4eff-b77d-85e894ee0fe4/pullRequests/863",
              repository: {
                name: "CV-engine",
                project: {
                  name: "CV-engine",
                },
              },
              sourceRefName: "refs/heads/feature/azure-pr-link",
              targetRefName: "refs/heads/main",
              status: "active",
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "863",
      });

      assert.strictEqual(
        result.url,
        "https://dev.azure.com/saplyai/CV-engine/_git/CV-engine/pullrequest/863",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("looks up a project/repository path as that project's repository", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
              project: { name: "project" },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.getRepositoryCloneUrls({ cwd: "/somewhere", repository: "project/repo" });

      assert.deepStrictEqual(mockRun.mock.calls.at(-1)?.[0].args, [
        "repos",
        "show",
        "--detect",
        "true",
        "--repository=repo",
        "--project=project",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    "https://dev.azure.com/acme/my%20project/_git/repo",
    "https://acme@dev.azure.com/acme/my%20project/_git/repo",
    "https://acme.visualstudio.com/my%20project/_git/repo",
    "git@ssh.dev.azure.com:v3/acme/my%20project/repo",
  ])("looks up the organization, project and repository a pasted URL names: %s", (repository) =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/my%20project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/my%20project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/my%20project/repo",
              project: { name: "my project" },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.getRepositoryCloneUrls({ cwd: "/somewhere", repository });

      const args = mockRun.mock.calls.at(-1)?.[0].args ?? [];
      const orgFlag = args.findIndex((arg) => /^--org(?:anization)?$/u.test(arg));
      expect({
        organization: orgFlag === -1 ? null : args[orgFlag + 1],
        project: args.find((arg) => arg.startsWith("--project=")),
        repository: args.find((arg) => arg.startsWith("--repository=")),
      }).toEqual({
        organization: expect.stringMatching(
          /^https:\/\/(?:dev\.azure\.com\/acme|acme\.visualstudio\.com)$/u,
        ),
        project: "--project=my project",
        repository: "--repository=repo",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("runs az only for a reference that holds a pull request number", () =>
    Effect.gen(function* () {
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      // az would read `@notes.txt` as a file and `--help` as an option.
      for (const reference of ["@notes.txt", "--help", "feature"]) {
        const error = yield* az.getPullRequest({ cwd: "/repo", reference }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "AzureDevOpsPullRequestNotFoundError");
      }
      expect(mockRun).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer)),
  );

  it.effect("percent-encodes the source branch while preserving recognized ref prefixes", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.listPullRequests({
        cwd: "/somewhere",
        headSelector: "user/feat/1-(#2)-slug",
        state: "open",
      });

      // Joined so a branch starting with `-` stays the option's value.
      expect(mockRun.mock.calls.at(-1)?.[0].args).toContain(
        "--source-branch=user%2Ffeat%2F1-(%232)-slug",
      );

      for (const prefix of ["refs/heads/", "refs/pull/", "refs/tags/"]) {
        mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));
        yield* az.listPullRequests({
          cwd: "/somewhere",
          headSelector: "fallback",
          source: { refName: `${prefix}user/feat/1-(#2)-slug` },
          state: "open",
        });

        expect(mockRun.mock.calls.at(-1)?.[0].args).toContain(
          `--source-branch=${prefix}user%2Ffeat%2F1-(%232)-slug`,
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sends a title that looks like `@path` as text, not as a file for az to read", () =>
    Effect.gen(function* () {
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      for (const title of ["@notes.txt", "a=@notes.txt"]) {
        mockRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
        yield* az.createPullRequest({
          cwd: "/somewhere",
          baseBranch: "main",
          headSelector: "feature",
          title,
          bodyFile: "/tmp/body.md",
        });

        // az replaces an argument that starts with `@`, or whose text after the first `=` does, with that file's contents.
        const fileReads = (mockRun.mock.calls.at(-1)?.[0].args ?? []).flatMap((arg) => {
          const value = arg.startsWith("@") ? arg : arg.slice(arg.indexOf("=") + 1);
          return (arg.startsWith("@") || arg.includes("=")) && value.startsWith("@")
            ? [value.slice(1)]
            : [];
        });
        expect(fileReads).not.toContain("notes.txt");
        expect(mockRun.mock.calls.at(-1)?.[0].stdin).toBe(
          title.startsWith("@") ? title : undefined,
        );
        // az expands a separate `@file` value a second time, so a body of `@notes.txt` read notes.txt.
        expect(mockRun.mock.calls.at(-1)?.[0].args).toContain("--description=@/tmp/body.md");
      }

      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* az.createPullRequest({
        cwd: "/somewhere",
        baseBranch: "main",
        headSelector: "feature",
        title: "Draft",
        bodyFile: "/tmp/body.md",
        draft: true,
      });
      expect(mockRun.mock.calls.at(-1)?.[0].args.join(" ")).toContain("--draft true");
    }).pipe(Effect.provide(layer)),
  );
});

describe("azureCliInvocation", () => {
  const launcher = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd";
  const msi: AzureCliInstall = {
    interpreter: "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\python.exe",
    installer: "MSI",
  };

  const invocationFor = (install: AzureCliInstall | undefined) =>
    AzureDevOpsCli.azureCliInvocation().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\tools" }),
      Effect.provideService(SpawnExecutableResolution, async () => launcher),
      Effect.provideService(AzureCliInstallLocation, () => install),
    );

  it.effect("runs the install's interpreter in UTF-8 mode", () =>
    Effect.gen(function* () {
      const { batchArgs, ...invocation } = yield* invocationFor(msi);
      assert.deepStrictEqual(invocation, {
        command: msi.interpreter,
        args: ["-X", "utf8", "-IBm", "azure.cli"],
        env: { AZ_INSTALLER: "MSI" },
      });
      // The batch runs in the same isolated UTF-8 interpreter, so the checkout is never on its path.
      assert.deepStrictEqual(batchArgs?.slice(0, 4), ["-X", "utf8", "-IB", "-c"]);
    }),
  );
});

describe("AzureDevOpsCli.executeAll", () => {
  const interpreter = "C:\\CLI2\\python.exe";
  const windows = Layer.mergeAll(
    layerSupport,
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(HostProcess.Environment, { PATH: "C:\\tools" }),
    Layer.succeed(SpawnExecutableResolution, async () => "C:\\CLI2\\wbin\\az.cmd"),
    Layer.succeed(AzureCliInstallLocation, () => ({ interpreter, installer: "MSI" as const })),
  );
  const show = (id: string) => ["repos", "pr", "show", "--detect", "false", "--id", id];

  it.effect("answers reads from one interpreter and asks again for the one that failed", () =>
    Effect.gen(function* () {
      mockRun.mockImplementation((input) => {
        const boundary = input.args.at(-1) ?? "";
        return Effect.succeed(
          input.stdin === undefined
            ? processOutput(`{"again":${input.args.at(-1)}}`)
            : {
                // Python writes `\r\n` on Windows; the second command failed and the third ended without a newline.
                ...processOutput(
                  `{"id":1}\r\n${boundary} 0\r\n${boundary} 1\r\n{"id":3}${boundary} 0\r\n`,
                ),
                stderr: `${boundary} 0\r\nERROR: TF401180\r\n${boundary} 1\r\n${boundary} 0\r\n`,
              },
        );
      });
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const results = yield* az.executeAll({
        cwd: "/repo",
        concurrency: 2,
        commands: [show("1"), show("2"), show("3")],
      });

      const [batch, ...reruns] = mockRun.mock.calls.map(([input]) => input);
      expect(batch?.command).toBe(interpreter);
      expect(batch?.args.slice(0, 4)).toEqual(["-X", "utf8", "-IB", "-c"]);
      expect(JSON.parse(batch?.stdin ?? "")).toEqual([show("1"), show("2"), show("3")]);
      // The failed read goes through `execute`, which is what classifies its error.
      expect(reruns.map((input) => input.args.slice(-7))).toEqual([show("2")]);
      expect(
        results.map((result) => (result._tag === "Success" ? result.success.stdout.trim() : null)),
      ).toEqual(['{"id":1}', '{"again":2}', '{"id":3}']);
    }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(windows)))),
  );

  it.effect("runs one process per read where only the launcher is known", () =>
    Effect.gen(function* () {
      mockRun.mockImplementation((input) =>
        Effect.succeed(processOutput(`{"id":${input.args.at(-1)}}`)),
      );
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const results = yield* az.executeAll({
        cwd: "/repo",
        concurrency: 2,
        commands: [show("1"), show("2")],
      });

      expect(mockRun.mock.calls.map(([input]) => [input.command, input.stdin])).toEqual([
        ["az", undefined],
        ["az", undefined],
      ]);
      expect(
        results.map((result) => (result._tag === "Success" ? result.success.stdout : null)),
      ).toEqual(['{"id":1}', '{"id":2}']);
    }).pipe(Effect.provide(layer)),
  );
});

describe("scopeAzureCliArgs", () => {
  const origin = "https://dev.azure.com/acme/Project/_git/Repo";
  const show = ["repos", "show", "--detect", "true"];

  it.each([
    [
      ["repos", "show"],
      ["--project=Project", "--repository=Repo"],
    ],
    [["repos", "create", "--name", "New"], ["--project=Project"]],
    [
      ["repos", "pr", "list"],
      ["--project=Project", "--repository=Repo"],
    ],
    [
      ["repos", "pr", "create"],
      ["--project=Project", "--repository=Repo"],
    ],
    [["repos", "pr", "show", "--id", "42"], []],
  ])("scopes %j to the commands' supported arguments", (command, scope) => {
    expect(scopeAzureCliArgs([...command, "--detect", "true"], origin)).toEqual([
      ...command,
      "--detect",
      "false",
      "--organization",
      "https://dev.azure.com/acme",
      ...scope,
    ]);
  });

  it.each([
    ["https://user@dev.azure.com/acme/My%20Project/_git/My%20Repo", "https://dev.azure.com/acme"],
    ["https://acme.visualstudio.com/My%20Project/_git/My%20Repo", "https://acme.visualstudio.com"],
    ["git@ssh.dev.azure.com:v3/acme/My%20Project/My%20Repo", "https://dev.azure.com/acme"],
  ])("reads the organization of %s", (url, organization) => {
    expect(scopeAzureCliArgs(show, url)).toEqual([
      "repos",
      "show",
      "--detect",
      "false",
      "--organization",
      organization,
      "--project=My Project",
      "--repository=My Repo",
    ]);
  });

  it.each([["https://dev.azure.com/acme/_git/My%20Repo", "https://dev.azure.com/acme", "My Repo"]])(
    "reads shorthand %s as a project named after its repository",
    (url, organization, name) => {
      expect(scopeAzureCliArgs(show, url)).toEqual([
        "repos",
        "show",
        "--detect",
        "false",
        "--organization",
        organization,
        `--project=${name}`,
        `--repository=${name}`,
      ]);
    },
  );

  it("keeps the caller's project and repository", () => {
    for (const selection of [
      ["--project", "Chosen", "--repository", "Chosen"],
      ["-p", "Chosen", "-r", "Chosen"],
      ["--repository=Chosen", "--project", "Chosen"],
    ]) {
      expect(
        scopeAzureCliArgs(["repos", "show", ...selection, "--detect", "true"], origin),
      ).toEqual([
        "repos",
        "show",
        ...selection,
        "--detect",
        "false",
        "--organization",
        "https://dev.azure.com/acme",
      ]);
    }
  });

  it.each([
    [["repos", "show", "--detect", "false"], origin],
    [["repos", "show", "--detect", "true", "--org", "https://dev.azure.com/explicit"], origin],
    [show, "https://github.com/acme/repo"],
    // az would replace the value with the contents of a local file.
    [show, "https://dev.azure.com/acme/Project/_git/%40.env"],
  ])("leaves %j to az when %s gives no scope", (args, url) => {
    expect(scopeAzureCliArgs(args, url)).toEqual(args);
  });
});

describe("primaryRemoteUrl", () => {
  const remotes = (...entries: ReadonlyArray<readonly [string, string]>) =>
    entries.map(([name, url]) => `${name}\t${url} (fetch)\n${name}\tpush-url (push)\n`).join("");
  const azure = (name: string) => [name, `https://dev.azure.com/${name}/P/_git/R`] as const;

  it.each([
    // Where T3 publishes the branch and creates its pull requests.
    [remotes(azure("upstream"), azure("origin")), azure("origin")[1]],
    [
      remotes(["github", "https://github.com/acme/repo"], azure("zebra"), azure("alpha")),
      azure("zebra")[1],
    ],
    // A non-Azure origin leaves detection to az rather than scoping another repository.
    [
      remotes(azure("upstream"), ["origin", "https://github.com/acme/repo"]),
      "https://github.com/acme/repo",
    ],
  ])("picks the scoping remote from %j", (output, url) => {
    expect(primaryRemoteUrl(output)).toBe(url);
  });
});

describe("AzureDevOpsCli batching, scope caching, and REST fast path", () => {
  const origin = "origin\thttps://dev.azure.com/acme/platform/_git/web (fetch)\n";
  const posixInterpreter = "/opt/az/bin/python3";

  it.effect(
    "coalesces concurrent batchable reads into one POSIX batch process and caches git remote -v",
    () =>
      Effect.gen(function* () {
        let gitRemoteCalls = 0;
        const azCalls: Array<SourceControlHost.SourceControlProcessInput> = [];
        const support = Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.command === "git") {
                  gitRemoteCalls += 1;
                  return Effect.succeed(processOutput(origin));
                }
                azCalls.push(input);
                const boundary = input.args.at(-1) ?? "";
                const commands = JSON.parse(input.stdin ?? "[]") as ReadonlyArray<
                  ReadonlyArray<string>
                >;
                const stdout = commands
                  .map((_, idx) => `{"id":${idx + 1}}\n${boundary} 0\n`)
                  .join("");
                const stderr = commands.map(() => `${boundary} 0\n`).join("");
                return Effect.succeed({ ...processOutput(stdout), stderr });
              },
            },
          }),
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" }),
          Layer.succeed(SpawnExecutableResolution, async () => "/usr/bin/az"),
          Layer.succeed(AzureCliInstallLocation, () => ({
            interpreter: posixInterpreter,
            installer: "DEB" as const,
          })),
        );

        yield* Effect.gen(function* () {
          const az = yield* AzureDevOpsCli.AzureDevOpsCli;
          const fiber = yield* Effect.forEach(
            [1, 2, 3, 4],
            (id) =>
              az.execute({
                cwd: "/repo",
                batchable: true,
                args: [
                  "repos",
                  "pr",
                  "show",
                  "--detect",
                  "true",
                  "--id",
                  String(id),
                  "--only-show-errors",
                  "--output",
                  "json",
                ],
              }),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* TestClock.adjust("10 millis");
          const results = yield* Fiber.join(fiber);
          expect(results.map((r) => JSON.parse(r.stdout))).toEqual([
            { id: 1 },
            { id: 2 },
            { id: 3 },
            { id: 4 },
          ]);
        }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

        expect(gitRemoteCalls).toBe(1);
        expect(azCalls).toHaveLength(1);
        expect(azCalls[0]?.command).toBe(posixInterpreter);
        expect(azCalls[0]?.args.slice(0, 2)).toEqual(["-IB", "-c"]);
        expect(JSON.parse(azCalls[0]?.stdin ?? "[]")).toHaveLength(4);
      }),
  );

  it.effect("pre-scopes --detect true commands in executeAll so they share one batch process", () =>
    Effect.gen(function* () {
      let gitRemoteCalls = 0;
      const azCalls: Array<SourceControlHost.SourceControlProcessInput> = [];
      const support = Layer.mergeAll(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.command === "git") {
                gitRemoteCalls += 1;
                return Effect.succeed(processOutput(origin));
              }
              azCalls.push(input);
              const boundary = input.args.at(-1) ?? "";
              return Effect.succeed({
                ...processOutput(`{"id":10}\n${boundary} 0\n{"id":11}\n${boundary} 0\n`),
                stderr: `${boundary} 0\n${boundary} 0\n`,
              });
            },
          },
        }),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" }),
        Layer.succeed(SpawnExecutableResolution, async () => "/usr/bin/az"),
        Layer.succeed(AzureCliInstallLocation, () => ({
          interpreter: posixInterpreter,
          installer: "DEB" as const,
        })),
      );

      yield* Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const results = yield* az.executeAll({
          cwd: "/repo",
          concurrency: 2,
          commands: [
            ["repos", "pr", "show", "--detect", "true", "--id", "10", "--output", "json"],
            ["repos", "pr", "show", "--detect", "true", "--id", "11", "--output", "json"],
          ],
        });
        expect(
          results.map((r) => (r._tag === "Success" ? JSON.parse(r.success.stdout) : null)),
        ).toEqual([{ id: 10 }, { id: 11 }]);
      }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

      expect(gitRemoteCalls).toBe(1);
      expect(azCalls).toHaveLength(1);
    }),
  );

  it.effect(
    "serves PR reads over REST with zero az PR spawns when HttpClient and PAT are available",
    () =>
      Effect.gen(function* () {
        const azSpawnedCommands: Array<string> = [];
        const httpUrls: Array<string> = [];
        const http = HttpClient.make((request) => {
          httpUrls.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  pullRequestId: 77,
                  title: "Fast REST PR",
                  sourceRefName: "refs/heads/feat/rest",
                  targetRefName: "refs/heads/main",
                  status: "active",
                  creationDate: "2026-07-01T00:00:00Z",
                  repository: {
                    name: "web",
                    project: { id: "a8fe4088-ad76-4eda-aaaa-e3329713a097", name: "platform" },
                  },
                  _links: {
                    web: { href: "https://dev.azure.com/acme/platform/_git/web/pullrequest/77" },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        });

        const support = Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.command === "git") return Effect.succeed(processOutput(origin));
                azSpawnedCommands.push(
                  `${input.operation}:${input.command} ${input.args.join(" ")}`,
                );
                return Effect.succeed(processOutput("{}"));
              },
            },
          }),
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { AZURE_DEVOPS_EXT_PAT: "secret-pat" }),
          Layer.succeed(AzureCliInstallLocation, () => undefined),
          Layer.succeed(HttpClient.HttpClient, http),
        );

        yield* Effect.gen(function* () {
          const az = yield* AzureDevOpsCli.AzureDevOpsCli;
          const pr = yield* az.getPullRequest({ cwd: "/repo", reference: "77" });
          expect(pr.number).toBe(77);
          expect(pr.title).toBe("Fast REST PR");
          expect(yield* az.canParallelizePolicyRead!({ cwd: "/repo", number: 77 })).toBe(true);
        }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

        expect(azSpawnedCommands).toEqual([]);
        expect(httpUrls).toEqual([
          "https://dev.azure.com/acme/_apis/git/pullrequests/77?api-version=7.1",
        ]);
      }),
  );

  it.effect("never reuses cached git remote scope for mutations after origin changes", () =>
    Effect.gen(function* () {
      let currentRemote = "origin\thttps://dev.azure.com/org-a/platform/_git/web (fetch)\n";
      const capturedArgs: Array<ReadonlyArray<string>> = [];
      const support = Layer.mergeAll(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.command === "git") return Effect.succeed(processOutput(currentRemote));
              capturedArgs.push(input.args);
              return Effect.succeed(processOutput("{}"));
            },
          },
        }),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(AzureCliInstallLocation, () => undefined),
      );

      yield* Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        // Read populates remoteUrlCache with org-a.
        yield* az.execute({
          cwd: "/repo",
          batchable: true,
          args: ["repos", "pr", "show", "--detect", "true", "--id", "7", "--output", "json"],
        });
        // Origin switches to org-b within TTL.
        currentRemote = "origin\thttps://dev.azure.com/org-b/platform/_git/web (fetch)\n";
        // Mutation (non-batchable) with explicit remoteUrl must also invalidate the cached scope.
        yield* az.execute({
          cwd: "/repo",
          remoteUrl: "https://dev.azure.com/org-b/platform/_git/web",
          args: ["repos", "pr", "update", "--detect", "true", "--id", "7", "--status", "abandoned"],
        });
        // Subsequent read without explicit scope must see org-b, not stale org-a.
        yield* az.execute({
          cwd: "/repo",
          batchable: true,
          args: ["repos", "pr", "show", "--detect", "true", "--id", "7", "--output", "json"],
        });
      }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

      expect(capturedArgs).toHaveLength(3);
      expect(capturedArgs[0]).toContain("https://dev.azure.com/org-a");
      expect(capturedArgs[1]).toContain("https://dev.azure.com/org-b");
      expect(capturedArgs[2]).toContain("https://dev.azure.com/org-b");
    }),
  );

  it.effect("honors per-entry maxOutputBytes in batches and excludes custom short timeouts", () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly operation: string;
        readonly timeoutMs?: number;
      }> = [];
      const support = Layer.mergeAll(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.command === "git") return Effect.succeed(processOutput(origin));
              calls.push({
                operation: input.operation,
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
              });
              if (input.operation === "AzureDevOpsCli.executeBatch") {
                const boundary = input.args.at(-1) ?? "";
                const commands = JSON.parse(input.stdin ?? "[]") as ReadonlyArray<
                  ReadonlyArray<string>
                >;
                const stdout = commands
                  .map((_, index) =>
                    index === 2
                      ? `${"x".repeat(1_000_001)}${boundary} 0\n`
                      : `abcd\n${boundary} 0\n`,
                  )
                  .join("");
                const stderr = commands.map(() => `stderr\n${boundary} 0\n`).join("");
                return Effect.succeed({ ...processOutput(stdout), stderr });
              }
              return Effect.succeed(processOutput("direct"));
            },
          },
        }),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" }),
        Layer.succeed(SpawnExecutableResolution, async () => "/usr/bin/az"),
        Layer.succeed(AzureCliInstallLocation, () => ({
          interpreter: posixInterpreter,
          installer: "DEB" as const,
        })),
      );

      yield* Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const fiber = yield* Effect.all(
          [
            az.execute({
              cwd: "/repo",
              batchable: true,
              maxOutputBytes: 2,
              args: ["repos", "pr", "show", "--detect", "true", "--id", "1", "--output", "json"],
            }),
            az.execute({
              cwd: "/repo",
              batchable: true,
              maxOutputBytes: 8,
              args: ["repos", "pr", "show", "--detect", "true", "--id", "2", "--output", "json"],
            }),
            az.execute({
              cwd: "/repo",
              batchable: true,
              args: ["repos", "pr", "show", "--detect", "true", "--id", "4", "--output", "json"],
            }),
            az.execute({
              cwd: "/repo",
              batchable: true,
              timeoutMs: 50,
              args: ["repos", "pr", "show", "--detect", "true", "--id", "3", "--output", "json"],
            }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 millis");
        const [small, large, defaultCap, timed] = yield* Fiber.join(fiber);
        expect(small.stdout).toBe("ab");
        expect(small.stdoutTruncated).toBe(true);
        expect(small.stderr).toBe("st");
        expect(small.stderrTruncated).toBe(true);
        expect(large.stdout).toBe("abcd\n");
        expect(large.stdoutTruncated).toBe(false);
        expect(large.stderr).toBe("stderr\n");
        expect(large.stderrTruncated).toBe(false);
        expect(defaultCap.stdout.length).toBe(1_000_000);
        expect(defaultCap.stdoutTruncated).toBe(true);
        expect(timed.stdout).toBe("direct");
      }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

      expect(calls).toContainEqual({ operation: "AzureDevOpsCli.execute", timeoutMs: 50 });
      expect(calls.filter((c) => c.operation === "AzureDevOpsCli.executeBatch")).toHaveLength(1);
    }),
  );

  it.effect(
    "reports batchesReads false when no batch interpreter and no active REST credentials exist",
    () =>
      Effect.gen(function* () {
        const http = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 401 }))),
        );
        const support = Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: () => Effect.succeed(processOutput("")),
            },
          }),
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(AzureCliInstallLocation, () => undefined),
          Layer.succeed(HttpClient.HttpClient, http),
        );

        yield* Effect.gen(function* () {
          const az = yield* AzureDevOpsCli.AzureDevOpsCli;
          expect(az.batchesReads).toBe(false);
        }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));
      }),
  );

  it.effect(
    "applies caller timeoutMs to git remote scope resolution on both cached and fresh paths",
    () =>
      Effect.gen(function* () {
        const gitTimeouts: Array<number | undefined> = [];
        const support = Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.command === "git") {
                  gitTimeouts.push(input.timeoutMs);
                  return Effect.never;
                }
                return Effect.succeed(processOutput("{}"));
              },
            },
          }),
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(AzureCliInstallLocation, () => undefined),
        );

        yield* Effect.gen(function* () {
          const az = yield* AzureDevOpsCli.AzureDevOpsCli;
          // Cached batchable read with short timeout must not wait 120s for a stalled git remote lookup.
          const fiber = yield* az
            .execute({
              cwd: "/repo",
              batchable: true,
              timeoutMs: 50,
              args: ["repos", "pr", "show", "--detect", "true", "--id", "1", "--output", "json"],
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("55 millis");
          const out = yield* Fiber.join(fiber);
          expect(out.stdout).toBe("{}");
        }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provide(support))));

        expect(gitTimeouts).toHaveLength(1);
      }),
  );
});
