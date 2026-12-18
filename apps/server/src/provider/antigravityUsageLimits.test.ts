import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { AcpScript } from "@t3tools/provider-acp/testing";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

// Recorded from agy acp 1.5.32. Session, paths, percentages and resets redacted.
// Unrelated capabilities, commands and session metadata omitted.
import usageTranscript from "../../testkit/fixtures/antigravity_usage/usage.json" with { type: "json" };
import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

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

function usageReplay(
  command: "available" | "absent" | "withdrawn" | "old version" | "unknown version",
) {
  if (command === "available") return usageTranscript;
  const sessionId = "usage";
  const commands = [{ name: "usage", description: "Show session token usage and account quota" }];
  const advertise = (availableCommands: typeof commands) =>
    AcpScript.update(sessionId, { sessionUpdate: "available_commands_update", availableCommands });
  const version =
    command === "old version"
      ? "agy_acp_server_1.5.30"
      : command === "unknown version"
        ? "unknown"
        : "agy_acp_server_1.5.32";
  const setup = [
    AcpScript.outbound("initialize"),
    AcpScript.answer("initialize", {
      protocolVersion: 1,
      agentInfo: { name: "antigravity-acp", version },
      agentCapabilities: {},
    }),
  ];
  if (command === "old version" || command === "unknown version") return setup;
  setup.push(AcpScript.outbound("session/new", { cwd: "<workspace>", mcpServers: [] }));
  const ready = AcpScript.answer("session/new", { sessionId });
  if (command === "withdrawn") return [...setup, advertise(commands), advertise([]), ready];
  return [...setup, ready, advertise([])];
}

const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const writeLoginLog = `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly unified?: boolean;
  readonly changeAccountOnLogRead?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(tokenPath, "instance-token");
  }
  if (input.unified) {
    const token = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token-unified");
    yield* fs.writeFileString(token, JSON.stringify({ id_token_email: "active@example.com" }));
    yield* fs.writeFileString(`${token}-session`, "");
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
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      input.changeAccountOnLogRead
        ? {
            ...fs,
            stream: (file, options) => {
              const stream = fs.stream(file, options);
              return file.endsWith("usage.log")
                ? stream.pipe(Stream.tap(() => fs.writeFileString(tokenPath, "replacement")))
                : stream;
            },
          }
        : fs,
    ),
  );
  return { ...usage, profileDirectory };
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ] || exit 7`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(yield* usage.accountEmail).toBe("person@x.com");
        // Neither credential includes an email. Replacing it invalidates the CLI's last address.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "another-token",
        );
        expect(yield* usage.accountEmail).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("discards an in-flight reading when an email-less token is replaced", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            'if grep -q instance-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then',
            '  echo replacement > "$(dirname "$0")/profile/antigravity-acp/antigravity-oauth-token"',
            `  printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            "else",
            "  echo 'Please sign in' >&2; exit 1",
            "fi",
          ].join("\n"),
        });
        const result = yield* usage.probe;
        expect(result.windows).toEqual([]);
        expect(result.unavailable?.message).toContain("Sign in");
      }).pipe(Effect.scoped),
    );

    it.effect("requires sign-in without probing the user's home when no profile token exists", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          signedIn: false,
          script: "exit 9",
        });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject({
          reason: "unsupported",
          message: expect.stringContaining("Sign in"),
        });
        expect(yield* usage.accountEmail).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    // mise 2026.12 resolves a shim's tool from its data dir under $HOME and exits 1 when it is missing.
    it.effect("reads usage when agy is a mise shim that needs the user's home", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-mise-home-" });
        const installed = path.join(userHome, ".local/share/mise/installs/agy/1.5.30/bin/agy");
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(
          installed,
          [
            "#!/bin/sh",
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        );
        yield* fs.chmod(installed, 0o755);
        const mise = path.join(userHome, ".local/bin/mise");
        yield* fs.makeDirectory(path.dirname(mise), { recursive: true });
        yield* fs.writeFileString(
          mise,
          [
            "#!/bin/sh",
            `tool="\${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/agy/1.5.30/bin/agy"`,
            `if [ "$(basename "$0")" = mise ]; then [ "$1 $2" = "which agy" ] && [ -x "$tool" ] && echo "$tool" && exit 0; exit 1; fi`,
            `[ -x "$tool" ] || { echo "mise ERROR agy is not a valid shim." >&2; exit 1; }`,
            `exec "$tool" "$@"`,
          ].join("\n"),
        );
        yield* fs.chmod(mise, 0o755);
        const shim = path.join(userHome, ".local/share/mise/shims/agy");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.symlink(mise, shim);

        const profileDirectory = path.join(userHome, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          environment: {
            PATH: `${path.dirname(shim)}:${path.dirname(mise)}:/usr/bin:/bin`,
            HOME: userHome,
          },
          executable: Effect.succeed({ executablePath: shim, version: "1.5.30" }),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("uses the active unified sign-in even when the old account is still on disk", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          unified: true,
          version: "1.5.30",
          script: [
            `token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] || exit 1`,
            `[ -f "$token-unified-session" ] && [ ! -e "$token" ] || exit 1`,
            `grep -q 'active@example.com' "$token-unified" || exit 1`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect((yield* usage.probe).windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("active@example.com");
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
        const usage = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps cached limits and ACP retries with their own email-less sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const usage = yield* probeWith({
          version: "1.5.32",
          script: [
            'profile="$(dirname "$0")/profile"',
            'if [ "$1" = acp ]; then',
            '  cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" > "$profile/retried"',
            "  exit 1",
            "fi",
            '[ ! -f "$profile/read" ] || exit 1',
            'touch "$profile/read"',
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const published = yield* usage.probe;
        expect(published.windows).toHaveLength(3);
        const same = yield* usage.probe;
        expect(resolveUsageLimitsAfterProbe({ published, probed: same })?.windows).toEqual(
          published.windows,
        );
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "replacement",
        );
        const switched = yield* usage.probe;
        const next = resolveUsageLimitsAfterProbe({ published, probed: switched });
        expect(next?.windows).toEqual([]);
        expect(next?.acpRetryId).toBeDefined();
        yield* usage.probeViaAcp(next?.acpRetryId);
        expect(yield* fs.readFileString(path.join(usage.profileDirectory, "retried"))).toBe(
          "replacement",
        );
      }).pipe(Effect.scoped),
    );

    it.effect("does not start ACP for a different sign-in after the warning was published", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const usage = yield* probeWith({
          version: "1.5.32",
          script: 'if [ "$1" = acp ]; then touch "$(dirname "$0")/profile/started"; fi; exit 1',
        });
        const first = yield* usage.probe;
        const latest = yield* usage.probe;
        expect(first.acpRetryId).toBeDefined();
        expect(latest.acpRetryId).toBeDefined();
        expect(latest.acpRetryId).not.toBe(first.acpRetryId);
        const published = {
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [{ id: "5h", kind: "session" as const, label: "Session", usedPercent: 75 }],
          acpRetryId: first.acpRetryId,
        };
        const late = yield* usage.probeViaAcp(first.acpRetryId);
        expect(resolveUsageLimitsAfterProbe({ published, probed: late })).toEqual({
          ...published,
          acpRetryId: latest.acpRetryId,
        });
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "replacement",
        );
        const stale = yield* usage.probeViaAcp(latest.acpRetryId);
        expect(stale.acpRetryId).toBeUndefined();
        expect(resolveUsageLimitsAfterProbe({ published, probed: stale })?.windows).toEqual([]);
        expect(yield* fs.exists(path.join(usage.profileDirectory, "started"))).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "retains cached quota and an ACP retry after timeouts only for the same sign-in",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const started = yield* Queue.unbounded<void>();
          let hang = false;
          let hangSetup = false;
          let hangRecovery = false;
          const stall = Queue.offer(started, undefined).pipe(Effect.andThen(Effect.never));
          const hung = ChildProcessSpawner.make((command) =>
            hang ? stall : spawner.spawn(command),
          );
          const usage = yield* probeWith({
            version: "1.5.31",
            script: `${writeLoginLog}\nprintf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hung),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              copyFile: (...args) => (hangSetup ? stall : fs.copyFile(...args)),
              readFileString: (...args) => (hangRecovery ? stall : fs.readFileString(...args)),
            }),
          );
          const published = yield* usage.probe;
          expect(published.windows).toHaveLength(3);
          hang = true;
          const read = yield* Effect.forkChild(usage.probe);
          yield* Queue.take(started);
          yield* TestClock.adjust("30 seconds");
          const timeout = yield* Fiber.join(read);
          expect(timeout.acpRetryId).toBeDefined();
          const retained = resolveUsageLimitsAfterProbe({ published, probed: timeout });
          expect(retained?.windows).toEqual(published.windows);
          hangSetup = true;
          for (const probe of [usage.probe, usage.probeViaAcp(timeout.acpRetryId)]) {
            const setup = yield* Effect.forkChild(probe);
            yield* Queue.take(started);
            yield* TestClock.adjust("30 seconds");
            const failed = yield* Fiber.join(setup);
            expect(failed.acpRetryId).toBe(timeout.acpRetryId);
            expect(failed).not.toHaveProperty("retrySkipped", true);
          }
          hangSetup = false;
          const retry = yield* Effect.forkChild(usage.probeViaAcp(timeout.acpRetryId));
          yield* Queue.take(started);
          yield* fs.writeFileString(
            path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            "replacement",
          );
          yield* TestClock.adjust("30 seconds");
          const stale = yield* Fiber.join(retry);
          expect(stale.acpRetryId).toBeUndefined();
          expect(
            resolveUsageLimitsAfterProbe({ published: retained, probed: stale })?.windows,
          ).toEqual([]);

          // A successful CLI read for the new sign-in can supersede the retry before publication.
          hang = false;
          const fresh = yield* usage.probe;
          expect(fresh.checkedAt).not.toBe(published.checkedAt);
          expect(fresh.windows).toHaveLength(3);
          const late = yield* usage.probeViaAcp(timeout.acpRetryId);
          expect(late).toEqual({ ...fresh, cliEmail: "person@x.com", retrySkipped: true });

          hang = true;
          const blocked = yield* Effect.forkChild(usage.probe);
          yield* Queue.take(started);
          hangRecovery = true;
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(started);
          yield* TestClock.adjust("5 seconds");
          const unverified = yield* Fiber.join(blocked);
          expect(unverified.acpRetryId).toBeUndefined();
          expect(
            resolveUsageLimitsAfterProbe({ published: retained, probed: unverified })?.windows,
          ).toEqual([]);
          // Publishing the cleared limits reads the same token again during a health check.
          const email = yield* Effect.forkChild(usage.accountEmail);
          yield* Queue.take(started);
          yield* TestClock.adjust("5 seconds");
          expect(email.pollUnsafe()).toBeDefined();
          expect(yield* Fiber.join(email)).toBeUndefined();
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      "available",
      "absent",
      "withdrawn",
      "credential changed",
      "old version",
      "unknown version",
    ] as const)("uses ACP only on request and when /usage remains advertised (%s)", (command) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const peer = yield* path.fromFileUrl(
          new URL("../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const entries = usageReplay(command === "credential changed" ? "available" : command);
        const status = path.join(yield* fs.makeTempDirectoryScoped(), "status.json");
        const usage = yield* probeWith({
          changeAccountOnLogRead: command === "credential changed",
          version: command === "old version" || command === "unknown version" ? null : "1.5.32",
          script: [
            'if [ "$1" != acp ]; then',
            '  echo "Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location." >&2; exit 1',
            "fi",
            '[ -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] || exit 9',
            `echo acp >> ${shellQuote(status + ".calls")}`,
            'while [ "$#" -gt 0 ] && [ "$1" != "--log-file" ]; do shift; done',
            'if [ "$1" = "--log-file" ]; then',
            writeLoginLog,
            "fi",
            'export T3_ACP_REPLAY_WORKSPACE="$HOME"',
            `export T3_ACP_REPLAY_STATUS_PATH=${shellQuote(status)}`,
            `export T3_ACP_REPLAY_TRANSCRIPT=${Buffer.from(JSON.stringify({ entries })).toString("base64")}`,
            `exec ${shellQuote(process.execPath)} ${shellQuote(peer)}`,
          ].join("\n"),
        });
        const cli = yield* usage.probe;
        expect(yield* fs.exists(status)).toBe(false);
        expect(cli.acpRetryId).toBeDefined();
        expect(cli.unavailable?.message).toBe(
          "Could not read Antigravity limits. Refresh provider status to retry.",
        );
        const result = yield* usage.probeViaAcp(cli.acpRetryId);
        expect(JSON.parse(yield* fs.readFileString(status))).toEqual({
          cursor: entries.length,
          total: entries.length,
        });
        if (command === "old version") {
          expect(result.acpRetryId).toBeUndefined();
          expect(result.unavailable).toMatchObject({
            reason: "unsupported",
            message: expect.stringContaining("1.5.31"),
          });
          return;
        }
        if (command === "credential changed") {
          expect(yield* fs.readFileString(status + ".calls")).toBe("acp\n");
          expect(result.unavailable?.reason).toBe("unsupported");
          expect(result.windows).toEqual([]);
          expect(result.acpRetryId).toBeUndefined();
          expect((yield* usage.probeViaAcp()).windows).toHaveLength(4);
          return;
        }
        if (command !== "available") {
          expect(result.acpRetryId).toBeDefined();
          expect(result.unavailable?.reason).toBe("probeFailed");
          return;
        }
        expect(yield* usage.accountEmail).toBe("person@x.com");
        expect(result.windows).toMatchObject([
          { id: "gemini-5h", usedPercent: 80 },
          { id: "gemini-weekly", usedPercent: 25, resetsAt: "2027-02-01T12:00:00.000Z" },
          { id: "3p-5h", usedPercent: 0 },
          { id: "3p-weekly", usedPercent: 0 },
        ]);
        expect((yield* usage.probe).acpRetryId).toBeDefined();
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        version: "1.5.32",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload despite a sign-in warning on a successful exit",
        script: `echo 'Please sign in' >&2; echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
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
