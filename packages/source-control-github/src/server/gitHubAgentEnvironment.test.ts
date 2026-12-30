import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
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

  it.effect("keeps the chosen login when a later git remote read times out", () => {
    let gitTimesOut = false;
    return Effect.gen(function* () {
      const environmentFor = yield* GitHubAgentEnvironment.make;
      const before = yield* environmentFor("/repo");
      expect(before.GH_TOKEN?.label).toBe("github.com/work");
      gitTimesOut = true;
      const during = yield* environmentFor("/repo");
      expect(during.GH_TOKEN?.label).toBe("github.com/work");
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
                gitTimesOut
                  ? Effect.fail(
                      new VcsProcessTimeoutError({
                        operation: run.operation,
                        command: run.command,
                        cwd: run.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed(
                      TestSourceControlHost.processOutput(
                        run.args[0] === "remote"
                          ? "origin\thttps://github.com/acme/web.git (fetch)\n"
                          : "",
                      ),
                    ),
            },
          }),
          Layer.succeed(
            GitHubCredentials.GitHubCredentials,
            GitHubCredentials.GitHubCredentials.of({
              get: (host) =>
                Effect.succeed({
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

  it.effect("repeats only the answers a stalled lookup leaves open", () => {
    let origin = "acme";
    const stalled = new Set<string>();
    const signedOut = new Set<string>();
    return Effect.gen(function* () {
      const environmentFor = yield* GitHubAgentEnvironment.make;
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const login = (repositoryKey = "github.com/acme/web") =>
        environmentFor("/repo", repositoryKey).pipe(Effect.map(({ GH_TOKEN }) => GH_TOKEN?.label));
      const tokenExpires = TestClock.adjust("6 minutes");
      expect(yield* login()).toBe("github.com/work");

      // The server found another repository here, so the remembered remotes are not its own.
      stalled.add("git remote");
      expect(yield* login("github.com/personal/web")).toBeUndefined();
      stalled.clear();
      expect(yield* login()).toBe("github.com/work");

      // A changed remote list counts even when the marks could not be read, and is remembered.
      origin = "personal";
      stalled.add("git config");
      expect(yield* login()).toBe("github.com/home");
      stalled.add("git remote");
      expect(yield* login()).toBe("github.com/home");
      stalled.clear();
      origin = "acme";
      expect(yield* login()).toBe("github.com/work");

      yield* tokenExpires;
      stalled.add("gh work");
      expect(yield* login()).toBe("github.com/work");

      // gh says work is signed out; the host's own login stalling must not bring it back.
      yield* tokenExpires;
      stalled.clear();
      signedOut.add("work");
      stalled.add("gh home");
      expect(yield* login()).toBe("github.com/home");

      // Any reader of the credential sees a sign-out, not only an agent's turn.
      signedOut.clear();
      stalled.clear();
      yield* tokenExpires;
      expect(yield* login()).toBe("github.com/work");
      yield* tokenExpires;
      signedOut.add("work");
      expect((yield* credentials.get("github.com", "acme/web")).account).toBe("home");
      yield* tokenExpires;
      stalled.add("gh work");
      expect(yield* login()).toBeUndefined();
    }).pipe(
      Effect.provide(
        GitHubCredentials.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
                sourceControlHosts: {
                  github: {
                    hosts: {
                      "github.com": { enabled: true, account: "home", owners: { acme: "work" } },
                    },
                  },
                },
              }),
              process: {
                run: (run) => {
                  const account = run.args.at(-1) ?? "";
                  if (stalled.has(`${run.command} ${run.command === "gh" ? account : run.args[0]}`))
                    return Effect.fail(
                      new VcsProcessTimeoutError({
                        operation: run.operation,
                        command: run.command,
                        cwd: run.cwd,
                        timeoutMs: 5_000,
                      }),
                    );
                  if (run.command === "gh")
                    return Effect.succeed(
                      TestSourceControlHost.processOutput(
                        signedOut.has(account) ? "" : `${account}-token`,
                      ),
                    );
                  return Effect.succeed(
                    TestSourceControlHost.processOutput(
                      run.args[0] === "remote"
                        ? `origin\thttps://github.com/${origin}/web.git (fetch)\n`
                        : "",
                    ),
                  );
                },
              },
            }),
          ),
          Layer.provide([NodeCrypto.layer, FileSystem.layerNoop({})]),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
  });
});
