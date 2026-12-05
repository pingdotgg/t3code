import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";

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

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly token?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      input.token ?? "instance-token",
    );
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin" },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  return yield* usage.probe;
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          script: [
            `[ "$1 $2" = "usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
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
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("merges limits by Google account across instances and environments", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const script = `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`;
        const signIn = (email: string, refreshToken: string) =>
          JSON.stringify({
            token: { access_token: `access-${refreshToken}`, refresh_token: refreshToken },
            auth_method: "personal",
            id_token_email: email,
          });
        const first = yield* probeWith({ script, token: signIn("a@example.com", "one") });
        const second = yield* probeWith({ script, token: signIn(" A@Example.com", "two") });
        const other = yield* probeWith({ script, token: signIn("b@example.com", "one") });
        const unreadable = yield* probeWith({ script });

        expect(first.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(unreadable.credentialFingerprint).toBeUndefined();
        expect(JSON.stringify([first, second, other])).not.toMatch(
          /example\.com|access-|"one"|"two"/,
        );

        const instance = (id: string, usageLimits: ServerProviderUsageLimits): ServerProvider => ({
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          version: "1.5.22",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: usageLimits.checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits,
        });
        const environment = (label: string, providers: ServerProvider[]) =>
          [
            EnvironmentId.make(label),
            { entry: { target: { label } }, serverConfig: { providers } },
          ] as const;
        const accounts = collectLimitAccounts(
          new Map([
            environment("laptop", [
              instance("antigravity", first),
              instance("antigravity_work", other),
              instance("antigravity_isolated", unreadable),
            ]),
            environment("server", [
              instance("antigravity", second),
              instance("antigravity_isolated", unreadable),
            ]),
          ]),
        );

        expect(
          accounts.map((account) => [account.key, account.environments.map((e) => e.label)]),
        ).toEqual([
          ["laptop:antigravity", ["laptop", "server"]],
          ["laptop:antigravity_work", ["laptop"]],
          ["laptop:antigravity_isolated", ["laptop"]],
          ["server:antigravity_isolated", ["server"]],
        ]);
        const [pool] = collectLimitPools(accounts, Date.parse("2026-12-02T12:00:00Z"));
        expect(pool?.windows.map((window) => [window.id, window.members.length])).toEqual([
          ["3p-5h", 4],
          ["gemini-5h", 4],
          ["gemini-weekly", 4],
        ]);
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
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect("asks for sign-in without running agy when the instance has no token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script: "exit 9", signedIn: false });
        expect(limits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }).pipe(Effect.scoped),
    );
  });
});
