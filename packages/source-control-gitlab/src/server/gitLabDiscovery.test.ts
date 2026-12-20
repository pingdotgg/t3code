import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";
import {
  probeSourceControlProvider,
  refineUnknownRemoteProvider,
} from "@t3tools/source-control-core/server/discovery";
import { VcsProcessTimeoutError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const onPath = (command: string) => `/usr/bin/${command}`;

// Without `--all`, glab 1.79+ checks only the current host unless that is gitlab.com.
it.effect("reports a signed-in host when glab's default host is signed out", () =>
  Effect.gen(function* () {
    const defaultHostOnly = `gitlab.gnome.org
  x gitlab.gnome.org: API call failed: GET https://gitlab.gnome.org/api/v4/user: 401 {message: 401 Unauthorized}
`;
    const allHosts = `gitlab.com
  ✓ Logged in to gitlab.com as gitlab-user (/home/user/.config/glab-cli/config.yml)
${defaultHostOnly}`;
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.124.0\n")
              : processOutput(args.includes("--all") ? allHosts : defaultHostOnly, {
                  exitCode: ChildProcessSpawner.ExitCode(1),
                }),
          ),
      },
    });
    assert.strictEqual(item.auth.status, "authenticated");
    assert.deepStrictEqual(item.auth.account, Option.some("gitlab-user"));
    assert.deepStrictEqual(item.auth.host, Option.some("gitlab.com"));
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("lists every working glab host from a single auth status call on exit code 1", () =>
  Effect.gen(function* () {
    const authCalls: Array<ReadonlyArray<string>> = [];
    const output = `gitlab.com
  ✓ Logged in to gitlab.com as alice (/home/user/.config/glab-cli/config.yml)
  ! Your token expires in 5 days
Git.Corp.Local:8443
  ✓ Logged in to Git.Corp.Local:8443 as bob (/home/user/.config/glab-cli/config.yml)
failed.example.com
  x failed.example.com: API call failed: GET https://failed.example.com/api/v4/user giving up after 1 attempt(s): 401 Unauthorized
`;
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) => {
          if (args[0] !== "--version") authCalls.push(args);
          return Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.53.0\n")
              : processOutput(output, { exitCode: ChildProcessSpawner.ExitCode(1) }),
          );
        },
      },
    });
    assert.deepStrictEqual(authCalls, [
      ["auth", "status"],
      ["auth", "status", "--all"],
    ]);
    assert.strictEqual(item.auth.status, "authenticated");
    assert.deepStrictEqual(item.auth.host, Option.some("gitlab.com"));
    assert.deepStrictEqual(item.auth.account, Option.some("alice"));
    assert.deepStrictEqual(item.auth.accounts, [
      { host: "gitlab.com", account: "alice", active: true, authenticated: true },
      { host: "git.corp.local:8443", account: "bob", active: true, authenticated: true },
    ]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

const workAlice = { host: "work.example.org", account: "alice", active: true, authenticated: true };
const comBob = { host: "gitlab.com", account: "bob", active: true, authenticated: true };
const workOnly = "work.example.org\n  ✓ Logged in to work.example.org as alice (/cfg)\n";
const bothHosts = `gitlab.com\n  ✓ Logged in to gitlab.com as bob (/cfg)\n${workOnly}`;
const allTimesOut = new VcsProcessTimeoutError({
  operation: "source-control.discovery.auth",
  command: "glab",
  cwd: "/repo",
  timeoutMs: 5_000,
});

// The current host decides who is signed in; --all only adds the other logins.
it.effect.each([
  {
    name: "adds a login glab 1.79+ reports only with --all",
    plain: workOnly,
    all: Effect.succeed(processOutput(bothHosts)),
    accounts: [comBob, workAlice],
  },
  {
    name: "keeps every login from glab before 1.79, which rejects --all",
    plain: `${workOnly}gitlab.com\n  ✓ Logged in to gitlab.com as bob (/cfg)\n`,
    all: Effect.succeed(
      processOutput("", {
        stderr: "unknown flag: --all\n",
        exitCode: ChildProcessSpawner.ExitCode(1),
      }),
    ),
    accounts: [workAlice, comBob],
  },
  {
    name: "keeps the current host's login when --all times out",
    plain: workOnly,
    all: Effect.fail(allTimesOut),
    accounts: [workAlice],
  },
])("$name", (scenario) =>
  Effect.gen(function* () {
    const authCalls: Array<string> = [];
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) => {
          if (args[0] === "--version") return Effect.succeed(processOutput("glab 1.128.0\n"));
          authCalls.push(args.join(" "));
          if (!args.includes("--all")) return Effect.succeed(processOutput(scenario.plain));
          return scenario.all;
        },
      },
    });
    assert.deepStrictEqual(authCalls, ["auth status", "auth status --all"]);
    assert.strictEqual(item.auth.status, "authenticated");
    assert.deepStrictEqual(item.auth.account, Option.some("alice"));
    assert.deepStrictEqual(item.auth.host, Option.some("work.example.org"));
    assert.deepStrictEqual(item.auth.accounts, scenario.accounts);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("normalizes ANSI, CRLF, mixed-case ports, and duplicate hosts in order", () =>
  Effect.gen(function* () {
    const output = [
      "\u001b[1mGitLab.Com\u001b[0m",
      "  \u001b[32m✓\u001b[0m Logged in to \u001b[1mGitLab.Com\u001b[0m as first-alice (/cfg)",
      "\u001b[1mGit.Corp.Local:8443\u001b[0m",
      "  \u001b[32m✓\u001b[0m Logged in to Git.Corp.Local:8443 as bob (/cfg)",
      "gitlab.com",
      "  ✓ Logged in to gitlab.com as second-alice (/cfg)",
      "git.corp.local:8443",
      "  ✓ Logged in to git.corp.local:8443 as second-bob (/cfg)",
    ].join("\r\n");
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version" ? processOutput("glab 1.124.0\n") : processOutput(output),
          ),
      },
    });
    assert.deepStrictEqual(item.auth.accounts, [
      { host: "gitlab.com", account: "first-alice", active: true, authenticated: true },
      { host: "git.corp.local:8443", account: "bob", active: true, authenticated: true },
    ]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("drops only the cut-off last line when glab auth status output is truncated", () =>
  Effect.gen(function* () {
    const multiHostTruncated =
      [
        "gitlab.com",
        "  ✓ Logged in to gitlab.com as alice (/cfg)",
        "git.corp.local:8443",
        "  ✓ Logged in to git.corp.local:8443 as bob (/cfg)",
        "git.cut.local",
        "  ✓ Logged in to git.cut.local as charl",
      ].join("\n") + "\n\n[truncated]";
    const singleHostTruncated = "gitlab.com\n  ✓ Logged in to gitlab.com as ali\n\n[truncated]";
    const multiItem = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.124.0\n")
              : processOutput(multiHostTruncated),
          ),
      },
    });
    assert.strictEqual(multiItem.auth.status, "authenticated");
    assert.deepStrictEqual(multiItem.auth.accounts, [
      { host: "gitlab.com", account: "alice", active: true, authenticated: true },
      { host: "git.corp.local:8443", account: "bob", active: true, authenticated: true },
    ]);

    const singleItem = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.124.0\n")
              : processOutput(singleHostTruncated),
          ),
      },
    });
    assert.strictEqual(singleItem.auth.status, "unknown");
    assert.isUndefined(singleItem.auth.accounts);

    const completeLastBlock = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) =>
          Effect.succeed(
            args[0] === "--version"
              ? processOutput("glab 1.124.0\n")
              : processOutput(
                  "old.example.com\n  x old.example.com: 401 Unauthorized\ngitlab.com\n  ✓ Logged in to gitlab.com as alice (/cfg)\n  ✓ REST API End\n\n[truncated]",
                  { exitCode: ChildProcessSpawner.ExitCode(1) },
                ),
          ),
      },
    });
    assert.strictEqual(completeLastBlock.auth.status, "authenticated");
    assert.deepStrictEqual(completeLastBlock.auth.account, Option.some("alice"));
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("sends the environment token only to glab's default host while probing", () =>
  Effect.gen(function* () {
    const withheld = { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" };
    const probes: Array<readonly [string, unknown]> = [];
    const process: Parameters<typeof probeSourceControlProvider>[0]["process"] = {
      run: ({ args, env }) => {
        if (args[0] !== "--version") probes.push([args.join(" "), env]);
        return Effect.succeed(
          processOutput("", {
            stderr: "No GitLab instances have been authenticated with glab.\n",
            exitCode: ChildProcessSpawner.ExitCode(1),
          }),
        );
      },
    };
    const remoteUrl = "https://self-hosted.example.test/group/project.git";
    const remote = parseGitRemoteHost(remoteUrl);
    assert.ok(remote);
    yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process,
    });
    yield* refineUnknownRemoteProvider({
      specs: [GitLabSourceControlProvider.discovery],
      cwd: "/repo",
      context: { provider: unknownRemoteProvider(remote), remoteName: "origin", remoteUrl },
      process,
    });
    assert.deepStrictEqual(probes, [
      ["auth status", withheld],
      ["auth status --all", withheld],
      ["auth status --hostname gitlab.com", {}],
      ["auth status --hostname self-hosted.example.test", withheld],
    ]);
  }).pipe(
    Effect.provideService(HostProcess.Environment, { GITLAB_TOKEN: "default-host-token" }),
    Effect.provideService(SpawnExecutableResolution, onPath),
  ),
);

it.effect.each([
  {
    name: "without relying on host naming",
    remoteUrl: "https://self-hosted.example.test/group/project.git",
    host: "self-hosted.example.test",
    stdout: `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
    exitCode: 1,
  },
] as const)("claims a self-hosted remote glab is signed in to $name", (scenario) =>
  Effect.gen(function* () {
    const remote = parseGitRemoteHost(scenario.remoteUrl);
    assert.ok(remote);
    const asked: Array<ReadonlyArray<string>> = [];
    const verdict = yield* refineUnknownRemoteProvider({
      specs: [GitLabSourceControlProvider.discovery],
      cwd: "/repo",
      context: {
        provider: unknownRemoteProvider(remote),
        remoteName: "origin",
        remoteUrl: scenario.remoteUrl,
      },
      process: {
        run: ({ command, args }) => {
          asked.push([command, ...args]);
          return Effect.succeed(
            processOutput(scenario.stdout, {
              exitCode: ChildProcessSpawner.ExitCode(scenario.exitCode),
            }),
          );
        },
      },
    });
    assert.deepStrictEqual(asked, [["glab", "auth", "status", "--hostname", scenario.host]]);
    assert.strictEqual(verdict.provider?.kind, "gitlab");
    assert.strictEqual(verdict.settled, true);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);
