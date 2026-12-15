import { BUILD_EXTENSION } from "@t3tools/contracts";
import { registerServerExtension } from "@t3tools/extension/server";
import { extensionToolPrefix, type ExtensionContracts } from "@t3tools/extension-api";
import type {
  ExtensionStoreFailure,
  ExtensionTool,
  RegisterServerExtension,
} from "@t3tools/extension-api/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";

type RpcHandler = (payload: never, options: never) => unknown;

/**
 * The build's extension as the server runs it (docs/internals/18_extension-slot.md). Startup runs
 * its registration once; a registration that fails leaves the extension off and the server up.
 */
export class ServerExtensionHost extends Context.Service<
  ServerExtensionHost,
  {
    /** The extension's id while it runs; None without one or after its registration failed. */
    readonly activeId: Option.Option<string>;
    /** A handler for every extension RPC tag; those of an inactive extension fail. */
    readonly rpcHandlers: Readonly<Record<string, RpcHandler>>;
    readonly tools: ReadonlyArray<ExtensionTool>;
  }
>()("t3/extensions/ServerExtensionHost") {}

const NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,64}$/u;

const storeFailure = (message: string): ExtensionStoreFailure => ({
  _tag: "ExtensionStoreFailure",
  message,
});

const checkName = (kind: string, name: string) =>
  NAME_PATTERN.test(name)
    ? Effect.void
    : Effect.fail(storeFailure(`${kind} name "${name}" must be 1-64 of [A-Za-z0-9._-].`));

const SettingsFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettingsFile = Schema.decodeUnknownOption(SettingsFile);
const encodeSettingsFile = Schema.encodeEffect(SettingsFile);

const unavailable = (contracts: ExtensionContracts | null, id: string) => {
  const handlers: Record<string, RpcHandler> = {};
  for (const [tag, rpc] of contracts?.rpcs.requests ?? []) {
    const message = `The ${id} extension is not running on this server.`;
    handlers[tag] = RpcSchema.isStreamSchema(
      (rpc as unknown as { readonly successSchema: Schema.Top }).successSchema,
    )
      ? () => Stream.die(new Error(message))
      : () => Effect.die(new Error(message));
  }
  return handlers;
};

/** No extension. */
export const none = ServerExtensionHost.of({ activeId: Option.none(), rpcHandlers: {}, tools: [] });

/** Runs `register` for `contracts` with this server's services. Exported for tests. */
export const make = Effect.fnUntraced(function* (
  contracts: ExtensionContracts | null,
  register: RegisterServerExtension,
) {
  if (contracts === null) return none;
  const id = contracts.id;
  const http = yield* SignedHttpClient.SignedHttpClient;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const settingsPath = path.join(config.stateDir, "extensions", `${id}.settings.json`);
  const initial = yield* fs.readFileString(settingsPath).pipe(
    Effect.map((text) => Option.getOrElse(decodeSettingsFile(text), () => ({}))),
    Effect.orElseSucceed(() => ({})),
  );
  const stored = yield* Ref.make<Readonly<Record<string, unknown>>>(initial);
  const writeSettings = Effect.fn("ServerExtensionHost.writeSettings")(
    function* (next: Readonly<Record<string, unknown>>) {
      yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
      const temporary = `${settingsPath}.${process.pid}.tmp`;
      yield* fs.writeFileString(temporary, `${yield* encodeSettingsFile(next)}\n`);
      yield* fs.rename(temporary, settingsPath);
      yield* Ref.set(stored, next);
    },
    Effect.mapError(() => storeFailure("The extension's settings could not be saved.")),
  );

  const secretName = (name: string) => `extension-${id}-${name}`;
  const fromSecretStore = <A>(effect: Effect.Effect<A, ServerSecretStore.SecretStoreError>) =>
    Effect.mapError(effect, () => storeFailure("The secret store failed."));

  let installed: Record<string, RpcHandler> | undefined;
  const tools: Array<ExtensionTool> = [];
  let registering = true;
  const toolPrefix = extensionToolPrefix(id);

  // A registration may fail with anything; the exit below records it whatever it is.
  const run = register as (
    ctx: Parameters<RegisterServerExtension>[0],
  ) => Effect.Effect<void, never, Scope.Scope>;
  const exit = yield* run({
    extensionId: id,
    environmentId,
    http,
    secrets: {
      get: (name) =>
        checkName("Secret", name).pipe(
          Effect.andThen(fromSecretStore(secretStore.get(secretName(name)))),
        ),
      set: (name, value) =>
        checkName("Secret", name).pipe(
          Effect.andThen(fromSecretStore(secretStore.set(secretName(name), value))),
        ),
      remove: (name) =>
        checkName("Secret", name).pipe(
          Effect.andThen(fromSecretStore(secretStore.remove(secretName(name)))),
        ),
    },
    settings: {
      get: (key, schema) =>
        Ref.get(stored).pipe(
          Effect.map((all) =>
            Object.hasOwn(all, key) ? Schema.decodeUnknownOption(schema)(all[key]) : Option.none(),
          ),
        ),
      set: (key, schema, value) =>
        checkName("Setting", key).pipe(
          Effect.andThen(
            Schema.encodeEffect(schema)(value).pipe(
              Effect.mapError(() => storeFailure(`Setting "${key}" did not encode.`)),
            ),
          ),
          Effect.flatMap((encoded) =>
            Ref.get(stored).pipe(
              Effect.flatMap((all) => writeSettings({ ...all, [key]: encoded })),
            ),
          ),
        ),
      remove: (key) =>
        Ref.get(stored).pipe(
          Effect.flatMap((all) => {
            if (!Object.hasOwn(all, key)) return Effect.void;
            const { [key]: _removed, ...rest } = all;
            return writeSettings(rest);
          }),
        ),
    },
    handle: (handlers) =>
      Effect.sync(() => {
        installed = handlers as unknown as Record<string, RpcHandler>;
      }),
    addAgentTool: (tool) =>
      Effect.sync(() => {
        if (registering) tools.push(tool as ExtensionTool);
      }),
  }).pipe(Effect.exit);
  registering = false;

  const problems: Array<string> = [];
  if (exit._tag === "Failure") problems.push(`registration failed: ${Cause.pretty(exit.cause)}`);
  if (installed === undefined) problems.push("ctx.handle was never called");
  for (const tag of contracts.rpcs.requests.keys()) {
    if (installed !== undefined && typeof installed[tag] !== "function") {
      problems.push(`no handler for ${tag}`);
    }
  }
  const toolNames = new Set<string>();
  for (const tool of tools) {
    if (!tool.name.startsWith(toolPrefix) || !TOOL_NAME_PATTERN.test(tool.name)) {
      problems.push(`tool "${tool.name}" must be named "${toolPrefix}<name>" in [a-z0-9_]`);
    }
    if (toolNames.has(tool.name)) problems.push(`tool "${tool.name}" is added twice`);
    toolNames.add(tool.name);
  }
  if (problems.length > 0 || installed === undefined) {
    yield* Effect.logError("the build's extension is disabled", { extension: id, problems });
    return ServerExtensionHost.of({
      activeId: Option.none(),
      rpcHandlers: unavailable(contracts, id),
      tools: [],
    });
  }
  yield* Effect.logInfo("the build's extension is running", { extension: id, tools: tools.length });
  return ServerExtensionHost.of({ activeId: Option.some(id), rpcHandlers: installed, tools });
});

/** The build's extension: `@t3tools/extension/*` as the bundler resolved it. */
export const layer = Layer.effect(
  ServerExtensionHost,
  make(BUILD_EXTENSION, registerServerExtension as RegisterServerExtension),
);

/** The build's extension with the signed client over this server's binding. */
export const layerLive = <R>(
  credential: Layer.Layer<SignedHttpClient.SignedHttpCredential, never, R>,
) => layer.pipe(Layer.provide(SignedHttpClient.layerLive.pipe(Layer.provide(credential))));
