import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildAntigravityUsageEnv,
  makeAntigravityUsageProbe,
  parseAntigravityCliUsageOutput,
} from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const requestedAt = Date.parse("2026-12-03T03:15:00.000Z");

const sampleLegacyCliOutput = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-08T05:59:17Z",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Quota overview",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.827,
              reset_time: "2026-12-08T05:59:17Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.948,
              reset_time: "2026-12-03T07:16:23Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly tokenContents?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      input.tokenContents ?? "instance-token",
    );
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  return { usage, limits: yield* usage.probe, profileDirectory };
});

describe("parseAntigravityCliUsageOutput", () => {
  it.effect("parses groups, drops epoch-0 untouched resets, and preserves active resets", () =>
    Effect.gen(function* () {
      const windows = yield* parseAntigravityCliUsageOutput(sampleLegacyCliOutput, requestedAt);
      expect(windows).toEqual([
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: expect.closeTo(17.3, 4),
          resetsAt: "2026-12-08T05:59:17.000Z",
          windowDurationMins: 7 * 24 * 60,
        },
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: expect.closeTo(5.2, 4),
          resetsAt: "2026-12-03T07:16:23.000Z",
          windowDurationMins: 5 * 60,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude & GPT (shared) · Weekly",
          usedPercent: 0,
          windowDurationMins: 7 * 24 * 60,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude & GPT (shared) · 5-hour",
          usedPercent: 0,
          windowDurationMins: 5 * 60,
        },
      ]);
    }),
  );

  it.effect("omits rolling full-window resets for untouched buckets without a description", () =>
    Effect.gen(function* () {
      const fiveHoursLater = DateTime.formatIso(
        DateTime.makeUnsafe(requestedAt + 5 * 60 * 60_000 + 5_000),
      );
      const payload = JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: fiveHoursLater,
                  },
                ],
              },
            ],
          },
        },
      });
      const windows = yield* parseAntigravityCliUsageOutput(payload, requestedAt);
      expect(windows).toEqual([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 0,
          windowDurationMins: 5 * 60,
        },
      ]);
    }),
  );

  it.effect("keeps Argon and Carbon buckets distinct and skips disabled buckets", () =>
    Effect.gen(function* () {
      const payload = JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Argon",
                buckets: [
                  {
                    id: "gemini-argon-weekly",
                    window: "weekly",
                    remaining_fraction: 0.4,
                    reset_time: "2026-12-08T00:00:00Z",
                  },
                ],
              },
              {
                buckets: [
                  {
                    id: "gemini-carbon-5h",
                    window: "5h",
                    remaining_fraction: 0.5,
                  },
                  {
                    id: "disabled-bucket",
                    window: "weekly",
                    remaining_fraction: 0,
                    disabled: true,
                  },
                ],
              },
            ],
          },
        },
      });
      const windows = yield* parseAntigravityCliUsageOutput(payload, requestedAt);
      expect(windows).toEqual([
        {
          id: "gemini-argon-weekly",
          kind: "weekly",
          label: "Gemini Argon · Weekly",
          usedPercent: 60,
          resetsAt: "2026-12-08T00:00:00.000Z",
          windowDurationMins: 7 * 24 * 60,
        },
        {
          id: "gemini-carbon-5h",
          kind: "session",
          label: "Gemini Carbon · 5-hour",
          usedPercent: 50,
          windowDurationMins: 5 * 60,
        },
      ]);
    }),
  );

  it.effect("fails when status is not SUCCESS or command is not usage", () =>
    Effect.gen(function* () {
      const errorStatus = yield* parseAntigravityCliUsageOutput(
        JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }),
        requestedAt,
      ).pipe(Effect.flip);
      expect(errorStatus).toBeDefined();

      const otherCommand = yield* parseAntigravityCliUsageOutput(
        JSON.stringify({ status: "SUCCESS", command: { name: "help", data: {} } }),
        requestedAt,
      ).pipe(Effect.flip);
      expect(otherCommand).toBeDefined();
    }),
  );
});

describe("buildAntigravityUsageEnv", () => {
  it("strips Antigravity, Gemini, Google, and display vars while isolating HOME", () => {
    const posix = buildAntigravityUsageEnv({
      baseEnv: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "secret",
        google_api_key: "secret-lower",
        GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
        GEMINI_HOME: "/should/drop",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
        ANTIGRAVITY_APP_DATA_DIR: "/should/drop",
        AGY_ACP_FORCE_FILE_TOKEN_STORAGE: "0",
        DISPLAY: ":0",
        WAYLAND_DISPLAY: "wayland-0",
        CUSTOM_VAR: "keep-me",
      },
      homeDirectory: "/tmp/usage-home",
      tempDirectory: "/tmp/usage-tmp",
      platform: "darwin",
    });
    expect(posix).toEqual({
      PATH: "/usr/bin",
      CUSTOM_VAR: "keep-me",
      HOME: "/tmp/usage-home",
      TMPDIR: "/tmp/usage-tmp",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    });

    const win = buildAntigravityUsageEnv({
      baseEnv: {
        PATH: "C:\\Windows",
        UserProfile: "C:\\Users\\real",
        SSH_CONNECTION: "10.0.0.1 1",
      },
      homeDirectory: "C:\\tmp\\home",
      tempDirectory: "C:\\tmp\\tmp",
      platform: "win32",
    });
    expect(win).toEqual({
      PATH: "C:\\Windows",
      HOME: "C:\\tmp\\home",
      USERPROFILE: "C:\\tmp\\home",
      TEMP: "C:\\tmp\\tmp",
      TMP: "C:\\tmp\\tmp",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      SSH_CONNECTION: "10.0.0.1 1",
    });
  });
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect(
      "reads `agy usage --json` with the instance's sign-in and clears token on clear",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tokenJson = JSON.stringify({
            token: { access_token: "access-123", refresh_token: "refresh-123" },
            id_token_email: "User@Example.com",
          });
          const { usage, limits, profileDirectory } = yield* probeWith({
            tokenContents: tokenJson,
            script: [
              `[ "$1 $2" = "usage --json" ] || exit 9`,
              `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(tokenJson)} ] || exit 8`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
          });
          expect(limits.unavailable).toBeUndefined();
          expect(limits.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
          expect(limits.windows).toEqual([
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini Models · 5-hour",
              usedPercent: 100,
              resetsAt: "2026-12-02T20:37:12.000Z",
              windowDurationMins: 300,
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini Models · Weekly",
              usedPercent: expect.closeTo(56.72, 2),
              resetsAt: "2026-12-08T06:54:52.000Z",
              windowDurationMins: 10080,
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Claude and GPT models · 5-hour",
              usedPercent: 0,
              windowDurationMins: 300,
            },
          ]);
          const copiedPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          expect(yield* fs.exists(copiedPath)).toBe(true);
          yield* usage.clear;
          expect(yield* fs.exists(copiedPath)).toBe(false);
        }).pipe(Effect.scoped),
    );

    it.effect("falls back to `-p /usage --output-format json` for versions older than 1.5.22", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { limits } = yield* probeWith({
          version: "1.5.17",
          script: [
            `[ "$1 $2 $3 $4" = "-p /usage --output-format json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(sampleLegacyCliOutput)}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows.map((window) => window.id)).toEqual([
          "gemini-5h",
          "gemini-weekly",
          "3p-5h",
          "3p-weekly",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads the CLI's own sign-in from the user's home without a profile token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { limits } = yield* probeWith({
          signedIn: false,
          script: [
            `[ "$HOME" = ${USER_HOME} ] || { echo 'Error: Please sign in to view account usage.' >&2; exit 1; }`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const { limits } = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Gemini Models · 5-hour"],
          ["gemini-weekly", "Gemini Models · Weekly"],
          ["3p-5h", "Claude and GPT models · 5-hour"],
          ["3p-weekly", "Claude and GPT models · Weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "falls back to `-p /usage --output-format json` when unversioned agy rejects `usage`",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const { limits } = yield* probeWith({
            version: null,
            script: [
              `if [ "$1" = "usage" ]; then echo 'Error: unexpected argument "usage".' >&2; exit 1; fi`,
              `[ "$1 $2 $3 $4" = "-p /usage --output-format json" ] || exit 9`,
              `printf '%s' ${shellQuote(sampleLegacyCliOutput)}`,
            ].join("\n"),
          });
          expect(limits.unavailable).toBeUndefined();
          expect(limits.windows.map((window) => window.id)).toEqual([
            "gemini-5h",
            "gemini-weekly",
            "3p-5h",
            "3p-weekly",
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { limits } = yield* probeWith({ script });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect("returns unsupported without spawning for API key and agent platform modes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-usage-unauth-" });
        const acquireCalls = yield* Ref.make(0);
        const spawnCalls = yield* Ref.make(0);
        const spawner = ChildProcessSpawner.make(() =>
          Ref.update(spawnCalls, (n) => n + 1).pipe(Effect.andThen(Effect.die("unexpected spawn"))),
        );

        for (const authMethod of ["gemini-api-key", "agent-platform"] as const) {
          const { probe } = yield* makeAntigravityUsageProbe({
            profileDirectory: path.join(root, "profile"),
            runtimeTempDirectory: path.join(root, "tmp"),
            authMethod,
            environment: { PATH: "/usr/bin" },
            executable: Ref.update(acquireCalls, (n) => n + 1).pipe(
              Effect.as({ executablePath: "/usr/bin/agy", version: "1.5.17" }),
            ),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
          const limits = yield* probe;
          expect(limits.unavailable?.reason).toBe("unsupported");
          expect(limits.windows).toEqual([]);
        }
        expect(yield* Ref.get(acquireCalls)).toBe(0);
        expect(yield* Ref.get(spawnCalls)).toBe(0);
      }),
    );

    it.effect(
      "aborts and kills immediately when legacy `-p /usage` prints an authentication prompt",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-usage-auth-abort-" });
          const acpDirectory = path.join(root, "profile", "antigravity-acp");
          const runtimeTempDirectory = path.join(root, "runtime-tmp");
          yield* fs.makeDirectory(acpDirectory, { recursive: true });
          yield* fs.writeFileString(
            path.join(acpDirectory, "antigravity-oauth-token"),
            JSON.stringify({ token: { access_token: "stale" } }),
          );

          const killed = yield* Deferred.make<void>();
          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(101),
                exitCode: Deferred.await(killed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
                exitStatus: Deferred.await(killed).pipe(
                  Effect.as({ _tag: "Exited" as const, code: ChildProcessSpawner.ExitCode(143) }),
                ),
                isRunning: Deferred.isDone(killed).pipe(Effect.map((done) => !done)),
                kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.encodeText(
                  Stream.make(
                    "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?state=abc\n",
                  ),
                ),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );

          const { probe } = yield* makeAntigravityUsageProbe({
            profileDirectory: path.join(root, "profile"),
            runtimeTempDirectory,
            authMethod: "oauth-personal",
            environment: { PATH: "/usr/bin" },
            executable: Effect.succeed({ executablePath: "/opt/bin/agy", version: "1.5.17" }),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

          const limits = yield* probe;
          expect(yield* Deferred.isDone(killed)).toBe(true);
          expect(limits.unavailable).toEqual({
            reason: "probeFailed",
            message:
              "Antigravity sign-in expired or is required. Sign in again in provider settings.",
          });
          expect(yield* fs.readDirectory(runtimeTempDirectory)).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });
});
