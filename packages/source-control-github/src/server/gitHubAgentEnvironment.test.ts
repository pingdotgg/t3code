import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

  // regression: #69097 a lookup that did not finish must not read as "no login chosen"
  it.effect("keeps the chosen login while git or gh does not answer", () => {
    type Get = ReturnType<GitHubCredentials.GitHubCredentials["Service"]["get"]>;
    const host = "github.com";
    const remote = (path: string) => `origin\thttps://github.com/${path}.git (fetch)\n`;
    const signedIn = (account: string): Get =>
      Effect.succeed({
        host,
        fingerprint: "fp",
        source: "gh",
        account,
        token: Redacted.make(`${account}-token`),
      });
    const ghTimeout = (account: string): Get =>
      Effect.fail(
        new GitHubCredentials.GitHubCliTimeoutError({
          host,
          account,
          timeoutMs: 10_000,
          cause: "slow",
        }),
      );
    // What git and gh answer next. A null git read times out.
    let remotes: string | null = remote("acme/web");
    let marks: string | null = "";
    let gh = signedIn("work");
    let duringGit: Effect.Effect<void> = Effect.void;

    return Effect.gen(function* () {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const choose = (choice?: { account?: string; owners?: Record<string, string> }) =>
        settings.update({
          sourceControlHosts: {
            github: { hosts: choice ? { [host]: { enabled: true, ...choice } } : {} },
          },
        });
      const make = yield* GitHubAgentEnvironment.make;
      const token = make("/repo").pipe(
        Effect.map(({ GH_TOKEN }) => GH_TOKEN && Redacted.value(GH_TOKEN)),
      );

      yield* choose({ account: "work" });
      expect(yield* token).toBe("work-token");
      remotes = marks = null;
      expect(yield* token).toBe("work-token");
      gh = ghTimeout("work");
      expect(yield* token).toBe("work-token");

      // Settings still decide, also when they change while git or gh runs.
      yield* choose({ account: "personal" });
      expect(yield* token).toBeUndefined();
      yield* choose({ account: "work" });
      duringGit = choose();
      expect(yield* token).toBeUndefined();
      yield* choose({ account: "work" });
      duringGit = Effect.void;
      gh = choose().pipe(Effect.andThen(ghTimeout("work")));
      expect(yield* token).toBeUndefined();

      // A remote that did answer counts, even when the marks did not.
      yield* choose({ owners: { acme: "work" } });
      gh = ghTimeout("work");
      expect(yield* token).toBe("work-token");
      remotes = remote("other/web");
      expect(yield* token).toBeUndefined();

      // gh found no "work" login before "personal" stalled. That outlasts the next timeout.
      remotes = remote("acme/web");
      yield* choose({ account: "personal", owners: { acme: "work" } });
      gh = ghTimeout("personal");
      expect(yield* token).toBeUndefined();
      gh = signedIn("personal");
      expect(yield* token).toBe("personal-token");
      gh = ghTimeout("work");
      expect(yield* token).toBe("personal-token");
      yield* choose({ account: "work" });
      expect(yield* token).toBeUndefined();

      // Remotes timing out keeps cached remotes paired with their cached marks.
      remotes = `${remote("me/web")}upstream\thttps://github.com/acme/web.git (fetch)\n`;
      marks = "remote.origin.gh-resolved base\n";
      yield* choose({ owners: { me: "me-login", acme: "acme-login" } });
      gh = signedIn("me-login");
      expect(yield* token).toBe("me-login-token");
      remotes = null;
      marks = "";
      expect(yield* token).toBe("me-login-token");

      // An unresolved active-login lookup on older gh keeps the remembered login,
      // while an unlabelled fallback after confirmed sign-out still clears it.
      remotes = remote("me/web");
      gh = Effect.succeed({
        host,
        fingerprint: "fp",
        source: "gh",
        accountUnresolved: true,
        token: Redacted.make("active-token"),
      });
      expect(yield* token).toBe("me-login-token");
      gh = Effect.succeed({
        host,
        fingerprint: "fp",
        source: "gh",
        token: Redacted.make("active-token"),
      });
      expect(yield* token).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: ({ args }) =>
                Effect.suspend(() => {
                  const stdout = args[0] === "remote" ? remotes : marks;
                  const timeout = { operation: "test", command: "git", cwd: "/", timeoutMs: 5_000 };
                  return stdout === null
                    ? Effect.fail(new VcsProcessTimeoutError(timeout))
                    : Effect.succeed(TestSourceControlHost.processOutput(stdout));
                }).pipe(
                  Effect.tap(() => duringGit),
                  Effect.tapError(() => duringGit),
                ),
            },
          }),
          Layer.succeed(
            GitHubCredentials.GitHubCredentials,
            GitHubCredentials.GitHubCredentials.of({
              get: () => Effect.suspend(() => gh),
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
