import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import type {
  SourceControlProcessInput,
  SourceControlProcessOutput,
} from "@t3tools/source-control-core/server/SourceControlHost";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as OriginCli from "./OriginCli.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

const { processOutput } = TestSourceControlHost;
const failed = (exitCode: number, stderr: string) =>
  processOutput("", { exitCode: ChildProcessSpawner.ExitCode(exitCode), stderr });

const verbose = (status: string, headers = "") =>
  `> GET /v1/origin/example HTTP/1.1\n> authorization: [redacted]\n>\n< HTTP/1.1 ${status}\n${headers}<\n`;

const answered = (body: unknown) =>
  Effect.succeed(processOutput(JSON.stringify(body), { stderr: verbose("200 OK") }));

const cutOffAnswer = Effect.succeed(
  failed(1, `${verbose("200 OK")}Error: ECONNRESET: The socket was closed.\n`),
);

const SIGNED_IN: Record<string, unknown> = {
  authenticated: true,
  account: { email: "dev@example.test" },
  sessionBinding: "dpop",
};

/** Origin CLI 2026.12.10 with the login it makes by default, whose token is bound to a key. */
const keyBoundOrigin = (
  api: (input: SourceControlProcessInput) => Effect.Effect<SourceControlProcessOutput>,
  status: (renewed: boolean) => Record<string, unknown> = () => SIGNED_IN,
) => {
  // `auth token` renews a lapsed token before it answers.
  let renewed = false;
  return OriginCli.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if ((input.spawnCwd ?? input.cwd) === "/deleted")
              return Effect.fail(
                new VcsProcessSpawnError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  cause: "ENOENT",
                }),
              );
            const [command, subcommand, flag, fields] = input.args;
            if (command === "api") return api(input);
            if (command === "--version") return Effect.succeed(processOutput("2026.12.10"));
            if (subcommand === "token")
              return Effect.sync(() => {
                renewed = true;
                return failed(
                  2,
                  "Error: This login's access token is bound to a DPoP key on this machine and cannot be used as a standalone bearer token.\nUse `origin api` for authenticated Origin API requests, or authenticate with `origin auth login --no-dpop`.",
                );
              });
            if (flag === "--json" && fields !== undefined)
              return Effect.succeed(
                processOutput(
                  JSON.stringify(
                    Object.fromEntries(
                      fields.split(",").map((field) => [field, status(renewed)[field]]),
                    ),
                  ),
                ),
              );
            return Effect.succeed(
              failed(1, "Error: Specify one or more comma-separated fields for `--json`:"),
            );
          },
        },
      }),
    ),
    // Discovery looks for the CLI on the real PATH first.
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, (command) => command)),
  );
};

const read = (path: string) =>
  OriginCli.OriginCli.pipe(
    Effect.flatMap((cli) => cli.api({ cwd: "/repo", operation: "read", path }, Schema.Struct({}))),
  );

describe("a login bound to a key on this machine", () => {
  it.effect("is discovered as signed in, under its namespace", () =>
    Effect.gen(function* () {
      const discovery = yield* OriginSourceControlProvider.makeDiscovery;
      const { auth } = yield* discovery.probe("/repo");
      assert.strictEqual(auth.status, "authenticated");
      assert.deepStrictEqual(auth.account, Option.some("acme"));
    }).pipe(
      Effect.provide(
        keyBoundOrigin(() =>
          answered({ namespaces: [{ namespace: { slug: "acme", type: "user" } }] }),
        ),
      ),
    ),
  );

  it.effect("sends a write through `origin api`", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      const comment = (path: string) =>
        cli.api(
          { cwd: "/repo", operation: "comment", method: "POST", path, body: { body: "Hi" } },
          Schema.Struct({ args: Schema.Array(Schema.String), stdin: Schema.String }),
        );
      assert.deepStrictEqual(yield* comment("/comments"), {
        args: ["api", "--verbose", "-X", "POST", "--input", "-", "/comments"],
        stdin: '{"body":"Hi"}',
      });

      const cutOff = yield* Effect.flip(comment("/cut-off"));
      assert.include(cutOff.detail, "The change may have been made");
      assert.strictEqual(cutOff.cause, "Error: ECONNRESET: The socket was closed.");
    }).pipe(
      Effect.provide(
        keyBoundOrigin(({ args, stdin }) =>
          args.at(-1) === "/cut-off" ? cutOffAnswer : answered({ args, stdin }),
        ),
      ),
    ),
  );

  it.effect("keeps why a request failed", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(read("/missing"));
      assert.strictEqual(missing.reason, "not-found");
      assert.strictEqual(missing.detail, "Origin pull request not found");

      const limited = yield* Effect.flip(read("/limited"));
      assert.strictEqual(limited.reason, "rate-limited");
      assert.strictEqual(limited.retryAt, 30_000);

      const cutOff = yield* Effect.flip(read("/cut-off"));
      assert.strictEqual(cutOff.reason, "failed");
      assert.strictEqual(cutOff.cause, "Error: ECONNRESET: The socket was closed.");

      const resent = yield* Effect.flip(read("/resent-then-cut-off"));
      assert.strictEqual(resent.reason, "failed");

      const notRenewed = yield* Effect.flip(read("/not-renewed"));
      assert.strictEqual(notRenewed.reason, "failed");

      const offline = yield* Effect.flip(read("/offline"));
      assert.strictEqual(offline.detail, "Could not reach Cursor Origin.");
    }).pipe(
      Effect.provide(
        keyBoundOrigin((input) => {
          switch (input.args.at(-1)) {
            case "/missing":
              return Effect.succeed(
                failed(
                  1,
                  `${verbose("404 Not Found")}{"message":"Origin pull request not found"}\nError: origin api: HTTP 404 Not Found\n`,
                ),
              );
            case "/limited":
              // The CLI sleeps until it may retry, so nothing but its stderr reports the refusal.
              return Effect.suspend(() => {
                const text = verbose("429 Too Many Requests", "< retry-after: 30\n");
                for (const part of [text.slice(0, -20), text.slice(-20)])
                  input.onStderrChunk?.(new TextEncoder().encode(part));
                return Effect.never;
              });
            case "/cut-off":
              return cutOffAnswer;
            case "/resent-then-cut-off":
              // A 401 that shows this machine's clock is off makes the CLI sign and send again.
              return Effect.succeed(
                failed(
                  1,
                  `${verbose("401 Unauthorized")}> GET /v1/origin/example HTTP/1.1\n>\nError: ECONNRESET: The socket was closed.\n`,
                ),
              );
            case "/not-renewed":
              return Effect.succeed(
                failed(
                  1,
                  "Error: Origin credentials for origin.cursor.com expired and could not be refreshed. Run `origin auth login` and retry.\n",
                ),
              );
            default:
              return Effect.succeed(
                failed(
                  1,
                  "> GET /v1/origin/offline HTTP/1.1\n>\nError: ECONNREFUSED: Unable to connect.\n",
                ),
              );
          }
        }),
      ),
    ),
  );

  it.effect("is read even when the checkout asking is gone", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      assert.strictEqual(yield* cli.viewer("/deleted"), "dev@example.test");
    }).pipe(Effect.provide(keyBoundOrigin(() => answered({})))),
  );

  it.effect("still names its account once its token has lapsed", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      assert.strictEqual(yield* cli.viewer("/repo"), "dev@example.test");
    }).pipe(
      Effect.provide(
        keyBoundOrigin(
          () => answered({}),
          (renewed) => (renewed ? SIGNED_IN : { ...SIGNED_IN, account: null }),
        ),
      ),
    ),
  );

  it.effect("is signed out once Origin refuses it", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      assert.strictEqual((yield* Effect.flip(cli.viewer("/repo"))).reason, "unauthenticated");
      const discovery = yield* OriginSourceControlProvider.makeDiscovery;
      const { auth } = yield* discovery.probe("/repo");
      assert.strictEqual(auth.status, "unauthenticated");
    }).pipe(
      Effect.provide(
        keyBoundOrigin(
          () =>
            Effect.succeed(
              failed(1, `${verbose("401 Unauthorized")}Error: origin api: HTTP 401 Unauthorized\n`),
            ),
          () => ({ ...SIGNED_IN, account: null }),
        ),
      ),
    ),
  );
});
