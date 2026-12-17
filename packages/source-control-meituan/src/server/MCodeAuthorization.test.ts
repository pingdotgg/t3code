import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { make } from "./MCodeAuthorization.ts";
import * as MCodeCli from "./MCodeCli.ts";

const host = "git.sankuai.com";
// Keep CLI discovery hermetic: only the executable served by the process stub is on PATH.
const withMCodeCli = Effect.provideService(SpawnExecutableResolution, (executable) =>
  executable === "code-cli" ? "/test/bin/code-cli" : undefined,
);
const settings = (mis = "", attempted: readonly string[] = []) => ({
  ...DEFAULT_SERVER_SETTINGS,
  sourceControlHosts: {
    meituan: { mis, moaClientId: "test-agent", authorizationAttemptedMis: attempted },
  },
});

const runProbe: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
  Effect.succeed(
    TestHost.processOutput(input.args[0] === "--version" ? "0.1.27" : "", {
      exitCode: ChildProcessSpawner.ExitCode(input.args[0] === "--version" ? 0 : 1),
      stderr: input.args[0] === "--version" ? "" : "error: no token found. Run code-cli auth login",
    }),
  );

describe("Meituan authorization", () => {
  it.effect.each([undefined, "moa", "browser"] as const)(
    "signs in with the verified MOA account with the requested method: %j",
    (method) =>
      Effect.scoped(
        Effect.gen(function* () {
          let logins = 0;
          const auth = yield* make.pipe(
            Effect.provide(
              TestHost.layer({
                settings: settings("other-account", ["other-account"]),
                process: {
                  run: (input) => {
                    if (input.args.includes("login")) {
                      expect(input.args).toEqual([
                        "auth",
                        "login",
                        method === "browser" ? "--browser" : "--moa",
                      ]);
                      expect(input.env?.MIS_ID).toBeUndefined();
                      logins++;
                      return Effect.succeed(
                        TestHost.processOutput("Logged in as zhangsan (via MOA)"),
                      );
                    }
                    if (input.env?.MCODE_SKIP_MOA === "1") {
                      return Effect.succeed(
                        TestHost.processOutput("Logged in to http://git.sankuai.com as zhangsan"),
                      );
                    }
                    return runProbe(input);
                  },
                },
              }),
            ),
          );
          yield* auth.discovery.probe("/repo").pipe(withMCodeCli);
          expect(logins).toBe(0);
          expect(yield* auth.signIn.start(host, method)).toMatchObject({
            delivery: method ?? "moa",
          });
          expect(yield* auth.signIn.wait(host)).toEqual({ account: "zhangsan" });
          expect(logins).toBe(1);
        }),
      ),
  );

  it.effect("uses OIDC without probing MOA when no client ID is configured", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const commands: ReadonlyArray<string>[] = [];
        const auth = yield* make.pipe(
          Effect.provide(
            TestHost.layer({
              settings: DEFAULT_SERVER_SETTINGS,
              process: {
                run: (input) => {
                  commands.push(input.args);
                  return Effect.succeed(
                    TestHost.processOutput("Logged in to http://git.sankuai.com as zhangsan"),
                  );
                },
              },
            }),
          ),
        );
        expect(yield* auth.signIn.start(host)).toMatchObject({ delivery: "moa" });
        expect(yield* auth.signIn.wait(host)).toEqual({ account: "zhangsan" });
        expect(commands[0]).toEqual(["auth", "login", "--browser"]);
        expect(commands.some((args) => args.includes("--moa"))).toBe(false);
      }),
    ),
  );

  it.effect("falls back to browser SSO after MOA fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const attempts: string[] = [];
        const auth = yield* make.pipe(
          Effect.provide(
            TestHost.layer({
              settings: settings(),
              process: {
                run: (input) => {
                  if (input.args.includes("login")) {
                    const method = input.args[2]!;
                    attempts.push(method);
                    return Effect.succeed(
                      TestHost.processOutput("", {
                        exitCode: ChildProcessSpawner.ExitCode(method === "--moa" ? 1 : 0),
                      }),
                    );
                  }
                  return Effect.succeed(
                    TestHost.processOutput("Logged in to http://git.sankuai.com as zhangsan"),
                  );
                },
              },
            }),
          ),
        );
        yield* auth.signIn.start(host);
        expect(yield* auth.signIn.wait(host)).toEqual({ account: "zhangsan" });
        expect(attempts).toEqual(["--moa", "--browser"]);
      }),
    ),
  );

  it.effect.each([
    {
      name: "MOA",
      stdout: "Logged in to http://git.sankuai.com as zhangsan (via MCode CLI)",
      expected: "authenticated",
    },
    {
      name: "authenticated",
      stdout: "Logged in to http://git.sankuai.com as zhangsan",
      expected: "authenticated",
    },
    {
      name: "offline",
      stdout: "Logged in to http://git.sankuai.com as zhangsan (offline)",
      expected: "unknown",
    },
    { name: "unknown", stdout: "unrecognized status", expected: "unknown" },
  ] as const)("does not send for $name status", ({ name, stdout, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const commands: Array<ReadonlyArray<string>> = [];
        const auth = yield* make.pipe(
          Effect.provide(
            TestHost.layer({
              settings: settings(name === "MOA" ? "" : "zhangsan"),
              process: {
                run: (input) => {
                  expect(input.env?.MCODE_SKIP_MOA).not.toBe("1");
                  expect(input.timeoutMs).toBe(15_000);
                  commands.push(input.args);
                  return input.args[0] === "--version"
                    ? runProbe(input)
                    : Effect.succeed(
                        TestHost.processOutput(stdout, {
                          exitCode: ChildProcessSpawner.ExitCode(0),
                        }),
                      );
                },
              },
            }),
          ),
        );
        expect((yield* auth.discovery.probe("/repo").pipe(withMCodeCli)).auth.status).toBe(
          expected,
        );
        expect(commands).toEqual([["--version"], ["auth", "status"]]);
      }),
    ),
  );

  it.effect("deduplicates concurrent sign-ins and permits an explicit retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let logins = 0;
        const testLayer = TestHost.layer({
          settings: settings("zhangsan"),
          process: {
            run: (input) => {
              if (!input.args.includes("login")) {
                return Effect.succeed(
                  TestHost.processOutput("Logged in to http://git.sankuai.com as zhangsan"),
                );
              }
              logins++;
              return Deferred.succeed(sent, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as(TestHost.processOutput("Logged in as zhangsan")),
              );
            },
          },
        });
        yield* Effect.gen(function* () {
          const auth = yield* make;
          const prompts = yield* Effect.all([auth.signIn.start(host), auth.signIn.start(host)], {
            concurrency: 2,
          });
          yield* Deferred.await(sent);
          expect(prompts[0]).toEqual(prompts[1]);
          expect(logins).toBe(1);
          yield* Deferred.succeed(finish, undefined);
          expect(yield* auth.signIn.wait(host)).toEqual({ account: "zhangsan" });
          yield* auth.signIn.start(host);
          yield* auth.signIn.wait(host);
          expect(logins).toBe(2);
        }).pipe(Effect.provide(testLayer));
      }),
    ),
  );

  it.effect.each([0, 1])(
    "reports failed MOA sign-in when login exits %i without valid credentials",
    (exitCode) =>
      Effect.scoped(
        Effect.gen(function* () {
          let logins = 0;
          const auth = yield* make.pipe(
            Effect.provide(
              TestHost.layer({
                settings: settings("zhangsan"),
                process: {
                  run: (input) => {
                    if (!input.args.includes("login")) return runProbe(input);
                    logins++;
                    return Effect.succeed(
                      TestHost.processOutput("", {
                        exitCode: ChildProcessSpawner.ExitCode(exitCode),
                        stderr: "MOA agent unreachable",
                      }),
                    );
                  },
                },
              }),
            ),
          );
          yield* auth.signIn.start(host);
          const result = yield* auth.signIn.wait(host).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          const discovered = yield* auth.discovery.probe("/repo").pipe(withMCodeCli);
          expect(discovered.authorization?.status).toBe("failed");
          expect(discovered.authorization?.detail).toContain("Sign-in failed");
          expect(logins).toBe(2);
        }),
      ),
  );

  it.effect("cancels the pending process and releases waiters without an automatic resend", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const auth = yield* make.pipe(
          Effect.provide(
            TestHost.layer({
              settings: settings("zhangsan"),
              process: {
                run: (input) =>
                  input.args.includes("login")
                    ? Deferred.succeed(sent, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.ensuring(Deferred.succeed(stopped, undefined)),
                      )
                    : runProbe(input),
              },
            }),
          ),
        );
        yield* auth.signIn.start(host);
        yield* Deferred.await(sent);
        const waiting = yield* auth.signIn.wait(host).pipe(Effect.result, Effect.forkChild);
        yield* auth.signIn.cancel(host);
        yield* Deferred.await(stopped);
        expect(Result.isFailure(yield* Fiber.join(waiting))).toBe(true);
        expect(
          (yield* auth.discovery.probe("/repo").pipe(withMCodeCli)).authorization?.status,
        ).toBe("idle");
      }),
    ),
  );

  it.effect("invalidates cached MCodeCli auth status when sign-in succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let currentAccount = "old-account";
        let authStatusCalls = 0;
        const envLayer = MCodeCli.layer.pipe(
          Layer.provideMerge(
            TestHost.layer({
              settings: settings("old-account", ["old-account"]),
              process: {
                run: (input) => {
                  if (input.args.includes("login")) {
                    currentAccount = "new-account";
                    return Effect.succeed(
                      TestHost.processOutput("Logged in as new-account (via MOA)"),
                    );
                  }
                  if (input.args[0] === "auth" && input.args[1] === "status") {
                    authStatusCalls++;
                    return Effect.succeed(
                      TestHost.processOutput(
                        `Logged in to http://git.sankuai.com as ${currentAccount}`,
                      ),
                    );
                  }
                  return runProbe(input);
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const cli = yield* MCodeCli.MCodeCli;
          const auth = yield* make;

          const before = yield* cli.run({
            cwd: "/repo",
            operation: "getViewer",
            args: ["auth", "status"],
          });
          expect(before.stdout).toContain("old-account");
          yield* cli.run({ cwd: "/repo", operation: "getViewer", args: ["auth", "status"] });
          expect(authStatusCalls).toBe(1);

          yield* auth.signIn.start(host, "moa");
          expect(yield* auth.signIn.wait(host)).toEqual({ account: "new-account" });
          expect(authStatusCalls).toBe(2);

          const after = yield* cli.run({
            cwd: "/repo",
            operation: "getViewer",
            args: ["auth", "status"],
          });
          expect(after.stdout).toContain("new-account");
          expect(authStatusCalls).toBe(3);
        }).pipe(Effect.provide(envLayer));
      }),
    ),
  );

  it.effect(
    "caches an authenticated probe for 30 minutes and refreshes after expiry or sign-in",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let account = "alice";
          let authCalls = 0;
          const auth = yield* make.pipe(
            Effect.provide(
              TestHost.layer({
                settings: settings("alice"),
                process: {
                  run: (input) => {
                    if (input.args[0] === "--version")
                      return Effect.succeed(TestHost.processOutput("0.1.27"));
                    if (input.args[0] === "auth" && input.args[1] === "status") {
                      if (input.env?.MCODE_SKIP_MOA === "1")
                        return Effect.succeed(
                          TestHost.processOutput(
                            `Logged in to http://git.sankuai.com as ${account}`,
                          ),
                        );
                      authCalls++;
                      return Effect.succeed(
                        TestHost.processOutput(`Logged in to http://git.sankuai.com as ${account}`),
                      );
                    }
                    if (input.args.includes("login")) {
                      account = "bob";
                      return Effect.succeed(TestHost.processOutput("Logged in as bob"));
                    }
                    return Effect.succeed(
                      TestHost.processOutput(`Logged in to http://git.sankuai.com as ${account}`),
                    );
                  },
                },
              }),
            ),
          );
          const probe = () => auth.discovery.probe("/repo").pipe(withMCodeCli);

          expect((yield* probe()).auth.account).toEqual(Option.some("alice"));
          expect(authCalls).toBe(1);
          expect((yield* probe()).auth.account).toEqual(Option.some("alice"));
          expect(authCalls).toBe(1);

          yield* TestClock.adjust("29 minutes");
          expect((yield* probe()).auth.account).toEqual(Option.some("alice"));
          expect(authCalls).toBe(1);

          account = "alice-2";
          yield* TestClock.adjust("2 minutes");
          expect((yield* probe()).auth.account).toEqual(Option.some("alice-2"));
          expect(authCalls).toBe(2);

          expect((yield* probe()).auth.account).toEqual(Option.some("alice-2"));
          expect(authCalls).toBe(2);

          yield* auth.signIn.start(host, "moa");
          expect(yield* auth.signIn.wait(host)).toEqual({ account: "bob" });
          expect((yield* probe()).auth.account).toEqual(Option.some("bob"));
          expect(authCalls).toBe(3);
        }),
      ),
  );

  it.effect("invalidates the cached probe when MCodeCli runs a logout command", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let loggedOut = false;
        let authCalls = 0;
        const envLayer = MCodeCli.layer.pipe(
          Layer.provideMerge(
            TestHost.layer({
              settings: settings("alice"),
              process: {
                run: (input) => {
                  if (input.args[0] === "--version")
                    return Effect.succeed(TestHost.processOutput("0.1.27"));
                  if (input.args[0] === "auth" && input.args[1] === "logout") {
                    loggedOut = true;
                    return Effect.succeed(TestHost.processOutput("Logged out"));
                  }
                  if (input.args[0] === "auth" && input.args[1] === "status") {
                    authCalls++;
                    return Effect.succeed(
                      TestHost.processOutput(
                        loggedOut ? "" : "Logged in to http://git.sankuai.com as alice",
                        {
                          exitCode: ChildProcessSpawner.ExitCode(loggedOut ? 1 : 0),
                          stderr: loggedOut ? "error: no token found. Run code-cli auth login" : "",
                        },
                      ),
                    );
                  }
                  return Effect.succeed(TestHost.processOutput(""));
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const cli = yield* MCodeCli.MCodeCli;
          const auth = yield* make;
          const probe = () => auth.discovery.probe("/repo").pipe(withMCodeCli);

          expect((yield* probe()).auth.status).toBe("authenticated");
          expect(authCalls).toBe(1);
          expect((yield* probe()).auth.status).toBe("authenticated");
          expect(authCalls).toBe(1);

          yield* cli.run({ cwd: "/repo", operation: "logout", args: ["auth", "logout"] });
          expect((yield* probe()).auth.status).toBe("unauthenticated");
          expect(authCalls).toBe(2);
        }).pipe(Effect.provide(envLayer));
      }),
    ),
  );
});
