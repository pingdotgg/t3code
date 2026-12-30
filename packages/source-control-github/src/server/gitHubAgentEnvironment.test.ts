import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const forCheckout = (input: {
  readonly remote: string;
  readonly hosts: Record<
    string,
    { readonly account?: string; readonly owners?: Record<string, string> }
  >;
  readonly credential: Omit<GitHubCredentials.GitHubCredential, "host" | "fingerprint">;
}) =>
  Effect.gen(function* () {
    const make = yield* GitHubAgentEnvironment.make;
    const environment = yield* make("/repo");
    return Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [
        name,
        { token: Redacted.value(value), account: value.label },
      ]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: Object.fromEntries(
                  Object.entries(input.hosts).map(([host, choice]) => [
                    host,
                    { enabled: true, ...choice },
                  ]),
                ),
              },
            },
          }),
          process: {
            run: (run) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: run.args[0] === "remote" ? `origin\t${input.remote} (fetch)\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            get: (host) => Effect.succeed({ host, fingerprint: "fp", ...input.credential }),
            saved: () => Effect.succeedNone,
            fingerprint: () => Effect.succeed("fp"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );

describe("GitHubAgentEnvironment", () => {
  it.effect("hands an agent the login Settings chose for the checkout's repository", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const owners = { "github.com": { owners: { acme: "work" } } };
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: work,
        }),
      ).toEqual({ GH_TOKEN: { token: "work-token", account: "github.com/work" } });
      // Nothing chosen leaves the agent's own gh login alone.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: {},
          credential: work,
        }),
      ).toEqual({});
      // A chosen login gh no longer holds fell back to the active one, which gh uses anyway.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { ...work, account: "personal" },
        }),
      ).toEqual({});
      // A saved token outranks the choice for T3 Code and is never handed to an agent.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { token: Redacted.make("saved"), source: "settings" },
        }),
      ).toEqual({});
      // gh would send GH_TOKEN to any github.com-like host; an Enterprise Server keeps its own.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: { "ghe.example.test": { owners: { acme: "work" } } },
          credential: work,
        }),
      ).toEqual({});
    }),
  );

  // regression: #69097 a lookup that timed out read as "no login chosen", so Claude refused the turn
  it.effect("keeps the checkout's login when a later lookup times out", () => {
    let timedOut: "none" | "git" | "gh" = "none";
    return Effect.gen(function* () {
      const environmentFor = yield* GitHubAgentEnvironment.make;
      const accounts: Record<string, string | undefined> = {};
      for (const lookup of ["none", "git", "gh"] as const) {
        timedOut = lookup;
        accounts[lookup] = (yield* environmentFor("/repo")).GH_TOKEN?.label;
      }
      expect(accounts).toEqual({
        none: "github.com/work",
        git: "github.com/work",
        gh: "github.com/work",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
              sourceControlHosts: {
                github: { hosts: { "github.com": { enabled: true, account: "work" } } },
              },
            }),
            process: {
              run: (run) =>
                timedOut === "git"
                  ? Effect.fail(
                      new VcsProcessTimeoutError({
                        operation: run.operation,
                        command: run.command,
                        cwd: run.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed({
                      exitCode: ChildProcessSpawner.ExitCode(0),
                      stdout:
                        run.args[0] === "remote"
                          ? "origin\thttps://github.com/acme/web.git (fetch)\n"
                          : "",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    }),
            },
          }),
          Layer.succeed(
            GitHubCredentials.GitHubCredentials,
            GitHubCredentials.GitHubCredentials.of({
              get: (host) =>
                timedOut === "gh"
                  ? Effect.fail(
                      new GitHubCredentials.GitHubCliTimeoutError({
                        host,
                        timeoutMs: 10_000,
                        cause: "timed out",
                      }),
                    )
                  : Effect.succeed({
                      host,
                      fingerprint: "fp",
                      token: Redacted.make("work-token"),
                      source: "gh",
                      account: "work",
                    }),
              saved: () => Effect.succeedNone,
              fingerprint: () => Effect.succeed("fp"),
              invalidate: () => Effect.void,
            }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
  });

  it.effect("hands over no remembered token, and forgets a login that no longer applies", () => {
    let remote = "acme/web";
    let git: "answers" | "times out" | "config times out" = "config times out";
    let gh: "answers" | "times out" | "signed out" = "answers";
    return Effect.gen(function* () {
      const environmentFor = yield* GitHubAgentEnvironment.make;
      const read = Effect.map(environmentFor("/repo"), ({ GH_TOKEN }) =>
        GH_TOKEN === undefined ? null : `${GH_TOKEN.label}=${Redacted.value(GH_TOKEN)}`,
      );
      // The remotes alone name the repository when the gh-resolved probe does not answer.
      expect(yield* read).toBe("github.com/work=work-token");
      git = "answers";
      gh = "times out";
      expect(yield* read).toBe("github.com/work=");
      // Another repository in the same folder is not the one the login was read for.
      remote = "personal/web";
      expect(yield* read).toBeNull();
      remote = "acme/web";
      expect(yield* read).toBeNull();

      gh = "answers";
      expect(yield* read).toBe("github.com/work=work-token");
      gh = "signed out";
      expect(yield* read).toBeNull();
      git = "times out";
      expect(yield* read).toBeNull();

      git = "answers";
      gh = "answers";
      expect(yield* read).toBe("github.com/work=work-token");
      // A host turned off in Settings has no login, whatever account it still names.
      yield* (yield* SourceControlHost.SourceControlHost).settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { enabled: false, account: "work" } } },
        },
      });
      git = "times out";
      expect(yield* read).toBeNull();

      const settings = (yield* SourceControlHost.SourceControlHost).settings;
      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { enabled: true, account: "work" } } },
        },
      });
      git = "answers";
      expect(yield* read).toBe("github.com/work=work-token");
      // A caller that could not read the repository gets the account without a Git read here.
      expect((yield* environmentFor("/repo", { repositoryUnread: true })).GH_TOKEN?.label).toBe(
        "github.com/work",
      );
      // A login now preferred for the repository must not run as the one it falls back to.
      yield* settings.update({
        sourceControlHosts: {
          github: {
            hosts: {
              "github.com": { enabled: true, account: "work", repositories: { "acme/web": "new" } },
            },
          },
        },
      });
      git = "times out";
      expect(yield* read).toBeNull();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
              sourceControlHosts: {
                github: { hosts: { "github.com": { enabled: true, account: "work" } } },
              },
            }),
            process: {
              run: (run) =>
                git === "times out" || (git === "config times out" && run.args[0] === "config")
                  ? Effect.fail(
                      new VcsProcessTimeoutError({
                        operation: run.operation,
                        command: run.command,
                        cwd: run.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed({
                      exitCode: ChildProcessSpawner.ExitCode(0),
                      stdout:
                        run.args[0] === "remote"
                          ? `origin\thttps://github.com/${remote}.git (fetch)\n`
                          : "",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    }),
            },
          }),
          Layer.succeed(
            GitHubCredentials.GitHubCredentials,
            GitHubCredentials.GitHubCredentials.of({
              get: (host) =>
                gh === "answers"
                  ? Effect.succeed({
                      host,
                      fingerprint: "fp",
                      token: Redacted.make("work-token"),
                      source: "gh",
                      account: "work",
                    })
                  : Effect.fail(
                      gh === "times out"
                        ? new GitHubCredentials.GitHubCliTimeoutError({
                            host,
                            timeoutMs: 10_000,
                            cause: "timed out",
                          })
                        : new GitHubCredentials.GitHubNotSignedInError({ host, account: "work" }),
                    ),
              saved: () => Effect.succeedNone,
              fingerprint: () => Effect.succeed("fp"),
              invalidate: () => Effect.void,
            }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
  });
});
