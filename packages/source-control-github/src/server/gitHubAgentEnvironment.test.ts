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

  // regression: #69097 a git that did not answer must not read as "no login chosen"
  it.effect("keeps the checkout's repository while git does not answer", () => {
    const host = "github.com";
    const remote = (path: string, name = "origin") =>
      `${name}\thttps://github.com/${path}.git (fetch)\n`;
    // What git answers next. Null times out.
    let remotes: string | null = remote("me/web") + remote("acme/web", "upstream");
    let marks: string | null = "remote.origin.gh-resolved base\n";
    let duringGh: Effect.Effect<void> = Effect.void;

    return Effect.gen(function* () {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const choose = (owners: Record<string, string>) =>
        settings.update({
          sourceControlHosts: { github: { hosts: { [host]: { enabled: true, owners } } } },
        });
      const make = yield* GitHubAgentEnvironment.make;
      const token = make("/repo").pipe(
        Effect.map(({ GH_TOKEN }) => GH_TOKEN && Redacted.value(GH_TOKEN)),
      );
      yield* choose({ me: "personal", acme: "work" });
      expect(yield* token).toBe("personal-token");
      remotes = null;
      // Marks without the remotes they belong to would pick upstream here.
      marks = "";
      expect(yield* token).toBe("personal-token");
      marks = null;
      expect(yield* token).toBe("personal-token");

      // Remotes that did answer count, even when the marks did not.
      remotes = remote("acme/web");
      expect(yield* token).toBe("work-token");

      // A login removed while gh ran is not handed over.
      duringGh = choose({ me: "personal" });
      expect(yield* token).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: ({ args }) =>
                Effect.suspend(() => {
                  const stdout = args[0] === "remote" ? remotes : marks;
                  return stdout === null
                    ? Effect.fail(
                        new VcsProcessTimeoutError({
                          operation: "test",
                          command: "git",
                          cwd: "/",
                          timeoutMs: 5_000,
                        }),
                      )
                    : Effect.succeed(TestSourceControlHost.processOutput(stdout));
                }),
            },
          }),
          Layer.succeed(
            GitHubCredentials.GitHubCredentials,
            GitHubCredentials.GitHubCredentials.of({
              get: (_host, repository) =>
                Effect.suspend(() => duringGh).pipe(
                  Effect.as({
                    host,
                    fingerprint: "fp",
                    source: "gh" as const,
                    account: repository === "me/web" ? "personal" : "work",
                    token: Redacted.make(repository === "me/web" ? "personal-token" : "work-token"),
                  }),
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
