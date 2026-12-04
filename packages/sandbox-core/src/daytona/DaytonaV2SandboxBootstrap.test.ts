import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DaytonaV2SandboxBootstrap from "./DaytonaV2SandboxBootstrap.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const encoder = new TextEncoder();

describe("DaytonaV2SandboxBootstrap", () => {
  it.effect(
    "mounts Archil, runs t3 connect link --headless, returns approval URL, and starts t3 without pre-seeded secrets",
    () => {
      const seenDirs: Array<string> = [];
      const seenExecs: Array<{
        readonly command: ReadonlyArray<string>;
        readonly env?: Record<string, string>;
      }> = [];
      const seenStarts: Array<{
        readonly command: ReadonlyArray<string>;
        readonly env?: Record<string, string>;
      }> = [];

      const writtenFiles = new Map<string, string>();
      let archilMounted = false;

      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: (path: string) =>
            Effect.sync(() => {
              seenDirs.push(path);
            }),
          readText: (path: string) => {
            const text = writtenFiles.get(path);
            return text === undefined
              ? Effect.fail({ _tag: "FileNotFound" })
              : Effect.succeed(text);
          },
          write: (path: string, data: string) =>
            Effect.sync(() => {
              writtenFiles.set(path, data);
            }),
        },
        exec: (
          command: ReadonlyArray<string>,
          options?: { readonly env?: Record<string, string> },
        ) =>
          Effect.sync(() => {
            seenExecs.push({
              command,
              ...(options?.env === undefined ? {} : { env: options.env }),
            });
            if (command[0] === "mountpoint") {
              return { exitCode: archilMounted ? 0 : 32, stdout: "", stderr: "", result: "" };
            }
            archilMounted = true;
            return { exitCode: 0, stdout: "", stderr: "", result: "" };
          }),
        start: (
          command: ReadonlyArray<string>,
          options?: { readonly env?: Record<string, string> },
        ) =>
          Effect.sync(() => {
            seenStarts.push({
              command,
              ...(options?.env === undefined ? {} : { env: options.env }),
            });
            if (command[1] === "connect") {
              return {
                id: "proc-link-1",
                output: Stream.fromIterable([
                  {
                    stream: "stdout" as const,
                    data: encoder.encode(
                      "T3 Connect\n\n✓ Relay client ready · cloudflared 2026.10.4\n",
                    ),
                  },
                  {
                    stream: "stdout" as const,
                    data: encoder.encode(
                      [
                        "Sign in to T3 Connect. Open on any device:",
                        "  https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
                        "Code: ABCD-EFGH",
                        "Waiting for approval. Expires in 10 min. Ctrl+C cancels.",
                      ].join("\n"),
                    ),
                  },
                ]),
              };
            }
            return {
              id: "proc-t3-1",
              output: Stream.empty,
            };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

      const fakeClient = {
        get: (sandboxId: string) =>
          Effect.succeed(sandboxId === "sbx_acme_1" ? fakeSandbox : undefined),
      } as unknown as DaytonaV2.CreateSandboxClient;

      const layer = DaytonaV2SandboxBootstrap.layer.pipe(
        Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
      );

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const linked = yield* bootstrapper.bootstrapAndStartLink({
          target: {
            providerInstanceId: "plana-prod-acme",
            externalId: "sbx_acme_1",
          },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          archil: {
            diskId: "dsk-acme-1",
            mountToken: Redacted.make("archil-mount-secret"),
          },
        });

        expect(linked).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          status: "needs_approval",
          linkProcessId: "proc-link-1",
          verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
          userCode: "ABCD-EFGH",
          archilMounted: true,
        });

        const started = yield* bootstrapper.startT3Server({
          target: {
            providerInstanceId: "plana-prod-acme",
            externalId: "sbx_acme_1",
          },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          archil: {
            diskId: "dsk-acme-1",
            mountToken: Redacted.make("archil-mount-secret"),
          },
        });
        expect(started).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          t3ProcessId: "proc-t3-1",
          archilMounted: true,
        });

        expect(seenDirs).toEqual([
          "/var/lib/t3/env-acme-1/userdata",
          "/mnt/plana",
          "/var/lib/t3/env-acme-1/userdata",
          "/mnt/plana",
        ]);
        expect(writtenFiles).toEqual(
          new Map([["/var/lib/t3/env-acme-1/userdata/environment-id", "env-acme-1\n"]]),
        );
        expect(seenExecs).toEqual([
          { command: ["mountpoint", "-q", "/mnt/plana"] },
          {
            command: [
              "archil",
              "mount",
              "dsk-acme-1",
              "/mnt/plana",
              "--region",
              "aws-us-east-1",
              "--conditional",
            ],
            env: { ARCHIL_MOUNT_TOKEN: "archil-mount-secret" },
          },
          { command: ["mountpoint", "-q", "/mnt/plana"] },
        ]);
        expect(seenStarts).toHaveLength(2);
        expect(seenStarts[0]).toMatchObject({
          command: ["t3", "connect", "link", "--headless", "--base-dir", "/var/lib/t3/env-acme-1"],
        });
        expect(seenStarts[0]?.env).toMatchObject({
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
          T3CODE_CLOUDFLARED_PATH: "/usr/local/bin/cloudflared",
        });
        expect(seenStarts[1]).toMatchObject({
          command: [
            "t3",
            "--host",
            "127.0.0.1",
            "--port",
            "3773",
            "--base-dir",
            "/var/lib/t3/env-acme-1",
            "--no-browser",
          ],
        });
        expect(seenStarts[1]?.env).not.toHaveProperty("ARCHIL_MOUNT_TOKEN");
        expect(seenStarts[1]?.env).not.toHaveProperty("CLOUDFLARED_TUNNEL_TOKEN");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails with DaytonaV2BootstrapError when archil mount exits non-zero", () => {
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      exec: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "mount failed", result: "" }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          archil: {
            diskId: "dsk-acme-1",
            mountToken: Redacted.make("archil-mount-secret"),
          },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "mount_archil",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails before linking when the state dir holds a different environment id", () => {
    let started = false;
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.succeed("env-other\n"),
        write: () => Effect.die("must not overwrite an existing environment id"),
      },
      start: () =>
        Effect.sync(() => {
          started = true;
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "write_environment_id",
        });
      }
      expect(started).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("kills the link process when it exits without an approval URL", () => {
    const killed: Array<string> = [];
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      start: () =>
        Effect.succeed({
          id: "proc-link-1",
          output: Stream.make({ stream: "stdout" as const, data: encoder.encode("T3 Connect\n") }),
          kill: () =>
            Effect.sync(() => {
              killed.push("proc-link-1");
            }),
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "connect_link",
        });
      }
      expect(killed).toEqual(["proc-link-1"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "with thenServe keeps one link-then-serve process and its code across calls, and replaces a dead or expired one",
    () => {
      const files = new Map<string, string>();
      const execs: Array<string> = [];
      const starts: Array<{ readonly command: ReadonlyArray<string>; readonly env: unknown }> = [];
      let alive = false;
      // What the next started process prints: a device code, or an authorization without one.
      let cachedCredential = false;
      let locked = false;
      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: () => Effect.undefined,
          readText: (path: string) => {
            const text = files.get(path);
            return text === undefined
              ? Effect.fail({ _tag: "FileNotFound" })
              : Effect.succeed(text);
          },
          write: (path: string, data: string) =>
            Effect.sync(() => {
              files.set(path, data);
            }),
        },
        exec: (command: ReadonlyArray<string>) =>
          Effect.sync(() => {
            if (command[2]!.includes("link-then-serve.lock")) {
              const release = command[2]!.startsWith("rmdir");
              // The lock is held from before the check until the process is recorded.
              expect(locked).toBe(release);
              locked = !release;
              return { exitCode: 0, stdout: "", stderr: "", result: "" };
            }
            expect(locked).toBe(true);
            const stop = command[2]!.includes("kill");
            execs.push(stop ? "stop" : "check");
            if (stop) {
              alive = false;
              files.delete("/var/lib/t3/env-acme-1/userdata/link-then-serve.prompt");
            }
            return { exitCode: stop || alive ? 0 : 1, stdout: "", stderr: "", result: "" };
          }),
        start: (command: ReadonlyArray<string>, options?: { readonly env?: unknown }) =>
          Effect.sync(() => {
            alive = true;
            starts.push({ command, env: options?.env });
            const code = `CODE-${starts.length}`;
            return {
              id: `proc-${starts.length}`,
              output: Stream.make({
                stream: "stdout" as const,
                data: encoder.encode(
                  cachedCredential
                    ? "T3 Connect\n\n✓ Authorized as owner@example.com\n"
                    : `  https://clerk.example/device?user_code=${code}\nCode: ${code}\n`,
                ),
              }),
            };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
      const fakeClient = {
        get: () => Effect.succeed(fakeSandbox),
      } as unknown as DaytonaV2.CreateSandboxClient;
      const layer = DaytonaV2SandboxBootstrap.layer.pipe(
        Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
      );

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const linkWith = (linked: boolean) =>
          bootstrapper
            .bootstrapAndStartLink({
              target: { providerInstanceId: "plana-daytona", externalId: "sbx_acme_1" },
              environmentId: EnvironmentId.make("env-acme-1"),
              orgId: "plana",
              relayUrl: "https://relay.planasolutions.ai",
              extraEnv: { T3CODE_HOSTED_APP_URL: "https://app.example" },
              thenServe: { ownerUserId: "user_owner", linked },
            })
            .pipe(
              Effect.map((result) =>
                result.status === "needs_approval"
                  ? `${result.linkProcessId}:${result.userCode}`
                  : result.status,
              ),
            );
        const link = linkWith(false);

        expect(yield* link).toBe("proc-1:CODE-1");
        expect(starts[0]?.command.slice(0, 2)).toEqual(["bash", "-lc"]);
        expect(starts[0]?.command[2]).toContain("'connect' 'link' '--headless'");
        expect(starts[0]?.command[2]).toContain("T3_SANDBOX_OWNER_USER_ID='user_owner' node -e");
        expect(starts[0]?.command[2]).toContain("fi; exec 't3' '--host' '127.0.0.1'");
        expect(starts[0]?.env).toMatchObject({
          T3CODE_HOSTED_APP_URL: "https://app.example",
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
        });

        // A poll while the process waits for approval gets the same code and starts nothing.
        yield* TestClock.adjust("5 minutes");
        expect(yield* link).toBe("proc-1:CODE-1");
        expect(starts).toHaveLength(1);

        // The code expired and the process exited.
        alive = false;
        expect(yield* link).toBe("proc-2:CODE-2");

        // Still not linked long after the code's lifetime: replaced although alive.
        yield* TestClock.adjust("16 minutes");
        expect(yield* link).toBe("proc-3:CODE-3");
        expect(execs).toEqual(["check", "stop", "check", "check", "stop", "check", "stop"]);

        // The sandbox already holds a credential: no code is shown, the process is not killed
        // and later polls leave it running.
        alive = false;
        cachedCredential = true;
        expect(yield* link).toBe("authorized");
        expect(starts).toHaveLength(4);
        expect(alive).toBe(true);
        expect(yield* link).toBe("authorized");
        expect(starts).toHaveLength(4);

        // Linked: a live server is left alone however old it is, a dead one is started again.
        yield* TestClock.adjust("2 hours");
        expect(yield* linkWith(true)).toBe("authorized");
        expect(starts).toHaveLength(4);
        alive = false;
        expect(yield* linkWith(true)).toBe("authorized");
        expect(starts).toHaveLength(5);
        expect(locked).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );
});
