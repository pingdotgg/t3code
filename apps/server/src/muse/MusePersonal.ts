// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer needs a Node server factory for Unix sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Compare fixed-length digests in constant time.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ByteSize from "effect/ByteSize";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Tool from "effect/ai/Tool";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { AgentBridgeToolkit } from "../mcp/toolkits/agentBridge/tools.ts";
import * as HostedSite from "./HostedSite.ts";
import { openCompanies } from "./MuseCompanies.ts";
import type { DirectTask } from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import { makeSender } from "./MuseBrowser.ts";

const ConfigJson = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.NonEmptyString,
    host: Schema.String.check(Schema.isPattern(/^[a-z0-9.-]+\.ts\.net:10000$/)),
    keyHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    connector: Schema.String.check(Schema.isPattern(/^T4 Personal [a-f0-9]{8}$/)),
    setupChat: Schema.String.check(
      Schema.isPattern(/^https:\/\/muse\.ai\/thread\/[a-zA-Z0-9_-]+$/),
    ),
    socketDirectory: Schema.NonEmptyString,
  }),
);
const decodeConfig = Schema.decodeEffect(ConfigJson);
const instanceId = ProviderInstanceId.make("museBot");
const reply = AgentBridgeToolkit.tools.t3_bridge_reply;
const decode = Schema.decodeUnknownOption(reply.parametersSchema, { onExcessProperty: "error" });
/** A listener accepts the probe; a dead one refuses it. A timeout or any other error proves nothing, so stay live. */
const probeUnixSocket = (socketPath: string) =>
  Effect.callback<"live" | "stale">((resume) => {
    const socket = NodeNet.createConnection({ path: socketPath });
    const settle = (result: "live" | "stale") => {
      socket.destroy();
      resume(Effect.succeed(result));
    };
    socket.once("connect", () => settle("live"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      settle(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "stale" : "live"),
    );
    return Effect.sync(() => socket.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: "1 second",
      orElse: () => Effect.succeed("live" as const),
    }),
  );

/** A server killed hard leaves its socket file behind; only a socket with no listener may be removed. */
const prepareSocket = Effect.fn("MusePersonal.prepareSocket")(function* (socketPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* fs.lstat(socketPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
    }),
  );
  if (existing === undefined) return;
  if (existing.type !== "Socket")
    return yield* Effect.fail(
      // oxlint-disable-next-line effecttsgo/global-error-in-effect-failure -- Startup stops on this with the message; nothing recovers it.
      new Error(`Refusing to replace ${socketPath}: it exists and is not a Unix socket.`),
    );
  if ((yield* probeUnixSocket(socketPath)) === "live") return;
  yield* fs.remove(socketPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.void : Effect.fail(error),
    }),
  );
});

export const makeExchange = (
  send: (
    id: ThreadId,
    ticket: string,
    text: string,
    attachments: readonly ChatAttachment[],
    authorize: () => Promise<boolean>,
    attachmentThreadId: ThreadId,
    callbacks?: {
      readonly requestApproval?: DirectTask["requestApproval"];
      readonly notice?: DirectTask["notice"];
    },
  ) => Effect.Effect<void, string, Scope.Scope>,
) => {
  const pending = new Map<string, Deferred.Deferred<string>>();
  const request = Effect.fn("MusePersonal.request")(function* (
    id: ThreadId,
    text: string,
    attachments: readonly ChatAttachment[] = [],
    authorize: () => Promise<boolean> = () => Promise.resolve(true),
    attachmentThreadId: ThreadId = id,
    notice?: DirectTask["notice"],
    requestApproval?: DirectTask["requestApproval"],
  ) {
    const ticket = NodeCrypto.randomUUID();
    const answer = yield* Deferred.make<string>();
    pending.set(ticket, answer);
    return yield* send(
      id,
      ticket,
      text,
      attachments,
      authorize,
      attachmentThreadId,
      requestApproval || notice
        ? {
            ...(requestApproval ? { requestApproval } : {}),
            ...(notice ? { notice } : {}),
          }
        : undefined,
    ).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (!notice) return yield* Deferred.await(answer);
          yield* notice("Sent to Muse. Waiting for a reply.", "info");
          const delayed = notice(
            "Still waiting for Muse. Check Muse for an approval before sending again.",
            "warning",
          ).pipe(Effect.delay("90 seconds"), Effect.andThen(Effect.never));
          return yield* Deferred.await(answer).pipe(Effect.raceFirst(delayed));
        }),
      ),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "15 minutes",
        orElse: () =>
          Effect.fail(
            "Muse has not replied. Check Muse for an approval or a completed answer before sending again.",
          ),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(ticket))),
    );
  });
  const accept = (args: unknown) => {
    const parsed = decode(args);
    if (parsed._tag === "None") return false;
    const { agent, threadId, done, text } = parsed.value;
    const answer = pending.get(threadId);
    if (!answer || agent !== instanceId || done !== true || !text.trim() || text.length > 65536)
      return false;
    pending.delete(threadId);
    return Effect.runSync(Deferred.succeed(answer, text));
  };
  return { request, accept };
};

export async function handleMcp(request: Request, accept: (args: unknown) => boolean) {
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = new Server(
    { name: "t4-personal", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: reply.name,
        description: Tool.getDescription(reply),
        inputSchema: advertisedJsonSchema(reply),
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    if (params.task || params.name !== reply.name || !accept(params.arguments))
      throw new McpError(ErrorCode.InvalidParams, "No matching open reply");
    return {
      content: [{ type: "text", text: JSON.stringify({ completed: true, unreadMessages: 0 }) }],
    };
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export const connect = Effect.fn("MusePersonal.connect")(function* (
  file: string,
  attachmentsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* decodeConfig(yield* fs.readFileString(file));
  const send = yield* makeSender({ ...config, directory: path.dirname(file), attachmentsDir });
  const companies = yield* openCompanies(
    path.join(path.dirname(file), "muse-access.json"),
    config.projectId,
  );
  const sites = yield* HostedSite.HostedSite;
  const exchange = makeExchange(send);
  const hash = Buffer.from(config.keyHash, "hex");
  const handle = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const h = request.headers;
    if (
      h.host !== "localhost" ||
      h["x-forwarded-host"] !== config.host ||
      h["x-forwarded-proto"] !== "https" ||
      h.origin !== undefined ||
      h.cookie !== undefined
    )
      return HttpServerResponse.empty({ status: 403 });
    if (
      !h.authorization?.startsWith("Bearer ") ||
      !NodeCrypto.timingSafeEqual(
        hash,
        NodeCrypto.createHash("sha256").update(h.authorization.slice(7)).digest(),
      )
    )
      return HttpServerResponse.empty({
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="t4-personal"' },
      });
    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });
    const web = yield* HttpServerRequest.toWeb(request);
    const response = yield* Effect.tryPromise({
      try: () => handleMcp(web, exchange.accept),
      catch: () => "Invalid MCP request",
    });
    return HttpServerResponse.fromWeb(response).pipe(
      HttpServerResponse.setHeader("cache-control", "no-store"),
    );
  }).pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(512 * 1024)),
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 })),
  );
  yield* fs.makeDirectory(config.socketDirectory, { recursive: true, mode: 0o700 });
  const socketPath = path.join(config.socketDirectory, "pilot.sock");
  yield* prepareSocket(socketPath);
  const socket = NodeHttpServer.layer(NodeHttp.createServer, {
    path: socketPath,
  });
  yield* HttpRouter.serve(HttpRouter.add("*", "/personal/mcp", handle), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provide(socket), Layer.build);
  return {
    instanceId,
    projectId: config.projectId,
    companies,
    request: (id: ThreadId, text: string, task: DirectTask) =>
      companies.run(id, task, (authorize) =>
        HostedSite.prepare(task.projectId, text, authorize, sites.read).pipe(
          Effect.flatMap((delivery) =>
            exchange.request(
              id,
              delivery.text,
              task.attachments,
              delivery.authorize,
              task.attachmentThreadId,
              task.notice,
              task.requestApproval,
            ),
          ),
        ),
      ),
  };
});
