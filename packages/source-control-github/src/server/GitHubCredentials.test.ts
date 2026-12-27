import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS, SecretProviderKind } from "@t3tools/contracts/settings";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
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

type HostChoice = {
  readonly account?: string;
  readonly enabled?: boolean;
  readonly owners?: Record<string, string>;
  readonly repositories?: Record<string, string>;
};

const hostSettings = (hosts: Record<string, HostChoice>) =>
  Object.fromEntries(
    Object.entries(hosts).map(([host, choice]) => [host, { enabled: true, ...choice }]),
  );

function harness(
  hosts: Record<string, HostChoice> = {},
  signedOut: ReadonlyArray<string> = [],
  tokens: Record<string, string> = {},
  activeLogin: string | null = "personal",
  tokenFailure?: "timeout" | "--hostname" | "--user",
  loginAtDefaultLookup = activeLogin,
  files: Readonly<Record<string, string>> = {},
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const answer: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      calls.push(input.args);
      if (input.args[0] === "config") {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: activeLogin === null ? "" : `${activeLogin}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      if (tokenFailure && input.args.includes(tokenFailure)) {
        expect(input.allowNonZeroExit).toBe(true);
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: `unknown flag: ${tokenFailure}\n\nUsage:  gh auth <command> [flags]\n`,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      if (!input.args.includes("--user")) activeLogin = loginAtDefaultLookup;
      const user = input.args[input.args.indexOf("--user") + 1];
      if (input.args.includes("--user") && user !== undefined && signedOut.includes(user)) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: "no oauth token found",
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
  const run: typeof answer = (input) =>
    tokenFailure === "timeout" && input.args[0] === "auth"
      ? Effect.sync(() => calls.push(input.args)).pipe(
          Effect.andThen(
            new VcsProcessTimeoutError({
              operation: input.operation,
              command: "gh",
              cwd: "/",
              timeoutMs: 10_000,
            }),
          ),
        )
      : answer(input);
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
    Layer.provide(
      FileSystem.layerNoop({
        readFileString: (filePath) =>
          filePath in files
            ? Effect.succeed(files[filePath]!)
            : Effect.fail({ _tag: "SystemError", reason: "NotFound" } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
      ),
    ),
  );
  return { layer, calls };
}

describe("GitHubCredentials", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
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
      expect(calls.filter((args) => args[0] === "auth")).toEqual([
        ["auth", "token", "--hostname", "github.com"],
      ]);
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
      expect(calls).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resolves repository, owner, host and active credentials in order, skipping stale rules",
    () => {
      const { layer } = harness(
        {
          "github.com": {
            account: "personal",
            owners: { acme: "work", departed: "gone", same: "personal" },
            repositories: { "acme/handbook": "docs", "acme/legacy": "gone" },
          },
          "ghe.example.test": { account: "gone", owners: { acme: "gone" } },
        },
        ["gone"],
        {},
        "me",
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const tokenFor = (host: string, repository: string) =>
          credentials
            .get(host, repository)
            .pipe(Effect.map((credential) => Redacted.value(credential.token)));
        expect(yield* tokenFor("GitHub.com", "Acme/Handbook")).toBe("token-for-docs");
        expect(yield* tokenFor("github.com", "acme/web")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "acme/legacy")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "departed/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "other/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "constructor/repo")).toBe("token-for-personal");
        expect(yield* tokenFor("ghe.example.test", "acme/web")).toBe("active-token");
        // A rule is the reason a login acts, even one naming the host's own login.
        const ruledFor = (repository: string) =>
          credentials.get("github.com", repository).pipe(Effect.map((held) => held.ruled === true));
        expect(yield* ruledFor("acme/web")).toBe(true);
        expect(yield* ruledFor("departed/web")).toBe(false);
        expect(yield* ruledFor("other/web")).toBe(false);
        expect(yield* ruledFor("same/web")).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("recommends updating gh when auth token rejects --hostname", () => {
    const { layer } = harness({}, [], {}, "personal", "--hostname");
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("GitHubCliOutdatedError");
      expect(error.message).toMatch(/update|upgrade/i);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the active login when gh rejects --user for a repository rule", () => {
    const { layer } = harness(
      { "github.com": { repositories: { "acme/web": "work" } } },
      [],
      {},
      "personal",
      "--user",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBe("personal");
      expect(credential.ruled).toBeUndefined();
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
        ["auth", "token", "--hostname", "github.com"],
        ["config", "get", "user", "--host", "github.com"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not attribute a fallback token to a rule if gh switches accounts", () => {
    const { layer } = harness(
      { "github.com": { owners: { acme: "work" } } },
      ["work"],
      {},
      "work",
      undefined,
      "personal",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBeUndefined();
      expect(credential.ruled).toBeUndefined();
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
    const { layer, calls } = harness({}, [], {}, "personal", "timeout");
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

  it.effect("reads local tokens even when another gh login uses a keyring", () => {
    vi.stubEnv("GH_CONFIG_DIR", "/mock-gh-config");
    const hostsYaml = [
      "github.com:",
      "    users:",
      "        personal:",
      "            oauth_token: gho_personal_yaml_token",
      "        keyring: {}",
      "        work:",
      "            oauth_token: gho_work_yaml_token",
      "    git_protocol: https",
      "    user: personal",
      "    oauth_token: gho_active_yaml_token",
      "",
    ].join("\n");
    const { layer, calls } = harness(
      { "github.com": { owners: { acme: "work", private: "keyring", home: "personal" } } },
      [],
      {},
      "personal",
      undefined,
      "personal",
      { "/mock-gh-config/hosts.yml": hostsYaml },
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("gho_active_yaml_token");
      expect(active.account).toBe("personal");
      expect(active.source).toBe("gh");

      const work = yield* credentials.get("github.com", "acme/app");
      expect(Redacted.value(work.token)).toBe("gho_work_yaml_token");
      expect(work.account).toBe("work");
      expect(work.ruled).toBe(true);
      const personal = yield* credentials.get("github.com", "home/app");
      expect(Redacted.value(personal.token)).toBe("gho_personal_yaml_token");
      expect(calls).toEqual([]);
      const keyring = yield* credentials.get("github.com", "private/app");
      expect(Redacted.value(keyring.token)).toBe("token-for-keyring");
      expect(calls).toEqual([["auth", "token", "--hostname", "github.com", "--user", "keyring"]]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails closed to gh on ambiguous hosts.yml comments or malformed quotes", () => {
    vi.stubEnv("GH_CONFIG_DIR", "/mock-gh-config");
    const ambiguous = [
      "github.com:",
      "    users: # multiple accounts",
      "        work:",
      "            oauth_token: gho_wrong_work_token",
      "    user: personal",
      "",
    ].join("\n");
    const { layer, calls } = harness({}, [], {}, "personal", undefined, "personal", {
      "/mock-gh-config/hosts.yml": ambiguous,
    });
    expect(GitHubCredentials.parseGhHostsYaml(ambiguous).size).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        "github.com:\n  users:\n    work: {}\n      oauth_token: nested_after_empty\n",
      ).size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        "github.com:\n    user: personal\n    oauth_token: gho_tok # trailing\n",
      ).size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        'github.com:\n    user: personal\n    oauth_token: "gho_unclosed\n',
      ).size,
    ).toBe(0);
    // Reject nested user mappings, embedded tabs, malformed quoted or flow field names.
    expect(
      GitHubCredentials.parseGhHostsYaml(
        [
          "github.com:",
          "  user: personal",
          "  users:",
          "    personal:",
          "      oauth_token: personal_token",
          "      work:",
          "        oauth_token: work_token",
        ].join("\n"),
      ).size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml("github.com:\n  user: personal\n  oauth_token:\tgho_tab\n")
        .size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        'github.com:\n  "user": personal\n  {oauth_token}: gho_flow\n',
      ).size,
    ).toBe(0);
    // Reject repeated users sections, duplicate empty fields, and duplicate login headers.
    expect(
      GitHubCredentials.parseGhHostsYaml(
        [
          "github.com:",
          "  user: personal",
          "  users:",
          "    personal:",
          "      oauth_token: first_token",
          "  users:",
          "    personal:",
          "      oauth_token: second_token",
        ].join("\n"),
      ).size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        "github.com:\n  user:\n  user: personal\n  oauth_token: gho_tok\n",
      ).size,
    ).toBe(0);
    expect(
      GitHubCredentials.parseGhHostsYaml(
        [
          "github.com:",
          "  user: personal",
          "  users:",
          "    personal:",
          "      git_protocol: https",
          "    personal:",
          "      oauth_token: gho_tok",
        ].join("\n"),
      ).size,
    ).toBe(0);
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("active-token");
      expect(active.account).toBe("personal");
      expect(calls.some((args) => args[0] === "auth")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "drops account attribution if hosts.yml switches active user during keychain lookup",
    () => {
      vi.stubEnv("GH_CONFIG_DIR", "/mock-gh-config");
      let activeUser = "personal";
      const switchingLayer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            settings: DEFAULT_SERVER_SETTINGS,
            process: {
              run: () =>
                Effect.sync(() => {
                  activeUser = "work";
                  return {
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "keychain-token\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }),
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          FileSystem.layerNoop({
            readFileString: () => Effect.sync(() => `github.com:\n    user: ${activeUser}\n`),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const active = yield* credentials.get("github.com");
        expect(Redacted.value(active.token)).toBe("keychain-token");
        expect(active.account).toBeUndefined();
      }).pipe(Effect.provide(switchingLayer));
    },
  );
});
