import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as WorkspaceMcpClient from "../mcpApps/WorkspaceMcpClient.ts";
import {
  smokeWorkspaceMcp,
  WorkspaceMcpSmokeFailed,
  WorkspaceMcpSmokePhase,
  type WorkspaceMcpSmokeInput,
  type WorkspaceMcpSmokeReport,
} from "../mcpApps/WorkspaceMcpSmoke.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../secrets/secretProviderDefinitions.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { jsonFlag, printJson } from "./thread.ts";

/** The check already printed why it failed; this only sets the exit code. */
class WorkspaceMcpCheckFailedError extends Schema.TaggedError<WorkspaceMcpCheckFailedError>()(
  "WorkspaceMcpCheckFailedError",
  { phase: WorkspaceMcpSmokePhase },
) {
  override readonly [Runtime.errorReported] = false;
}

const envToken = Config.option(Config.Redacted("T3CODE_WORKSPACE_MCP_TOKEN")).pipe(
  Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
);

/** The endpoint and token the server would use, read from this machine's settings and policy. */
const inputFromSettings = Effect.fn("cli.workspaceMcp.inputFromSettings")(function* (
  flags: CliAuthLocationFlags,
  rerun: string,
) {
  // The check only reads: preparing directories would create them and prune pending attachments.
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  const configurationFailed = (what: string) =>
    new WorkspaceMcpSmokeFailed({
      phase: "configuration",
      message: `${what} The check cannot tell which endpoint or token the server uses. Fix: fix the workspaceMcp setting, or pass --url and set T3CODE_WORKSPACE_MCP_TOKEN. Run again: ${rerun}`,
    });
  const endpoint = yield* Effect.gen(function* () {
    const { workspaceMcp, secretProviders } = yield* ServerSettings.readServerSettingsFromDisk;
    const resolver = yield* SecretResolver.make({
      drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
      secretProviders: Effect.succeed(secretProviders),
    });
    return yield* WorkspaceMcpClient.resolveEndpointConfig(resolver, yield* envToken, workspaceMcp);
  }).pipe(
    Effect.mapError((error) => configurationFailed(`${error.message}.`)),
    Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
  return {
    url: endpoint?.mcpUrl ?? "",
    token: Redacted.make(endpoint?.token ?? ""),
    rerun,
  } satisfies Omit<WorkspaceMcpSmokeInput, "expect">;
});

const passLines = (report: WorkspaceMcpSmokeReport) => {
  const slugs = report.apps.map((app) => app.slug).join(", ");
  return [
    `PASS configuration ${report.host}, with a token`,
    `PASS connect MCP session open on ${report.host}`,
    "PASS authorize token accepted",
    `PASS discover ${report.apps.length} apps: ${slugs}`,
    `PASS render ${report.apps.map((app) => `${app.slug} (${app.htmlBytes} bytes)`).join(", ")}`,
    `PASS tools ${report.tools} tools, including call`,
  ];
};

const checkCommand = Command.make("check", {
  ...projectLocationFlags,
  url: Flag.String("url").pipe(
    Flag.withDescription(
      "The Executor URL. Its token comes from T3CODE_WORKSPACE_MCP_TOKEN. Default: the workspaceMcp setting and its token, as the server resolves them.",
    ),
    Flag.optional,
  ),
  expect: Flag.String("expect").pipe(
    Flag.withDescription("An app slug that must be present. Repeat for several."),
    Flag.atLeast(0),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Check that a workspace MCP endpoint serves MCP Apps the way T3 Code loads them. Sends only read-only requests.",
  ),
  Command.withHandler(
    Effect.fn("cli.workspaceMcp.check")(function* (flags) {
      const rerun = [
        "t3 workspace-mcp check",
        ...Option.toArray(flags.baseDir).map((dir) => `--base-dir ${dir}`),
        ...flags.expect.map((slug) => `--expect ${slug}`),
      ].join(" ");
      const report = yield* Effect.gen(function* () {
        const input = Option.isSome(flags.url)
          ? {
              url: flags.url.value,
              token: Option.getOrElse(yield* envToken, () => Redacted.make("")),
            }
          : yield* inputFromSettings(flags, rerun);
        return yield* smokeWorkspaceMcp({ ...input, expect: flags.expect });
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.catchTags({
          WorkspaceMcpSmokeFailed: ({ phase, message }) =>
            (flags.json
              ? printJson({ failed: { phase, message } })
              : Console.log(`FAIL ${phase} ${message}`)
            ).pipe(Effect.andThen(new WorkspaceMcpCheckFailedError({ phase }))),
        }),
      );
      yield* flags.json ? printJson(report) : Console.log(passLines(report).join("\n"));
    }),
  ),
);

export const workspaceMcpCommand = Command.make("workspace-mcp").pipe(
  Command.withDescription("Check the workspace MCP Apps endpoint."),
  Command.withSubcommands([checkCommand]),
);
