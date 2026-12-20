import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";
import {
  probeSourceControlProvider,
  refineUnknownRemoteProvider,
} from "@t3tools/source-control-core/server/discovery";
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
    assert.deepStrictEqual(item.auth.accounts, [
      { host: "gitlab.com", account: "gitlab-user", active: true, authenticated: true },
    ]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

// A second login has to change `accounts`, or the registry keeps its cached "unknown" answers.
// With gitlab.com as the current host, glab through 1.128 prints every host without --all, which
// waits on every configured host and so must not be asked once the current host is signed in.
it.effect("lists every login the plain auth status reports without asking for --all", () =>
  Effect.gen(function* () {
    const authCalls: Array<ReadonlyArray<string>> = [];
    const output = `gitlab.com
  ✓ Logged in to gitlab.com as alice (/home/user/.config/glab-cli/config.yml)
Git.Corp.Local:8443
  ✓ Logged in to Git.Corp.Local:8443 as bob (/home/user/.config/glab-cli/config.yml)
failed.example.com
  x failed.example.com: API call failed: GET https://failed.example.com/api/v4/user: 401 {message: 401 Unauthorized}
`;
    const item = yield* probeSourceControlProvider({
      spec: GitLabSourceControlProvider.discovery,
      cwd: "/repo",
      process: {
        run: ({ args }) => {
          if (args[0] === "--version") return Effect.succeed(processOutput("glab 1.124.0\n"));
          authCalls.push(args);
          return Effect.succeed(
            processOutput(output, { exitCode: ChildProcessSpawner.ExitCode(1) }),
          );
        },
      },
    });
    assert.deepStrictEqual(authCalls, [["auth", "status"]]);
    assert.deepStrictEqual(item.auth.account, Option.some("alice"));
    assert.deepStrictEqual(item.auth.accounts, [
      { host: "gitlab.com", account: "alice", active: true, authenticated: true },
      { host: "git.corp.local:8443", account: "bob", active: true, authenticated: true },
    ]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

// glab 1.79+ prints only a signed-in self-hosted current host, so its other logins need --all.
it.effect("asks for every login only after a lone self-hosted answer", () =>
  Effect.gen(function* () {
    const login = (host: string) => `${host}\n  ✓ Logged in to ${host} as alice (/cfg)\n`;
    const listing = (stdout: string) =>
      Effect.map(
        probeSourceControlProvider({
          spec: GitLabSourceControlProvider.discovery,
          cwd: "/repo",
          process: {
            run: ({ args }) =>
              Effect.succeed(processOutput(args[0] === "--version" ? "glab 1.128.0\n" : stdout)),
          },
        }),
        (item) => GitLabSourceControlProvider.discovery.authAccountsArgs(item.auth),
      );
    assert.deepStrictEqual(yield* listing(login("gitlab.example.com")), [
      "auth",
      "status",
      "--all",
    ]);
    assert.isUndefined(yield* listing(login("gitlab.com")));
    assert.isUndefined(yield* listing(login("gitlab.com") + login("gitlab.example.com")));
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
