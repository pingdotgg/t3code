import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { usageLoginAccountKey } from "@t3tools/contracts/providerUsageLimits";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  antigravityUsageOutputToLimits,
  makeAntigravityUsageProbe,
} from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.25 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "",
              window: "weekly",
              remaining_fraction: 0.5576344132423401,
              reset_time: "2026-12-08T18:09:41Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-12-05T18:01:33Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-09T10:00:00Z",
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
};

// Like agy 1.5.25, the fake reads only its own token shape: a sign-in's refresh token with the
// consumer auth method. Anything else, the ACP token copied as is included, asks for sign-in.
// Without the storage switch the real CLI may read the OS keyring instead of this file.
const FAKE_AGY = String.raw`
import fs from "node:fs";
import path from "node:path";

const root = path.dirname(process.argv[1]);
const respond = JSON.parse(fs.readFileSync(path.join(root, "respond.json"), "utf8"));
if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(9);
const tokenPath = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
let signedIn = false;
try {
  const token = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
  signedIn =
    process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "true" &&
    (fs.statSync(tokenPath).mode & 0o077) === 0 &&
    token.auth_method === "consumer" &&
    typeof token.token?.refresh_token === "string" &&
    token.token.refresh_token.length > 0;
} catch {}
fs.appendFileSync(path.join(root, "spawns"), "x");
if (!signedIn && respond.exitCode === 0) {
  process.stderr.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
  process.exit(1);
}
// Like agy 1.5.25, a refresh writes the new access token back beside the refresh token.
if (respond.refreshedExpiry) {
  const stored = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
  stored.token = { ...stored.token, access_token: "access-token", expiry: respond.refreshedExpiry };
  fs.writeFileSync(tokenPath, JSON.stringify(stored));
}
process.stdout.write(respond.stdout ?? "");
process.stderr.write(respond.stderr ?? "");
process.exit(respond.exitCode);
`;

interface Respond {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode: number;
  readonly refreshedExpiry?: string;
}
const SUCCESS: Respond = { stdout: JSON.stringify(USAGE_OUTPUT), exitCode: 0 };
const FAILED = "Could not read Antigravity limits. Refresh provider status to retry.";

const fixture = Effect.fn("AntigravityUsageTest.fixture")(function* (
  options: {
    authMethod?: AntigravityAuthMethod;
    refreshToken?: string;
    userId?: string;
    userInfoStatus?: number;
    respond?: Respond;
    version?: string | null;
    tokenStatus?: number;
    afterUserInfo?: Effect.Effect<void>;
    afterRead?: Effect.Effect<void>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const usageHome = path.join(root, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  yield* fs.makeDirectory(acpDirectory, { recursive: true });
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(path.join(root, "fake-agy.mjs"), FAKE_AGY);
  yield* fs.writeFileString(
    executablePath,
    `#!/bin/sh\nexec '${process.execPath}' '${path.join(root, "fake-agy.mjs")}' "$@"\n`,
  );
  yield* fs.chmod(executablePath, 0o755);
  const respond = (response: Respond) =>
    fs
      .writeFileString(path.join(root, "respond.json"), JSON.stringify(response))
      .pipe(Effect.orDie);
  yield* respond(options.respond ?? SUCCESS);
  const writeTokenRecord = (record: object, file = "acp_token.json") =>
    fs.writeFileString(path.join(acpDirectory, file), JSON.stringify(record)).pipe(Effect.orDie);
  // Runtimes before 1.5.25 store only this ACP token, never `antigravity-oauth-token`.
  const writeToken = (refreshToken: string, file = "acp_token.json") =>
    writeTokenRecord(
      {
        client_id: "client-id",
        client_secret: "client-secret",
        refresh_token: refreshToken,
        token_uri: "https://oauth2.googleapis.com/token",
        scopes: ["openid"],
        project_id: "",
      },
      file,
    );
  if (options.refreshToken !== "") yield* writeToken(options.refreshToken ?? "first-login");
  let ownerRequests = 0;
  const http = HttpClient.make((request) => {
    if (request.url === "https://oauth2.googleapis.com/token") {
      ownerRequests++;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ access_token: "access-token" }, { status: options.tokenStatus ?? 200 }),
        ),
      );
    }
    if (request.url === "https://www.googleapis.com/oauth2/v2/userinfo") {
      expect(request.headers.authorization).toBe("Bearer access-token");
      return (options.afterUserInfo ?? Effect.void).pipe(
        Effect.as(
          HttpClientResponse.fromWeb(
            request,
            options.userId
              ? Response.json({ id: options.userId })
              : Response.json({}, { status: options.userInfoStatus ?? 503 }),
          ),
        ),
      );
    }
    return Effect.die("Unexpected Google request");
  });
  let reads = 0;
  let permits = 0;
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    usageHome,
    runtimeTemp: path.join(root, "runtime-temp"),
    authMethod: options.authMethod ?? "oauth-personal",
    environment: { PATH: "/usr/bin:/bin" },
    // The release runs once the read has finished, before the probe checks the credential again.
    executable: Effect.acquireRelease(
      Effect.sync(() => {
        reads++;
        return {
          executablePath,
          version: options.version === undefined ? "1.5.25" : options.version,
        };
      }),
      () => Effect.suspend(() => options.afterRead ?? Effect.void),
    ),
    withReadPermit: (read) =>
      Effect.sync(() => {
        permits++;
      }).pipe(Effect.andThen(read)),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  return {
    ...usage,
    respond,
    writeToken,
    writeTokenRecord,
    usageHome,
    usageTokenPath,
    ownerRequests: () => ownerRequests,
    reads: () => reads,
    permits: () => permits,
    spawns: fs.readFileString(path.join(root, "spawns")).pipe(
      Effect.map((text) => text.length),
      Effect.orElseSucceed(() => 0),
    ),
  };
});

// The probe hashes refresh tokens, so every probe test needs Node's Digest.
const probeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it("keeps dedicated Gemini family meters distinct from the shared pool", () => {
  const groups = ["Gemini Models", "Gemini 4 Carbon Models", "Gemini Argon"].map((name, index) => ({
    name,
    buckets: [{ id: String(index), window: "weekly", remaining_fraction: 0.5 }],
  }));
  const limits = antigravityUsageOutputToLimits(
    JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }),
    "2026-12-12T00:00:00.000Z",
  );
  expect(limits.windows.map((window) => window.scope)).toEqual([
    "gemini-default",
    "gemini-carbon",
    "gemini-argon",
  ]);
});

// An older runtime lets the owner lookup run without starting the POSIX-only usage fixture.
it.effect("publishes only the resolved Google subject as Antigravity's login key", () =>
  Effect.gen(function* () {
    const options: { version: string; userId?: string } = {
      version: "1.5.21",
      userId: "google-user",
    };
    const usage = yield* fixture(options);
    const driver = ProviderDriverKind.make("antigravity");

    const resolved = yield* usage.probe;
    delete options.userId;
    yield* usage.writeToken("another-sign-in");
    const unresolved = yield* usage.probe;

    expect(resolved.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(resolved.accountKey).toBe(resolved.credentialFingerprint);
    expect(usageLoginAccountKey(driver, resolved)).toBe(resolved.accountKey);
    expect(unresolved.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(unresolved.accountKey).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(probeServices)),
);

// The fake agy is a POSIX shell script.
describe.skipIf(isWindowsHost)("Antigravity usage limits", () => {
  it.effect("reads `agy usage --json` for a fork sign-in that holds only the ACP token", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const usage = yield* fixture({ userId: "google-user" });
      const reading = yield* usage.probe;

      expect(reading.unavailable).toBeUndefined();
      expect(reading.source).toBe("antigravity-acp");
      expect(reading.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(reading.windows).toEqual([
        {
          id: "3p-5h",
          kind: "session",
          scope: "third-party",
          label: "Claude and GPT models · 5-hour",
          usedPercent: 0,
          windowDurationMins: 300,
          observedAt: reading.checkedAt,
        },
        {
          id: "gemini-5h",
          kind: "session",
          scope: "gemini-default",
          label: "Gemini Models · 5-hour",
          usedPercent: 0,
          resetsAt: "2026-12-05T18:01:33.000Z",
          windowDurationMins: 300,
          observedAt: reading.checkedAt,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          scope: "third-party",
          label: "Claude and GPT models · Weekly",
          usedPercent: 100,
          resetsAt: "2026-12-09T10:00:00.000Z",
          windowDurationMins: 10_080,
          observedAt: reading.checkedAt,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          scope: "gemini-default",
          label: "Gemini Models · Weekly",
          usedPercent: expect.closeTo(44.24, 2),
          resetsAt: "2026-12-08T18:09:41.000Z",
          windowDurationMins: 10_080,
          observedAt: reading.checkedAt,
        },
      ]);
      // The converted sign-in stays private to this account's usage home.
      expect(((yield* fs.stat(usage.usageTokenPath)).mode ?? 0) & 0o077).toBe(0);
      expect(usage.permits()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("backs off repeated failures and resets the delay after a successful read", () =>
    Effect.gen(function* () {
      const failure = { stderr: "network unreachable", exitCode: 1 };
      const usage = yield* fixture({ respond: failure });
      expect((yield* usage.probe).unavailable).toEqual({ reason: "probeFailed", message: FAILED });
      for (const [index, minutes] of [2, 5, 15, 15].entries()) {
        yield* TestClock.adjust((minutes * 60 - 1) * 1_000);
        expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
        expect(yield* usage.spawns).toBe(index + 1);
        yield* TestClock.adjust("1 second");
        if (index === 3) yield* usage.respond(SUCCESS);
        yield* usage.probe;
        expect(yield* usage.spawns).toBe(index + 2);
      }
      yield* usage.respond(failure);
      yield* TestClock.adjust("299 seconds");
      expect((yield* usage.probe).windows).toHaveLength(4);
      yield* TestClock.adjust("1 second");
      expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
      yield* usage.respond(SUCCESS);
      yield* TestClock.adjust("2 minutes");
      expect((yield* usage.probe).windows).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("requests a retry at backoff expiry unless another read is already running", () =>
    Effect.gen(function* () {
      const options: { respond: Respond; afterRead?: Effect.Effect<void> } = {
        respond: { exitCode: 1 },
      };
      const usage = yield* fixture(options);
      expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
      yield* TestClock.adjust("2 minutes");
      expect(yield* usage.invalidateFailure).toBe(true);

      expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
      yield* TestClock.adjust("2 minutes");
      yield* usage.respond(SUCCESS);
      let requested: boolean | undefined;
      options.afterRead = usage.invalidateFailure.pipe(
        Effect.map((retry) => {
          requested = retry;
        }),
      );
      expect((yield* usage.probe).windows).toHaveLength(4);
      expect(requested).toBe(false);
      expect(yield* usage.spawns).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect.each(["legacy", "unified"])(
    "keeps a refreshed private token for a %s sign-in",
    (format) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const usage = yield* fixture({
          respond: { ...SUCCESS, refreshedExpiry: "2999-01-01T00:00:00Z" },
        });
        const unified = (refreshToken: string, expiry: string) => ({
          auth_method: "consumer",
          token: {
            refresh_token: refreshToken,
            access_token: "profile",
            token_type: "Bearer",
            expiry,
          },
        });
        if (format === "unified") {
          yield* usage.writeTokenRecord(
            unified("first-login", "1970-01-01T00:00:01Z"),
            "antigravity-oauth-token",
          );
        }
        yield* usage.probe;
        const refreshed = yield* fs.readFileString(usage.usageTokenPath);
        const original = yield* fs.stat(usage.usageTokenPath);
        yield* usage.respond(SUCCESS);
        yield* TestClock.adjust("5 minutes");
        expect((yield* usage.probe).windows).toHaveLength(4);
        expect(yield* fs.readFileString(usage.usageTokenPath)).toBe(refreshed);
        expect((yield* fs.stat(usage.usageTokenPath)).ino).toEqual(original.ino);

        yield* fs.writeFileString(
          usage.usageTokenPath,
          JSON.stringify(unified("wrong-login", "2999-01-01T00:00:00Z")),
        );
        yield* TestClock.adjust("5 minutes");
        yield* usage.probe;
        expect(yield* fs.readFileString(usage.usageTokenPath)).toContain("first-login");
      }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("keeps an unchanged private usage token and replaces a modified copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const usage = yield* fixture();
      yield* usage.probe;
      const original = yield* fs.stat(usage.usageTokenPath);
      yield* TestClock.adjust("5 minutes");
      expect((yield* usage.probe).windows).toHaveLength(4);
      expect(yield* usage.spawns).toBe(2);
      expect((yield* fs.stat(usage.usageTokenPath)).ino).toEqual(original.ino);

      yield* fs.writeFileString(usage.usageTokenPath, "{}");
      yield* TestClock.adjust("5 minutes");
      expect((yield* usage.probe).windows).toHaveLength(4);
      yield* fs.chmod(usage.usageTokenPath, 0o644);
      yield* TestClock.adjust("5 minutes");
      expect((yield* usage.probe).windows).toHaveLength(4);
      expect((yield* fs.stat(usage.usageTokenPath)).mode & 0o777).toBe(0o600);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  // A Google sign-in always has limits, so a reading without them says why. A bare unsupported
  // reading would drop the account from Usage → Limits without a word, as the retired `/usage`
  // command did once the managed runtime stopped advertising it.
  it.effect.each([
    {
      name: "a signed-out profile",
      options: { refreshToken: "" },
      message: "Sign in with Google to see Antigravity limits.",
      spawns: 0,
    },
    {
      name: "a sign-in the CLI rejects",
      options: { respond: { stderr: "Error: Please sign in to view account usage.", exitCode: 1 } },
      message: "Sign in with Google to see Antigravity limits.",
      spawns: 1,
    },
    {
      name: "a runtime older than 1.5.22",
      options: { version: "1.5.21" },
      message: "Update Antigravity to 1.5.22 or newer to see limits.",
      spawns: 0,
    },
    {
      name: "an unversioned runtime without the subcommand",
      options: {
        version: null,
        respond: { stderr: `Error: unexpected argument "usage".`, exitCode: 2 },
      },
      message: "Update Antigravity to 1.5.22 or newer to see limits.",
      spawns: 1,
    },
    {
      name: "a qualified runtime that dropped the subcommand",
      options: { respond: { stderr: `Error: unexpected argument "usage".`, exitCode: 2 } },
      message: "Antigravity 1.5.25 does not report limits through `agy usage`.",
      spawns: 1,
    },
    {
      name: "a business sign-in",
      options: { authMethod: "oauth-business" as const, refreshToken: "" },
      message: "Limits are not available for Antigravity business sign-ins yet.",
      spawns: 0,
    },
  ])("names why $name has no limits", ({ options, message, spawns }) =>
    Effect.gen(function* () {
      const usage = yield* fixture(options);
      if (options.authMethod === "oauth-business") {
        yield* usage.writeToken("business-login", "acp_business_token.json");
      }
      const reading = yield* usage.probe;

      expect(reading.source).toBe("antigravity-acp");
      expect(reading.windows).toEqual([]);
      expect(reading.unavailable).toEqual({ reason: "unsupported", message });
      expect(yield* usage.spawns).toBe(spawns);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("reports an unexpected payload as a failed read", () =>
    Effect.gen(function* () {
      const usage = yield* fixture({
        respond: {
          stdout: `{"status":"SUCCESS","command":{"name":"usage","data":{}}}`,
          exitCode: 0,
        },
      });
      expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
      yield* usage.respond(SUCCESS);
      expect((yield* usage.probe).unavailable?.reason).toBe("probeFailed");
      yield* usage.writeToken("replacement");
      expect((yield* usage.probe).windows).toHaveLength(4);
      expect(yield* usage.spawns).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("leaves API-key sign-ins without limits and without a read", () =>
    Effect.gen(function* () {
      const usage = yield* fixture({ authMethod: "gemini-api-key" });
      expect(yield* usage.probe).toMatchObject({
        source: "antigravity-acp",
        windows: [],
        unavailable: { reason: "unsupported" },
      });
      expect((yield* usage.probe).unavailable?.message).toBeUndefined();
      expect(usage.reads()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("starts a fresh usage home for another credential and on sign-out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const usage = yield* fixture({ userId: "first" });
      yield* usage.probe;
      // The CLI caches the account's project beside its token.
      const cached = path.join(usage.usageHome, ".gemini", "antigravity-cli", "cache.txt");
      yield* fs.writeFileString(cached, "first account");
      yield* usage.writeToken("second-login");
      yield* usage.probe;
      expect(yield* fs.exists(cached)).toBe(false);
      expect(yield* fs.exists(usage.usageTokenPath)).toBe(true);

      yield* usage.clear;
      expect(yield* fs.exists(usage.usageHome)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("attributes the reading to the same Google account across sign-ins", () =>
    Effect.gen(function* () {
      const a = yield* fixture({ userId: "google-user", refreshToken: "machine-a" });
      const lookup: { userId?: string; refreshToken: string } = { refreshToken: "machine-b" };
      const b = yield* fixture(lookup);
      const reading = yield* a.probe;

      expect(reading.windows).toHaveLength(4);
      expect(reading.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      // A refreshed token whose account lookup failed is retried soon, not kept for minutes.
      expect((yield* b.probe).credentialFingerprint).not.toBe(reading.credentialFingerprint);
      lookup.userId = "google-user";
      yield* TestClock.adjust("20 seconds");
      const sameOwner = yield* b.probe;
      expect(sameOwner.credentialFingerprint).toBe(reading.credentialFingerprint);
      expect(sameOwner.accountKey).toBe(reading.credentialFingerprint);
      expect(yield* a.confirmCredentialOwner(reading.credentialFingerprint!)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("retains a known Google owner when the account lookup and the read fail", () =>
    Effect.gen(function* () {
      const options: { userId?: string; tokenStatus?: number } = { userId: "google-user" };
      const usage = yield* fixture(options);
      const owner = (yield* usage.probe).credentialFingerprint!;
      delete options.userId;
      yield* usage.respond({ stderr: "network unreachable", exitCode: 1 });
      yield* TestClock.adjust("6 minutes");

      expect(yield* usage.probe).toMatchObject({
        source: "antigravity-acp",
        windows: [],
        unavailable: { reason: "probeFailed" },
        credentialFingerprint: owner,
        accountKey: owner,
      });
      expect(yield* usage.confirmCredentialOwner(owner)).toBe(true);

      options.tokenStatus = 400;
      yield* TestClock.adjust("6 minutes");
      expect((yield* usage.probe).credentialFingerprint).toBe(owner);
      expect(yield* usage.confirmCredentialOwner(owner)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("reads the new sign-in again when the credential changes during the read", () =>
    Effect.gen(function* () {
      const options: { userId?: string; afterRead?: Effect.Effect<void> } = { userId: "first" };
      const usage = yield* fixture(options);
      const owner = (yield* usage.probe).credentialFingerprint!;
      expect((yield* usage.probe).credentialFingerprint).toBe(owner);
      expect(usage.reads()).toBe(1);
      yield* TestClock.adjust("6 minutes");
      options.afterRead = usage.writeToken("second-login").pipe(
        Effect.andThen(
          Effect.sync(() => {
            options.userId = "second";
            delete options.afterRead;
          }),
        ),
      );

      const current = yield* usage.probe;
      expect(current.windows).toHaveLength(4);
      expect(current.credentialFingerprint).not.toBe(owner);
      expect(yield* usage.confirmCredentialOwner(owner)).toBe(false);
      expect(usage.reads()).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("gives up after a second credential change during the read", () =>
    Effect.gen(function* () {
      let logins = 0;
      const options: { afterRead?: Effect.Effect<void> } = {};
      const usage = yield* fixture(options);
      options.afterRead = Effect.suspend(() => usage.writeToken(`login-${++logins}`));

      const reading = yield* usage.probe;
      expect(reading.unavailable).toEqual({ reason: "probeFailed", message: FAILED });
      expect(reading.credentialFingerprint).toBeUndefined();
      expect(usage.reads()).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("rejects owner confirmation after a sign-in changes during the account lookup", () =>
    Effect.gen(function* () {
      const options: { userId: string; afterUserInfo?: Effect.Effect<void> } = { userId: "first" };
      const usage = yield* fixture(options);
      const expected = (yield* usage.probe).credentialFingerprint!;
      yield* usage.clear;
      options.afterUserInfo = usage.writeToken("different-login");

      expect(yield* usage.confirmCredentialOwner(expected)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("passes a sign-in already in the CLI's format through unchanged", () =>
    Effect.gen(function* () {
      const usage = yield* fixture();
      yield* usage.writeTokenRecord({
        token: { access_token: "", token_type: "Bearer", refresh_token: "cli-login" },
        auth_method: "consumer",
      });
      const reading = yield* usage.probe;

      expect(reading.windows).toHaveLength(4);
      expect(yield* usage.confirmCredentialOwner(reading.credentialFingerprint!)).toBe(false);
      expect(usage.ownerRequests()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("reads a 1.5.25 sign-in from its unified token across access-token refreshes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const usage = yield* fixture({ refreshToken: "" });
      const unified = (accessToken: string) => ({
        token: { access_token: accessToken, token_type: "Bearer", refresh_token: "cli-login" },
        auth_method: "consumer",
      });
      yield* usage.writeTokenRecord(unified("first-access"), "antigravity-oauth-token");
      const first = yield* usage.probe;
      expect(first.windows).toHaveLength(4);
      expect(yield* fs.readFileString(usage.usageTokenPath)).toBe(
        JSON.stringify(unified("first-access")),
      );

      yield* usage.writeTokenRecord(unified("second-access"), "antigravity-oauth-token");
      expect((yield* usage.probe).credentialFingerprint).toBe(first.credentialFingerprint);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect(
    "confirms a 1.5.25 sign-in's Google owner with the access token the CLI refreshed",
    () =>
      Effect.gen(function* () {
        const stale = {
          token: {
            access_token: "stale-access",
            token_type: "Bearer",
            refresh_token: "runtime-login",
            expiry: "1970-01-01T00:00:30Z",
          },
          auth_method: "consumer",
        };
        const refreshed = yield* fixture({
          refreshToken: "",
          userId: "google-user",
          respond: { ...SUCCESS, refreshedExpiry: "2999-01-01T00:00:00Z" },
        });
        yield* refreshed.writeTokenRecord(stale, "antigravity-oauth-token");
        const legacy = yield* fixture({ userId: "google-user", refreshToken: "legacy-login" });
        const owner = (yield* legacy.probe).credentialFingerprint!;

        const reading = yield* refreshed.probe;
        expect(reading.windows).toHaveLength(4);
        expect(reading.credentialFingerprint).toBe(owner);
        expect(yield* refreshed.confirmCredentialOwner(owner)).toBe(true);
        expect(refreshed.ownerRequests()).toBe(0);

        // Without a refresh the runtime's expired access token cannot confirm the owner.
        const unrefreshed = yield* fixture({ refreshToken: "", userId: "google-user" });
        yield* unrefreshed.writeTokenRecord(stale, "antigravity-oauth-token");
        expect((yield* unrefreshed.probe).credentialFingerprint).not.toBe(owner);
        expect(yield* unrefreshed.confirmCredentialOwner(owner)).toBe(false);

        // Google rejecting the runtime's access token is the only sign of a revoked sign-in.
        const revoked = yield* fixture({
          refreshToken: "",
          userInfoStatus: 401,
          respond: { ...SUCCESS, refreshedExpiry: "2999-01-01T00:00:00Z" },
        });
        yield* revoked.writeTokenRecord(stale, "antigravity-oauth-token");
        const fallback = (yield* revoked.probe).credentialFingerprint!;
        expect(yield* revoked.confirmCredentialOwner(fallback)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );

  it.effect("keeps a 1.5.25 owner confirmation no longer than the access token behind it", () =>
    Effect.gen(function* () {
      const usage = yield* fixture({
        refreshToken: "",
        userId: "google-user",
        respond: { ...SUCCESS, refreshedExpiry: "1970-01-01T00:03:00Z" },
      });
      yield* usage.writeTokenRecord(
        {
          token: { access_token: "", token_type: "Bearer", refresh_token: "runtime-login" },
          auth_method: "consumer",
        },
        "antigravity-oauth-token",
      );
      const owner = (yield* usage.probe).credentialFingerprint!;
      expect(yield* usage.confirmCredentialOwner(owner)).toBe(true);

      // Within the five-minute reading, but past the refreshed token's expiry and its margin.
      yield* TestClock.adjust("150 seconds");
      expect(yield* usage.confirmCredentialOwner(owner)).toBe(false);
      expect(yield* usage.spawns).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(probeServices)),
  );
});
