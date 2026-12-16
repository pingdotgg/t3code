// Tool walls on a linked machine (Bots v2, V2). A thread a linked environment launches here has no caller thread, so
// it would get every MCP server the project has here. `t3_thread_launch_scoped` names the servers it may have: this
// machine works their overrides out from its own settings (`onlyMcpServers`), and refuses a name it doesn't have.
// It is `t3_thread_launch` itself, called in-process with the names set, so every check of that tool applies as is.
import {
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadToolOverrides,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ThreadLaunchTool } from "../mcp/toolkits/project/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { narrowed, onlyMcpServers, refuseLimitedAgent } from "./botTools.ts";

export const SCOPED_LAUNCH_TOOL = "t3_thread_launch_scoped";
const SCOPED_KEY = "scoped:";

// By its binding, not its name: a build renames upstream's `t3_*` tools, never this file (fork/check-start.mjs).
const launchTool = ThreadLaunchTool;

/** What a linked environment sends: `t3_thread_launch`'s arguments, or the scoped tool's around them. */
export const scopedArguments = (
  mcpServers: ReadonlyArray<string> | undefined,
  launch: Record<string, unknown>,
): Record<string, unknown> =>
  mcpServers === undefined ? launch : { launch, toolScope: { mcpServersOnly: mcpServers } };

/**
 * `t3_thread_launch` on this server, called in-process with the caller's own scope: provided by McpHttpServer, the
 * only module that may hold the MCP server.
 */
export class InProcessLaunch extends Context.Service<
  InProcessLaunch,
  {
    readonly call: (
      args: Record<string, unknown>,
    ) => Effect.Effect<McpSchema.CallToolResult, { readonly message: string }>;
  }
>()("t3/fork/launchToolScope/InProcessLaunch") {}

/** The MCP servers a launch running under it may have, by name; none set outside a scoped launch. */
const RequestedMcpServers = Context.Reference<ReadonlyArray<string> | undefined>(
  "t3/fork/launchToolScope/RequestedMcpServers",
  { defaultValue: () => undefined },
);

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * The tools `t3_thread_launch` gives a new thread: its caller's, as upstream's handler did, narrowed under a scoped
 * launch to the named servers, from this machine's settings for the project. A name it doesn't have, or has turned
 * off, refuses the launch rather than being skipped. A `scoped:` key is the scoped launch's own: a plain launch can't
 * claim one ahead of it, which would make that launch's success replay a thread without its walls.
 */
export const toolOverrides = Effect.fn("launchToolScope.toolOverrides")(function* (
  caller: ThreadToolOverrides | undefined,
  projectId: ProjectId,
  agent: { readonly instanceId: string },
  clientRequestId?: string,
) {
  const given = yield* switchesFor(caller, projectId, clientRequestId);
  // A thread behind a wall runs only on an agent that holds it (apps/server/src/fork/botTools.ts).
  yield* refuseLimitedAgent(
    given.toolOverrides,
    agent.instanceId,
    yield* ProviderRegistry.ProviderRegistry.pipe(
      Effect.flatMap((registry) => registry.getProviders),
    ),
    ServerSettings.ServerSettingsService.pipe(Effect.flatMap((service) => service.getSettings)),
  );
  return given;
});

const switchesFor = Effect.fn("launchToolScope.switchesFor")(function* (
  caller: ThreadToolOverrides | undefined,
  projectId: ProjectId,
  clientRequestId: string | undefined,
) {
  const names = yield* RequestedMcpServers;
  if (names === undefined && clientRequestId?.startsWith(SCOPED_KEY))
    return yield* refuse(`A clientRequestId starting "${SCOPED_KEY}" is a scoped launch's own.`);
  if (names === undefined)
    return caller === undefined ? {} : { toolOverrides: caller as ThreadToolOverrides };
  const unavailable = () => refuse("This machine's settings or project can't be read.");
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  const project = yield* Project.ProjectService.pipe(
    Effect.flatMap((projects) => projects.getById(projectId)),
    Effect.mapError(unavailable),
  );
  const effective = Option.isSome(project)
    ? resolveProjectSettings(settings, projectId, project.value).settings
    : settings;
  const missing = names.filter((name) => effective.mcpServers[name]?.enabled !== true);
  if (missing.length > 0)
    return yield* refuse(
      `This machine has no enabled MCP server named ${missing.map((name) => JSON.stringify(name)).join(", ")} for the project, so the thread isn't started.`,
    );
  // The scope only narrows what the caller would have had.
  return { toolOverrides: narrowed(caller, onlyMcpServers(effective, names)) };
});

/**
 * The retry key a scoped launch replays by: its caller's, with the names folded in, so a launch with walls never
 * replays a thread launched without them (or with others) under the same key. A launch with no key replays nothing.
 */
const scopedKey = Effect.fn("launchToolScope.scopedKey")(function* (
  key: string | undefined,
  names: ReadonlyArray<string>,
) {
  if (key === undefined) return {};
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- strings only, as launchCommandId keys them.
  const bytes = new TextEncoder().encode(JSON.stringify([key, [...new Set(names)].toSorted()]));
  const digest = yield* crypto
    .digest(Digest.sha256, bytes)
    .pipe(Effect.mapError(() => refuse("The launch's retry key can't be made.")));
  return { clientRequestId: `${SCOPED_KEY}${Hex.encode(digest)}` };
});

const ScopedLaunchTool = Tool.make(SCOPED_LAUNCH_TOOL, {
  description:
    "`t3_thread_launch`, with the new thread's MCP servers limited to `toolScope.mcpServersOnly`. For a linked environment.",
  parameters: Schema.Struct({
    launch: launchTool.parametersSchema,
    toolScope: Schema.Struct({ mcpServersOnly: Schema.Array(TrimmedNonEmptyString) }),
  }),
  success: launchTool.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InProcessLaunch,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  // A linked environment's workflow calls this; no agent is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ScopedLaunchToolkit = Toolkit.make(ScopedLaunchTool);

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String }),
  ),
);
const decodeLaunched = Schema.decodeUnknownEffect(launchTool.successSchema);

export const layerHandlers = McpToolAccess.toLayer(ScopedLaunchToolkit, {
  // Declared as the launch is: the same refusals and mode caps, again at the launch itself.
  t3_thread_launch_scoped: McpToolAccess.startsThreads(
    (input) => input.launch,
    ({ launch, toolScope }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* refuse("Only a linked environment launches a thread with this tool.");
        // Forwarded on, the names would reach a machine that never checked them.
        if (launch.environmentId !== undefined)
          return yield* refuse(
            "A scoped launch starts its thread on this machine: omit environmentId.",
          );
        const launches = yield* InProcessLaunch;
        // The same tool, with the same caller, decoding, access checks and caps: only the names are added.
        const result = yield* launches
          .call({
            ...launch,
            ...(yield* scopedKey(launch.clientRequestId, toolScope.mcpServersOnly)),
          })
          .pipe(
            Effect.provideService(RequestedMcpServers, toolScope.mcpServersOnly),
            Effect.mapError((error) => refuse(error.message)),
          );
        const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        if (result.isError === true)
          return yield* Option.match(decodeFailure(text), {
            onNone: () => Effect.fail(refuse(text)),
            onSome: (failure) => Effect.fail(new OrchestratorMcpFailure(failure)),
          });
        return yield* decodeLaunched(result.structuredContent).pipe(
          Effect.mapError(() => refuse("The launch answered in a shape this tool doesn't know.")),
        );
      }),
    "stamped",
  ),
});
