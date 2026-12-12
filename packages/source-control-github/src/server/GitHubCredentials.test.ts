import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  DEFAULT_SERVER_SETTINGS,
  VcsProcessSpawnError,
  SecretProviderId,
  SecretProviderKind,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const TOKEN_VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

const ENTERPRISE_TOKEN_VARIABLES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

const hostSettings = (
  hosts: Record<string, { readonly account?: string; readonly enabled?: boolean }>,
) =>
  Object.fromEntries(
    Object.entries(hosts).map(([host, choice]) => [host, { enabled: true, ...choice }]),
  );

function harness(
  hosts: Record<string, { readonly account?: string; readonly enabled?: boolean }> = {},
  signedOut: ReadonlyArray<string> = [],
  tokens: Record<string, string> = {},
  activeLogin: string | null = "personal",
  runOverride?: SourceControlHost.SourceControlHost["Service"]["process"]["run"] | true,
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    calls.push(input.args);
    if (runOverride === true && input.args[0] === "auth")
      return Effect.fail(
        new VcsProcessTimeoutError({
          operation: input.operation,
          command: "gh",
          cwd: "/",
          timeoutMs: 10_000,
        }),
      );
    if (typeof runOverride === "function") return runOverride(input);
    return Effect.sync(() => {
      if (input.args[0] === "config") {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: activeLogin === null ? "" : `${activeLogin}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      const user = input.args[input.args.indexOf("--user") + 1];
      if (input.args.includes("--user") && user !== undefined && signedOut.includes(user)) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      // gh hands the enterprise variables to every host but github.com.
      const fromEnterpriseEnv = input.args.includes("github.com")
        ? undefined
        : ENTERPRISE_TOKEN_VARIABLES.map(
            (name) =>
              (input.env !== undefined && name in input.env ? input.env : process.env)[name],
          ).find(Boolean);
      if (fromEnterpriseEnv !== undefined) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: `${fromEnterpriseEnv}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        // The active login's token is the one gh hands over when no login is named.
        stdout:
          !input.args.includes("--user") || user === activeLogin
            ? "active-token\n"
            : `token-for-${user}\n`,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    });
  };
  const layer = GitHubCredentials.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { github: { hosts: hostSettings(hosts), tokens } },
        }),
        process: { run },
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
      ),
    ),
  );
  return { layer, calls };
}

const spawnNotFound = (module: "ChildProcess" | "FileSystem") =>
  new VcsProcessSpawnError({
    operation: "GitHubCredentials.get",
    command: "gh",
    cwd: "/repo",
    cause: PlatformError.systemError({
      _tag: "NotFound",
      module,
      method: module === "ChildProcess" ? "spawn" : "stat",
      ...(module === "FileSystem" ? { pathOrDescriptor: "/repo" } : {}),
    }),
  });

describe("GitHubCredentials", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("reports a missing gh executable only for a child-process not-found", () => {
    const { layer, calls } = harness({}, [], {}, "personal", () =>
      Effect.fail(spawnNotFound("ChildProcess")),
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("GitHubCliMissingError");
      expect(calls).toEqual([
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not cache a missing working directory as a missing gh executable", () => {
    let attempts = 0;
    const { layer, calls } = harness({}, [], {}, "personal", (input) =>
      input.args[0] === "auth" && ++attempts === 1
        ? Effect.fail(spawnNotFound("FileSystem"))
        : Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: input.args[0] === "config" ? "personal\n" : "active-token\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const first = yield* Effect.flip(credentials.get("github.com"));
      expect(first._tag).toBe("GitHubCliFailedError");
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("active-token");
      expect(attempts).toBe(2);
      expect(calls.filter((args) => args[0] === "auth")).toEqual([
        ["auth", "token", "--hostname", "github.com", "--user", "personal"],
        ["auth", "token", "--hostname", "github.com", "--user", "personal"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets an environment token win over a pinned account, as gh does", () => {
    vi.stubEnv("GH_TOKEN", "from-env");
    const { layer, calls } = harness({ "github.com": { account: "work" } });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("from-env");
      expect(credential.source).toBe("env");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks up a changed account on the next request without a restart", () => {
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("active-token");
      // gh names its active login, so an error can say whose token was refused.
      expect(active.account).toBe("personal");
      expect(GitHubCredentials.credentialAccessHint(active)).toContain(
        "the gh account personal for github.com",
      );

      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { account: "work", enabled: true } } },
        },
      });
      const picked = yield* credentials.get("github.com");
      expect(Redacted.value(picked.token)).toBe("token-for-work");
      expect(picked.account).toBe("work");
      const hint = GitHubCredentials.credentialAccessHint(picked);
      expect(hint).toContain("the gh account work for github.com");
      expect(hint).not.toContain(Redacted.value(picked.token));

      yield* settings.update({
        sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
      });
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubHostDisabledError",
      );

      yield* settings.update({ sourceControlHosts: { github: { hosts: {} } } });
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("active-token");
      expect(calls).toHaveLength(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to the active login when the pinned one is no longer signed in", () => {
    const { layer, calls } = harness({ "github.com": { account: "gone" } }, ["gone"]);
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("active-token");
      // The active login served the token, so the pinned one must not be reported as used.
      expect(credential.account).toBe("personal");
      expect(calls).toEqual([
        ["auth", "token", "--hostname", "github.com", "--user", "gone"],
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com", "--user", "personal"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["active-token", "ghp_0123456789abcdefghijklmnopqrstuvwxyz"])(
    "hands over the token without a name when gh answers %s for its active login",
    (answer) => {
      const { layer } = harness({}, [], {}, answer);
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const credential = yield* credentials.get("github.com");
        expect(credential.account).toBeUndefined();
        expect(GitHubCredentials.credentialAccessHint(credential)).toContain(
          "the active gh account for github.com",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("remembers a gh that timed out, so the next readers do not each wait on it", () => {
    const { layer, calls } = harness({}, [], {}, "personal", true);
    const tokenRuns = () => calls.filter((args) => args[0] === "auth").length;
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (let i = 0; i < 3; i++) {
        const error = yield* Effect.flip(credentials.get("github.com"));
        expect(error._tag).toBe("GitHubCliTimeoutError");
      }
      expect(tokenRuns()).toBe(1);

      yield* TestClock.adjust("10 seconds");
      yield* Effect.flip(credentials.get("github.com"));
      expect(tokenRuns()).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses a token saved in Settings before GH_TOKEN and gh", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness({}, [], { "github.com": "saved-token" });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("saved-token");
      expect(credential.source).toBe("settings");

      // A reference left in place by getWithSecrets is one its secret provider could not read.
      yield* settings.update({
        secretProviders: {
          [SecretProviderId.make("vault")]: {
            kind: SecretProviderKind.make("one_password"),
            label: "Work vault",
            config: {},
          },
        },
        sourceControlHosts: {
          github: {
            tokens: {
              "github.com": { provider: SecretProviderId.make("vault"), reference: "gh#token" },
            },
          },
        },
      });
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("SettingsSecretUnresolvedError");
      expect(error.message).toContain('"Work vault"');
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(ENTERPRISE_TOKEN_VARIABLES)(
    "keeps %s away from a host other than GH_HOST",
    (name) => {
      vi.stubEnv("GH_HOST", "ghe.corp.example");
      vi.stubEnv(name, "enterprise-secret");
      const { layer } = harness();
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const other = yield* credentials.get("git.other.example");
        expect(Redacted.value(other.token)).toBe("active-token");
        const own = yield* credentials.get("ghe.corp.example");
        expect(Redacted.value(own.token)).toBe("enterprise-secret");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("never hands a token to a host that is not a plain hostname", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (const host of ["evil.com#.ghe.com", "evil.com/.ghe.com", "user@x.ghe.com"]) {
        expect(GitHubCredentials.environmentToken(host, { GH_TOKEN: "env-token" })).toBeNull();
        expect((yield* Effect.flip(credentials.get(host)))._tag).toBe("GitHubNotSignedInError");
      }
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
