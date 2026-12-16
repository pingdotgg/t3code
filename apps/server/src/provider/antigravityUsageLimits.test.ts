import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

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

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const writeLoginLog = `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`;

const makeFixture = Effect.fn("AntigravityUsageTest.makeFixture")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly unified?: boolean;
  readonly tokenContent?: string;
  readonly authMethod?: "oauth-personal" | "oauth-business";
  readonly platform?: NodeJS.Platform;
  readonly hasKeychainCredential?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const userHome = path.join(root, "home");
  const userKeychainsDir = path.join(userHome, "Library", "Keychains");
  yield* fs.makeDirectory(userKeychainsDir, { recursive: true });
  const profileDirectory = path.join(root, "profile");
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(tokenPath, input.tokenContent ?? "instance-token");
  }
  if (input.unified) {
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(`${tokenPath}-unified-session`, "");
    yield* fs.writeFileString(
      `${tokenPath}-unified`,
      JSON.stringify({ id_token_email: "active@example.com" }),
    );
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: input.authMethod ?? "oauth-personal",
    environment: { HOME: userHome, PATH: "/usr/bin:/bin" },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.hasKeychainCredential === undefined
      ? {}
      : { hasKeychainCredential: Effect.succeed(input.hasKeychainCredential) }),
  });
  return {
    ...usage,
    fs,
    path,
    profileDirectory,
    tokenPath,
    userKeychainsDir,
    usageKeychainsLink: path.join(profileDirectory, "usage-home", "Library", "Keychains"),
  };
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `[ ! -e "$HOME/Library/Keychains" ] || exit 7`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const { usageLimits: limits, email } = yield* fixture.probe;
        expect(email).toBe("person@x.com");
        expect(yield* fixture.accountEmail).toBe("person@x.com");
        // Neither credential includes an email. Replacing it invalidates the CLI's last address.
        yield* fixture.fs.writeFileString(fixture.tokenPath, "another-token");
        expect(yield* fixture.accountEmail).toBeUndefined();
        expect(limits.unavailable).toBeUndefined();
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
      }).pipe(Effect.scoped),
    );

    it.effect("discards an in-flight reading when an email-less token is replaced", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
          script: [
            'if grep -q instance-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then',
            '  echo replacement > "$(dirname "$0")/profile/antigravity-acp/antigravity-oauth-token"',
            `  printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            "else",
            "  echo 'Please sign in' >&2; exit 1",
            "fi",
          ].join("\n"),
        });
        const { usageLimits } = yield* fixture.probe;
        expect(usageLimits.windows).toEqual([]);
        expect(usageLimits.unavailable?.message).toContain("Sign in");
      }).pipe(Effect.scoped),
    );

    it.effect("uses the active unified sign-in even when the old account is still on disk", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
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
        const { usageLimits } = yield* fixture.probe;
        expect(usageLimits.windows).toHaveLength(3);
        expect(yield* fixture.accountEmail).toBe("active@example.com");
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
        const fixture = yield* makeFixture({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const { usageLimits: limits } = yield* fixture.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Gemini Models · 5-hour"],
          ["gemini-weekly", "Gemini Models · Weekly"],
          ["3p-5h", "Claude and GPT models · 5-hour"],
          ["3p-weekly", "Claude and GPT models · Weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("identifies the account from cli.log, token metadata, and personal project id", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const keychainFixture = yield* makeFixture({
          signedIn: false,
          platform: "darwin",
          hasKeychainCredential: true,
          script: [
            `mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/antigravity-cli/cache"`,
            `printf '%s\\n' 'I1207 22:27:07.077638 1 server_oauth.go:221] applyAuthResult: email=Alice@Example.com, authMethod=consumer, quotaProject=' > "$HOME/.gemini/antigravity-cli/log/cli-20261207.log"`,
            `ln -sf "log/cli-20261207.log" "$HOME/.gemini/antigravity-cli/cli.log"`,
            `printf 'managed-proj-123' > "$HOME/.gemini/antigravity-cli/cache/default_project_id.txt"`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const fromKeychain = yield* keychainFixture.probe;
        expect(fromKeychain.email).toBe("Alice@Example.com");
        expect(fromKeychain.usageLimits.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);

        // A file-backed token reports id_token_email even when cli.log is absent, and matches the same personal project fingerprint.
        const fileFixture = yield* makeFixture({
          tokenContent: JSON.stringify({
            token: { access_token: "token-a" },
            id_token_email: "alice@example.com",
          }),
          script: [
            `mkdir -p "$HOME/.gemini/antigravity-cli/cache"`,
            `printf 'managed-proj-123' > "$HOME/.gemini/antigravity-cli/cache/default_project_id.txt"`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const fromFile = yield* fileFixture.probe;
        expect(fromFile.email).toBe("alice@example.com");
        expect(fromFile.usageLimits.credentialFingerprint).toBe(
          fromKeychain.usageLimits.credentialFingerprint,
        );

        // Enterprise accounts never fingerprint by project id because a GCP project can be shared.
        const enterpriseFixture = yield* makeFixture({
          signedIn: false,
          authMethod: "oauth-business",
          platform: "linux",
          script: [
            `mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/antigravity-cli/cache"`,
            `printf '%s\\n' 'I1207 22:27:07.077647 1 server_oauth.go:226] OAuth: authenticated successfully as bob@corp.example' > "$HOME/.gemini/antigravity-cli/log/cli-20261207.log"`,
            `printf 'shared-corp-proj' > "$HOME/.gemini/antigravity-cli/cache/default_project_id.txt"`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const fromEnterprise = yield* enterpriseFixture.probe;
        expect(fromEnterprise.email).toBe("bob@corp.example");
        expect(fromEnterprise.usageLimits.credentialFingerprint).toBeUndefined();

        // Stale cli.log left in legacy usage-home from an earlier build does not leak into a fresh probe.
        const staleFixture = yield* makeFixture({
          signedIn: false,
          platform: "darwin",
          hasKeychainCredential: true,
          script: `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
        });
        const staleLogDir = staleFixture.path.join(
          staleFixture.profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "log",
        );
        yield* staleFixture.fs.makeDirectory(staleLogDir, { recursive: true });
        yield* staleFixture.fs.writeFileString(
          staleFixture.path.join(staleLogDir, "cli-old.log"),
          "applyAuthResult: email=stale@example.com, authMethod=consumer\n",
        );
        const freshProbe = yield* staleFixture.probe;
        expect(freshProbe.email).toBeUndefined();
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
        name: "a location-ineligible account",
        script:
          "echo 'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.' >&2; exit 1",
        expected: { reason: "probeFailed", message: expect.stringContaining("location") },
      },
      {
        name: "another eligibility failure",
        script:
          "echo 'Error: Eligibility check failed: account verification required.' >&2; exit 1",
        expected: { reason: "probeFailed", message: expect.stringContaining("eligibility") },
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
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
          script,
          ...(version === undefined ? {} : { version }),
        });
        const { usageLimits: limits } = yield* fixture.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect("asks for sign-in without running agy when neither token nor keychain exists", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
          script: "exit 9",
          signedIn: false,
          hasKeychainCredential: false,
        });
        const { usageLimits: limits } = yield* fixture.probe;
        expect(limits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("links Library/Keychains into usage-home when signed in via macOS Keychain", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixture = yield* makeFixture({
          signedIn: false,
          platform: "darwin",
          hasKeychainCredential: true,
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `if [ -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ]; then`,
            `  [ ! -e "$HOME/Library/Keychains" ] || exit 7`,
            `  [ -n "$SSH_CONNECTION" ] || exit 6`,
            `else`,
            `  [ -L "$HOME/Library/Keychains" ] || exit 8`,
            `  [ "$(readlink "$HOME/Library/Keychains")" = "$(dirname "$0")/home/Library/Keychains" ] || exit 4`,
            `  [ -z "$SSH_CONNECTION" ] || exit 5`,
            `fi`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const { usageLimits: limits } = yield* fixture.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
        expect(yield* fixture.fs.exists(fixture.userKeychainsDir)).toBe(true);

        // Once a file token appears, the next probe uses the file without linking Keychains.
        yield* fixture.fs.makeDirectory(fixture.path.dirname(fixture.tokenPath), {
          recursive: true,
        });
        yield* fixture.fs.writeFileString(fixture.tokenPath, "instance-token");
        const { usageLimits: fromFile } = yield* fixture.probe;
        expect(fromFile.unavailable).toBeUndefined();
        expect(yield* fixture.fs.exists(fixture.userKeychainsDir)).toBe(true);

        // Sign-out cleanup removes any legacy copy and keychain link without touching the target.
        yield* fixture.fs.makeDirectory(fixture.path.dirname(fixture.usageKeychainsLink), {
          recursive: true,
        });
        yield* fixture.fs.symlink(fixture.userKeychainsDir, fixture.usageKeychainsLink);
        yield* fixture.clear;
        expect(yield* fixture.fs.exists(fixture.usageKeychainsLink)).toBe(false);
        expect(yield* fixture.fs.exists(fixture.userKeychainsDir)).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "reads oauth-business limits from the OS keyring on non-macOS without file storage",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const fixture = yield* makeFixture({
            signedIn: false,
            authMethod: "oauth-business",
            platform: "linux",
            script: [
              `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
              `[ -z "$SSH_CONNECTION" ] || exit 8`,
              `[ -z "$AGY_ACP_FORCE_FILE_STORAGE" ] || exit 7`,
              `[ ! -e "$HOME/Library/Keychains" ] || exit 6`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
          });
          const { usageLimits: limits } = yield* fixture.probe;
          expect(limits.unavailable).toBeUndefined();
          expect(limits.windows).toHaveLength(3);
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
          environment: { PATH: "/usr/bin:/bin", HOME: profileDirectory },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });
});
