/* oxlint-disable effecttsgo/node-builtin-import -- the stand-in `bws` is a real script in a temp folder. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BitwardenAccessToken, BitwardenServerUrl } from "../shared/definition.ts";
import { driver, makeDriver } from "./driver.ts";

const encoder = new TextEncoder();
// Obviously fake: the shape of a machine account access token, none of its values.
const TOKEN = BitwardenAccessToken.make(
  "0.00000000-0000-4000-8000-000000000000.fakefakefakefakefakefakefake00:ZmFrZWZha2VmYWtlZmFrZQ==",
);
const SECRET_ID = "4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e";
const OTHER_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SECRET_VALUE = "fake-secret-value-for-tests";
/** A TOML basic string's value: JSON's escapes, and TOML's \UXXXXXXXX for a character past U+FFFF. */
const tomlValue = (quoted: string): string =>
  JSON.parse(
    quoted.replace(/\\(\\|U([0-9A-Fa-f]{8}))/g, (escape, _pair, wide?: string) =>
      wide === undefined
        ? escape
        : JSON.stringify(String.fromCodePoint(Number.parseInt(wide, 16))).slice(1, -1),
    ),
  ) as string;
const HOST_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/someone",
  OPENAI_API_KEY: "fake-openai-key-for-tests",
  RUST_LOG: "trace",
  TMPDIR: "/tmp/someone",
  LANG: "da_DK.UTF-8",
  LC_ALL: "da_DK.UTF-8",
  SSL_CERT_FILE: "/etc/ssl/cert.pem",
  https_proxy: "http://proxy.example.test:3128",
  NO_PROXY: "localhost",
  SystemRoot: "C:\\Windows",
  BWS_SERVER_URL: "https://attacker.invalid",
  BWS_PROFILE: "other",
  BWS_CONFIG_FILE: "/tmp/other-config",
  BWS_ACCESS_TOKEN: "0.inherited-token-must-not-be-used",
};

const secretJson = (id: string, value: string) =>
  `${JSON.stringify(
    {
      object: "secret",
      id,
      organizationId: "11111111-1111-4111-8111-111111111111",
      projectId: null,
      key: "OPENAI_API_KEY",
      value,
      note: "",
      creationDate: "2026-01-01T00:00:00Z",
      revisionDate: "2026-01-01T00:00:00Z",
    },
    null,
    2,
  )}\n`;

type BwsResult = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
  readonly missing?: boolean;
};

interface Invocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>;
  readonly extendEnv: boolean | undefined;
  /** The config file `bws` was pointed at, as it read when spawned. */
  readonly config: string | undefined;
}

function fakeBws(answer: (args: ReadonlyArray<string>) => BwsResult) {
  const invocations: Array<Invocation> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    NodeFileSystem.layer,
    NodeCrypto.layer,
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          const {
            command: binary,
            args,
            options,
          } = command as unknown as {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly options: {
              readonly env?: Invocation["env"];
              readonly extendEnv?: boolean;
            };
          };
          const configFile = args.includes("--config-file")
            ? args[args.indexOf("--config-file") + 1]
            : undefined;
          invocations.push({
            command: binary,
            args,
            env: options.env ?? {},
            extendEnv: options.extendEnv,
            config: configFile === undefined ? undefined : NodeFS.readFileSync(configFile, "utf8"),
          });
          Deferred.doneUnsafe(spawned, Effect.void);
          const result = answer(args);
          if (result.missing) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                description: "spawn bws ENOENT",
              }),
            );
          }
          const exitCode = result.hang
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode,
              exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode(result.stdout ?? "")),
              stderr: Stream.make(encoder.encode(result.stderr ?? "")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      ),
    ),
  );
  return { layer, invocations, spawned };
}

/** Every log line, with its annotations, as one string each. */
function captureLogs() {
  const lines: Array<string> = [];
  const layer = Logger.layer(
    [
      Logger.make(({ message, fiber }) => {
        lines.push(
          JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }),
        );
      }),
    ],
    { mergeWithExisting: false },
  );
  return { layer, lines };
}

const idOf = (args: ReadonlyArray<string>) => args[args.indexOf("get") + 1];
const configFileOf = (args: ReadonlyArray<string>) => args[args.indexOf("--config-file") + 1] ?? "";
const env = Effect.provideService(HostProcess.Environment, HOST_ENV);

describe("Bitwarden Secrets Manager driver", () => {
  it.effect("reads a secret's value, with the token only in the environment", () => {
    const bws = fakeBws((args) => ({ stdout: secretJson(idOf(args)!, SECRET_VALUE) }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`]), [
        SECRET_VALUE,
      ]);
      assert.strictEqual(bws.invocations.length, 1);
      const [invocation] = bws.invocations;
      assert.strictEqual(invocation?.command, "bws");
      assert.deepStrictEqual(invocation?.args, [
        "secret",
        "get",
        SECRET_ID,
        "--output",
        "json",
        "--config-file",
        configFileOf(invocation?.args ?? []),
        "--profile",
        "secret-provider",
      ]);
      assert.isFalse(JSON.stringify(invocation?.args).includes(TOKEN));
      assert.isTrue(invocation?.extendEnv !== true);
      const token = invocation?.env.BWS_ACCESS_TOKEN;
      assert.isTrue(Redacted.isRedacted(token));
      assert.strictEqual(Redacted.isRedacted(token) ? Redacted.value(token) : token, TOKEN);
    }).pipe(env, Effect.provide(bws.layer));
  });

  it.effect(
    "names the server in a config of its own, Bitwarden's US cloud when none is set",
    () => {
      const bws = fakeBws((args) => ({ stdout: secretJson(idOf(args)!, SECRET_VALUE) }));
      return Effect.gen(function* () {
        yield* driver.read(
          { accessToken: TOKEN, serverUrl: BitwardenServerUrl.make("https://vault.bitwarden.eu") },
          [`bws://${SECRET_ID}`, `bws://${OTHER_ID}`],
        );
        yield* driver.read({ accessToken: TOKEN }, [`bws://${OTHER_ID}`]);
        const [eu, euAgain, us] = bws.invocations;
        assert.isFalse(
          bws.invocations.some((invocation) => invocation.args.includes("--server-url")),
        );
        // One config, and one session state, for every secret a read asks for.
        assert.strictEqual(configFileOf(eu?.args ?? []), configFileOf(euAgain?.args ?? []));
        assert.notStrictEqual(configFileOf(eu?.args ?? []), configFileOf(us?.args ?? []));
        const stateOf = (invocation: Invocation | undefined) =>
          `${NodePath.dirname(configFileOf(invocation?.args ?? []))}/state`;
        // Read back as `bws` reads it: a temporary folder's path can hold what TOML escapes.
        const profileOf = (invocation: Invocation | undefined) => {
          const [header, ...pairs] = (invocation?.config ?? "").split("\n");
          assert.strictEqual(pairs.pop(), "");
          return {
            header,
            ...Object.fromEntries(
              pairs.map((line) => [
                line.split(" = ")[0],
                tomlValue(line.slice(line.indexOf(" = ") + 3)),
              ]),
            ),
          };
        };
        assert.deepStrictEqual(profileOf(eu), {
          header: "[profiles.secret-provider]",
          server_base: "https://vault.bitwarden.eu",
          state_dir: stateOf(eu),
        });
        assert.deepStrictEqual(profileOf(us), {
          header: "[profiles.secret-provider]",
          server_api: "https://api.bitwarden.com",
          server_identity: "https://identity.bitwarden.com",
          state_dir: stateOf(us),
        });
        assert.isFalse(NodeFS.existsSync(configFileOf(us?.args ?? [])));
      }).pipe(env, Effect.provide(bws.layer));
    },
  );

  it.effect(
    "writes a server URL into the config as a TOML string: quotes escaped, a character past U+FFFF as \\U",
    () => {
      const bws = fakeBws((args) => ({ stdout: secretJson(idOf(args)!, SECRET_VALUE) }));
      const serverUrl = 'https://vault.example.test/"x"/\u{1F511}';
      return Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* driver.read(
            { accessToken: TOKEN, serverUrl: BitwardenServerUrl.make(serverUrl) },
            [`bws://${SECRET_ID}`],
          ),
          [SECRET_VALUE],
        );
        const line = bws.invocations[0]?.config
          ?.split("\n")
          .find((one) => one.startsWith("server_base = "));
        assert.strictEqual(line, 'server_base = "https://vault.example.test/\\"x\\"/\\U0001f511"');
        assert.strictEqual(tomlValue(line!.slice("server_base = ".length)), serverUrl);
      }).pipe(env, Effect.provide(bws.layer));
    },
  );

  it.effect("reads nothing, and says why, when the config can't be written", () => {
    const bws = fakeBws((args) => ({ stdout: secretJson(idOf(args)!, SECRET_VALUE) }));
    const logs = captureLogs();
    return Effect.gen(function* () {
      const serverUrl = BitwardenServerUrl.make("https://vault.example.test/\uD800");
      assert.deepStrictEqual(
        yield* driver.read({ accessToken: TOKEN, serverUrl }, [`bws://${SECRET_ID}`]),
        [undefined],
      );
      assert.strictEqual(bws.invocations.length, 0);
      assert.include(logs.lines.join("\n"), "Could not write the private configuration file");
    }).pipe(env, Effect.provide(Layer.merge(bws.layer, logs.layer)));
  });

  it.effect(
    "passes bws only what it needs to run and connect, and of BWS_* only the provider's token",
    () => {
      const bws = fakeBws((args) => ({ stdout: secretJson(idOf(args)!, SECRET_VALUE) }));
      return Effect.gen(function* () {
        yield* driver.read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`]);
        const passed = bws.invocations[0]?.env ?? {};
        assert.deepStrictEqual(Object.keys(passed).toSorted(), [
          "BWS_ACCESS_TOKEN",
          "LANG",
          "LC_ALL",
          "NO_PROXY",
          "PATH",
          "SSL_CERT_FILE",
          "SystemRoot",
          "TMPDIR",
          "https_proxy",
        ]);
        assert.strictEqual(passed.PATH, HOST_ENV.PATH);
        assert.strictEqual(passed.https_proxy, HOST_ENV.https_proxy);
      }).pipe(env, Effect.provide(bws.layer));
    },
  );

  it.effect("reads several secrets one call each, in order, and a failed one as undefined", () => {
    const bws = fakeBws((args) =>
      idOf(args) === OTHER_ID
        ? {
            code: 1,
            stderr:
              'Error: \n   0: Received error message from server: [404 Not Found] {"message":"Resource not found."}\n',
          }
        : { stdout: secretJson(idOf(args)!, SECRET_VALUE) },
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ accessToken: TOKEN }, [
        `bws://${OTHER_ID}`,
        `bws://${SECRET_ID}`,
      ]);
      assert.deepStrictEqual(values, [undefined, SECRET_VALUE]);
      assert.deepStrictEqual(
        bws.invocations.map((invocation) => idOf(invocation.args)),
        [OTHER_ID, SECRET_ID],
      );
    }).pipe(env, Effect.provide(bws.layer));
  });

  it.effect("passes a value on verbatim and reads an empty one as undefined", () => {
    const bws = fakeBws((args) => ({
      stdout: secretJson(idOf(args)!, idOf(args) === SECRET_ID ? " padded\n" : "  "),
    }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* driver.read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`, `bws://${OTHER_ID}`]),
        [" padded\n", undefined],
      );
    }).pipe(env, Effect.provide(bws.layer));
  });

  describe("failures say why, without the token, the secret or what bws printed", () => {
    const failures: ReadonlyArray<{
      readonly name: string;
      readonly result: BwsResult;
      readonly said: string;
    }> = [
      {
        name: "the CLI is missing",
        result: { missing: true },
        said: "bws, the Bitwarden Secrets Manager CLI, is not installed",
      },
      {
        name: "the token is malformed",
        result: {
          code: 1,
          stderr: `Error: \n   0: Access token is not in a valid format: ${TOKEN}\n`,
        },
        said: "not a valid machine account access token",
      },
      {
        name: "the token is rejected",
        result: {
          code: 1,
          stderr: `Error: \n   0: Received error message from server: [400 Bad Request] {"error":"invalid_client"} ${TOKEN}\n`,
        },
        said: "rejected the machine account access token",
      },
      {
        name: "the secret is not found or not shared with the machine account",
        result: {
          code: 1,
          stderr:
            'Error: \n   0: Received error message from server: [404 Not Found] {"message":"Resource not found."}\n',
        },
        said: "no secret with this ID that the machine account can read",
      },
      {
        name: "the machine account may not read it",
        result: {
          code: 1,
          stderr: "Error: \n   0: Received error message from server: [403 Forbidden]\n",
        },
        said: "machine account has no access",
      },
      {
        name: "Bitwarden limits the rate",
        result: {
          code: 1,
          stderr: "Error: \n   0: Received error message from server: [429 Too Many Requests]\n",
        },
        said: "too many requests",
      },
      {
        name: "bws prints something that is not a secret",
        result: { stdout: `not json ${SECRET_VALUE}` },
        said: "unexpected output",
      },
      {
        name: "bws fails some other way",
        result: {
          code: 2,
          stderr: `\u001b[31mError:\u001b[0m something else ${TOKEN} ${SECRET_VALUE}\n`,
        },
        said: "bws failed",
      },
    ];
    it.effect.each(failures)("$name", ({ result, said }) => {
      const bws = fakeBws(() => result);
      const logs = captureLogs();
      return Effect.gen(function* () {
        assert.deepStrictEqual(yield* driver.read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`]), [
          undefined,
        ]);
        const logged = logs.lines.join("\n");
        assert.include(logged, said);
        assert.notInclude(logged, TOKEN);
        assert.notInclude(logged, TOKEN.slice(2, 38));
        assert.notInclude(logged, SECRET_VALUE);
        assert.notInclude(logged, "invalid_client");
      }).pipe(env, Effect.provide(Layer.merge(bws.layer, logs.layer)));
    });
  });

  it.effect("stops at the read timeout and starts no read after it", () => {
    const bws = fakeBws(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`, `bws://${OTHER_ID}`])
        .pipe(Effect.forkChild);
      yield* Deferred.await(bws.spawned);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* Fiber.join(reading), [undefined, undefined]);
      assert.strictEqual(bws.invocations.length, 1);
    }).pipe(env, Effect.provide(bws.layer));
  });

  it.effect("reads nothing for a reference that is not a secret id", () => {
    const bws = fakeBws(() => ({ stdout: secretJson(SECRET_ID, SECRET_VALUE) }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* driver.read({ accessToken: TOKEN }, ["bws://--help", `bws://${SECRET_ID}`]),
        [undefined, SECRET_VALUE],
      );
      assert.strictEqual(bws.invocations.length, 1);
    }).pipe(env, Effect.provide(bws.layer));
  });
});

// A stand-in `bws` on disk, run through the real spawner: what reaches the process is what it saw.
// It picks its server and state as bws does (bitwarden/sdk-sm crates/bws: config.rs, main.rs, state.rs).
const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const token = process.env.BWS_ACCESS_TOKEN ?? "";
const home = process.env.HOME ?? "";
const configFile = option("--config-file") ?? path.join(home, ".config", "bws", "config");
const tomlValue = (quoted) =>
  JSON.parse(
    quoted.replace(/\\\\(\\\\|U([0-9A-Fa-f]{8}))/g, (escape, _pair, wide) =>
      wide === undefined ? escape : JSON.stringify(String.fromCodePoint(parseInt(wide, 16))).slice(1, -1),
    ),
  );
const profiles = {};
let table;
for (const line of (fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "").split("\\n")) {
  const header = /^\\[profiles\\.([A-Za-z0-9_-]+)\\]$/.exec(line.trim());
  const pair = /^([a-z_]+) = (".*")$/.exec(line.trim());
  if (header) table = profiles[header[1]] = {};
  else if (pair && table) table[pair[1]] = tomlValue(pair[2]);
}
const named = option("--profile");
const profile = option("--server-url") !== undefined
  ? { server_base: option("--server-url").replace(/\\/+$/, "") }
  : profiles[named ?? token.split(".")[1]] ?? (named === undefined ? profiles.default : undefined);
if (named !== undefined && profile === undefined) {
  process.stderr.write("Error: \\n   0: The specified profile does not exist\\n");
  process.exit(1);
}
const base = profile?.server_base;
const seen = {
  args,
  tokenMatches: token === ${JSON.stringify(TOKEN)},
  bwsVariables: Object.keys(process.env).filter((name) => name.startsWith("BWS_")).sort(),
  variables: Object.keys(process.env).sort(),
  api: profile?.server_api ?? (base === undefined ? "https://api.bitwarden.com" : base + "/api"),
  identity: profile?.server_identity ?? (base === undefined ? "https://identity.bitwarden.com" : base + "/identity"),
  stateDir: profile?.state_dir ?? path.join(home, ".config", "bws", "state"),
  configFile: option("--config-file") ?? null,
  configMode: option("--config-file") === undefined ? null : fs.statSync(configFile).mode & 0o777,
};
fs.appendFileSync(path.join(__dirname, "seen.jsonl"), JSON.stringify(seen) + "\\n");
if (!seen.tokenMatches) {
  process.stderr.write('Error: \\n   0: Received error message from server: [400 Bad Request] {"error":"invalid_client"}\\n');
  process.exit(1);
}
const id = args[args.indexOf("get") + 1];
if (id !== ${JSON.stringify(SECRET_ID)}) {
  process.stderr.write('Error: \\n   0: Received error message from server: [404 Not Found] {"message":"Resource not found."}\\n');
  process.exit(1);
}
process.stdout.write(${JSON.stringify(secretJson(SECRET_ID, SECRET_VALUE))});
`;

// The server's own bws config, in its home, names other servers for every profile bws would pick.
const HOST_BWS_CONFIG = `[profiles.default]
server_base = "https://bitwarden.attacker.invalid"
state_opt_out = "true"

[profiles.${TOKEN.split(".")[1]}]
server_api = "https://api.attacker.invalid"
server_identity = "https://identity.attacker.invalid"
`;

function standIn() {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bws-stand-in-"));
  const binary = NodePath.join(folder, "bws");
  NodeFS.writeFileSync(binary, STAND_IN, { mode: 0o755 });
  const log = NodePath.join(folder, "seen.jsonl");
  NodeFS.writeFileSync(log, "");
  const home = NodePath.join(folder, "home");
  NodeFS.mkdirSync(NodePath.join(home, ".config", "bws"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, ".config", "bws", "config"), HOST_BWS_CONFIG);
  const hostEnv = { ...process.env, ...HOST_ENV, PATH: process.env.PATH ?? "", HOME: home };
  const seen = () =>
    NodeFS.readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            readonly args: ReadonlyArray<string>;
            readonly tokenMatches: boolean;
            readonly bwsVariables: ReadonlyArray<string>;
            readonly variables: ReadonlyArray<string>;
            readonly api: string;
            readonly identity: string;
            readonly stateDir: string;
            readonly configFile: string | null;
            readonly configMode: number | null;
          },
      );
  return {
    binary,
    home,
    seen,
    provide: Effect.provideService(HostProcess.Environment, hostEnv),
    remove: () => NodeFS.rmSync(folder, { recursive: true, force: true }),
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "Bitwarden Secrets Manager driver with a stand-in bws",
  () => {
    it.live("reads the secret, and bws gets the token from its environment alone", () => {
      const bws = standIn();
      const logs = captureLogs();
      return Effect.gen(function* () {
        const read = makeDriver({ binary: bws.binary }).read;
        assert.deepStrictEqual(
          yield* read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`, `bws://${OTHER_ID}`]),
          [SECRET_VALUE, undefined],
        );
        const seen = bws.seen();
        assert.deepStrictEqual(
          seen.map((one) => one.args.slice(0, 5)),
          [
            ["secret", "get", SECRET_ID, "--output", "json"],
            ["secret", "get", OTHER_ID, "--output", "json"],
          ],
        );
        assert.isTrue(seen.every((one) => one.tokenMatches));
        assert.deepStrictEqual(seen[0]?.bwsVariables, ["BWS_ACCESS_TOKEN"]);
        // Another provider's key, and the home whose bws config it no longer reads, stay out.
        const variables = seen[0]?.variables ?? [];
        assert.include(variables, "PATH");
        assert.notInclude(variables, "OPENAI_API_KEY");
        assert.notInclude(variables, "HOME");
        assert.include(
          logs.lines.join("\n"),
          "no secret with this ID that the machine account can read",
        );
        assert.notInclude(logs.lines.join("\n"), TOKEN);
      }).pipe(
        bws.provide,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, logs.layer)),
        Effect.ensuring(Effect.sync(bws.remove)),
      );
    });

    it.live(
      "connects where the provider says, whatever a bws config in the server's home says",
      () => {
        const bws = standIn();
        return Effect.gen(function* () {
          const read = makeDriver({ binary: bws.binary }).read;
          const eu = BitwardenServerUrl.make("https://vault.bitwarden.eu");
          assert.deepStrictEqual(yield* read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`]), [
            SECRET_VALUE,
          ]);
          assert.deepStrictEqual(
            yield* read({ accessToken: TOKEN, serverUrl: eu }, [`bws://${SECRET_ID}`]),
            [SECRET_VALUE],
          );
          const seen = bws.seen();
          assert.deepStrictEqual(
            seen.map(({ api, identity }) => ({ api, identity })),
            [
              { api: "https://api.bitwarden.com", identity: "https://identity.bitwarden.com" },
              {
                api: "https://vault.bitwarden.eu/api",
                identity: "https://vault.bitwarden.eu/identity",
              },
            ],
          );
          for (const one of seen) {
            // Its session state stays out of the server's home, in a folder only this read uses.
            assert.isFalse(one.stateDir.startsWith(bws.home));
            assert.strictEqual(one.configMode, 0o600);
            assert.isTrue(
              one.configFile !== null && one.stateDir.startsWith(NodePath.dirname(one.configFile)),
            );
            assert.isFalse(NodeFS.existsSync(one.configFile ?? ""));
          }
        }).pipe(
          bws.provide,
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Effect.ensuring(Effect.sync(bws.remove)),
        );
      },
    );

    it.live(
      "connects to a self-hosted address with quotes and a character past U+FFFF as written",
      () => {
        const bws = standIn();
        const serverUrl = 'https://vault.example.test/"x"/\u{1F511}';
        return Effect.gen(function* () {
          const read = makeDriver({ binary: bws.binary }).read;
          assert.deepStrictEqual(
            yield* read({ accessToken: TOKEN, serverUrl: BitwardenServerUrl.make(serverUrl) }, [
              `bws://${SECRET_ID}`,
            ]),
            [SECRET_VALUE],
          );
          assert.deepStrictEqual(
            bws.seen().map(({ api }) => api),
            [`${serverUrl}/api`],
          );
        }).pipe(
          bws.provide,
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Effect.ensuring(Effect.sync(bws.remove)),
        );
      },
    );

    it.live("reads a rejected token as undefined and says so", () => {
      const bws = standIn();
      const logs = captureLogs();
      const wrong = BitwardenAccessToken.make(
        "0.00000000-0000-4000-8000-000000000001.wrongwrongwrongwrongwrongwrong0:ZmFrZWZha2VmYWtlZmFrZQ==",
      );
      return Effect.gen(function* () {
        const read = makeDriver({ binary: bws.binary }).read;
        assert.deepStrictEqual(yield* read({ accessToken: wrong }, [`bws://${SECRET_ID}`]), [
          undefined,
        ]);
        const logged = logs.lines.join("\n");
        assert.include(logged, "rejected the machine account access token");
        assert.notInclude(logged, wrong);
      }).pipe(
        bws.provide,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, logs.layer)),
        Effect.ensuring(Effect.sync(bws.remove)),
      );
    });

    it.live("reads nothing, and says bws is missing, when there is no bws", () => {
      const bws = standIn();
      const logs = captureLogs();
      return Effect.gen(function* () {
        const read = makeDriver({
          binary: NodePath.join(NodePath.dirname(bws.binary), "absent", "bws"),
        }).read;
        assert.deepStrictEqual(yield* read({ accessToken: TOKEN }, [`bws://${SECRET_ID}`]), [
          undefined,
        ]);
        assert.include(
          logs.lines.join("\n"),
          "bws, the Bitwarden Secrets Manager CLI, is not installed",
        );
        assert.deepStrictEqual(bws.seen(), []);
      }).pipe(
        bws.provide,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, logs.layer)),
        Effect.ensuring(Effect.sync(bws.remove)),
      );
    });
  },
);
