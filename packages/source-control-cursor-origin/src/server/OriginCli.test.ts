import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type {
  SourceControlProcessInput,
  SourceControlProcessOutput,
} from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as OriginCli from "./OriginCli.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

const failed = (exitCode: number, stderr: string) =>
  TestSourceControlHost.processOutput("", {
    exitCode: ChildProcessSpawner.ExitCode(exitCode),
    stderr,
  });

const REQUEST = "> GET /v1/origin/example HTTP/1.1\n> authorization: [redacted]\n>\n";

const answered = (body: unknown) =>
  TestSourceControlHost.processOutput(JSON.stringify(body), {
    stderr: `${REQUEST}< HTTP/1.1 200 OK\n< content-type: application/json\n<\n`,
  });

/** The CLI prints a refused request's body after its headers and leaves stdout empty. */
const refused = (status: string, body: unknown, headers = "") =>
  failed(
    1,
    `${REQUEST}< HTTP/1.1 ${status}\n${headers}<\n${JSON.stringify(body)}\nError: origin api: HTTP ${status}\n`,
  );

const STATUS: Record<string, unknown> = {
  authenticated: true,
  tokenValid: true,
  account: { email: "dev@example.test" },
  sessionBinding: "dpop",
};

/** Origin CLI 2026.12.10 with the login it makes by default, whose token is bound to a key. */
const keyBoundOrigin = (api: (input: SourceControlProcessInput) => SourceControlProcessOutput) =>
  OriginCli.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            const [command, subcommand, flag, fields] = input.args;
            if (command === "api") return Effect.succeed(api(input));
            if (command === "--version")
              return Effect.succeed(TestSourceControlHost.processOutput("2026.12.10"));
            if (subcommand === "token")
              return Effect.succeed(
                failed(
                  2,
                  "Error: This login's access token is bound to a DPoP key on this machine and cannot be used as a standalone bearer token.\nUse `origin api` for authenticated Origin API requests, or authenticate with `origin auth login --no-dpop`.",
                ),
              );
            if (flag === "--json" && fields !== undefined)
              return Effect.succeed(
                TestSourceControlHost.processOutput(
                  JSON.stringify(
                    Object.fromEntries(fields.split(",").map((field) => [field, STATUS[field]])),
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

  it.effect("sends a write's body through `origin api`", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      const echoed = yield* cli.api(
        {
          cwd: "/repo",
          operation: "comment",
          method: "POST",
          path: "/v1/origin/repos/acme/web/pulls/7/comments",
          body: { body: "Looks good" },
        },
        Schema.Unknown,
      );
      assert.deepStrictEqual(echoed, {
        args: ["-X", "POST", "--input", "-", "/v1/origin/repos/acme/web/pulls/7/comments"],
        sent: '{"body":"Looks good"}',
      });
    }).pipe(
      Effect.provide(
        keyBoundOrigin((input) => answered({ args: input.args.slice(2), sent: input.stdin })),
      ),
    ),
  );

  it.effect("keeps why Origin refused a request", () =>
    Effect.gen(function* () {
      const cli = yield* OriginCli.OriginCli;
      const read = (path: string) =>
        Effect.flip(cli.api({ cwd: "/repo", operation: "read", path }, Schema.Struct({})));

      const missing = yield* read("/missing");
      assert.strictEqual(missing.reason, "not-found");
      assert.strictEqual(missing.detail, "Origin pull request not found");

      const limited = yield* read("/limited");
      assert.strictEqual(limited.reason, "rate-limited");
      assert.strictEqual(limited.retryAt, 30_000);

      const offline = yield* read("/offline");
      assert.strictEqual(offline.reason, "failed");
      assert.strictEqual(offline.detail, "ECONNREFUSED: Unable to connect.");
    }).pipe(
      Effect.provide(
        keyBoundOrigin(({ args }) => {
          switch (args.at(-1)) {
            case "/missing":
              return refused("404 Not Found", { message: "Origin pull request not found" });
            case "/limited":
              return refused("429 Too Many Requests", {}, "< retry-after: 30\n");
            default:
              return failed(1, `${REQUEST}Error: ECONNREFUSED: Unable to connect.\n`);
          }
        }),
      ),
    ),
  );
});
