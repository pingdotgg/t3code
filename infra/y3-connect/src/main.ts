import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, PortSchema } from "@t3tools/contracts";
import { parseY3ConnectPublicBaseUrl, Y3ConnectHostToken } from "@t3tools/contracts/y3Connect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { configuredRoutes, forceGatewayWeb, selectBindingRoute, webDistDir } from "./config.ts";
import {
  openConnector,
  parseConnectorOrigin,
  Y3_CONNECT_PROXY_SECRET_ENV,
} from "@t3tools/shared/y3ConnectConnector";
import * as HostBindings from "./HostBindings.ts";
import { makeGateway } from "./http.ts";

const layerBindings = HostBindings.layer.pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const filename = yield* Config.String("Y3_CONNECT_DB").pipe(
          Config.withDefault("y3-connect.sqlite"),
        );
        return NodeSqliteClient.layer({ filename, readerWorker: false });
      }),
    ),
  ),
);

class ListenFailed extends Schema.TaggedError<ListenFailed, { readonly brand: unique symbol }>()(
  "ListenFailed",
  { port: Schema.Number, cause: Schema.Defect() },
) {}

class ConnectFailed extends Schema.TaggedError<ConnectFailed, { readonly brand: unique symbol }>()(
  "ConnectFailed",
  {
    reason: Schema.Literals([
      "invalid_origin",
      "invalid_token",
      "invalid_public_base_url",
      "disconnected",
    ]),
  },
) {}

const isHostToken = Schema.is(Y3ConnectHostToken);

const serve = Effect.fn("Y3Connect.serve")(
  function* () {
    const host = yield* Config.String("Y3_CONNECT_LISTEN_HOST").pipe(
      Config.withDefault("127.0.0.1"),
    );
    const port = yield* Config.Port("Y3_CONNECT_PORT").pipe(Config.withDefault(17890));
    const publicRoutes = yield* configuredRoutes;
    const dist = yield* webDistDir;
    const gateway = yield* makeGateway({
      routes: publicRoutes,
      forceGatewayWeb: yield* forceGatewayWeb,
      ...(Option.isSome(dist) ? { webDistDir: dist.value } : {}),
    });
    yield* Effect.callback<void, ListenFailed>((resume) => {
      const onError = (cause: Error) => resume(Effect.fail(new ListenFailed({ port, cause })));
      gateway.server.once("error", onError);
      gateway.server.listen(port, host, () => resume(Effect.void));
      return Effect.sync(() => gateway.server.off("error", onError));
    });
    yield* Console.log(`Listening on ${host}:${port}`);
    return yield* Effect.never;
  },
  Effect.scoped,
  Effect.provide(layerBindings),
);

const connect = Effect.fn("Y3Connect.connect")(function* (input: {
  server: string;
  localPort: number;
  publicBaseUrl: Option.Option<string>;
}) {
  const serverOrigin = parseConnectorOrigin(input.server);
  if (!serverOrigin) return yield* new ConnectFailed({ reason: "invalid_origin" });
  const hostToken = Redacted.value(yield* Config.Redacted("Y3_CONNECT_HOST_TOKEN"));
  if (!isHostToken(hostToken)) return yield* new ConnectFailed({ reason: "invalid_token" });
  const secret = yield* Config.Redacted(Y3_CONNECT_PROXY_SECRET_ENV).pipe(Config.option);
  const address = Option.isSome(input.publicBaseUrl)
    ? input.publicBaseUrl
    : yield* Config.String("Y3_CONNECT_PUBLIC_BASE_URL").pipe(Config.option);
  const expected = parseY3ConnectPublicBaseUrl(
    Option.getOrElse(address, () => serverOrigin.origin),
  );
  if (Option.isSome(address) && !expected) {
    return yield* new ConnectFailed({ reason: "invalid_public_base_url" });
  }
  return yield* Effect.callback<never, ConnectFailed>((resume) => {
    const socket = openConnector({
      serverOrigin,
      hostToken,
      localPort: input.localPort,
      ...(expected ? { expectedPublicBaseUrl: expected.baseUrl } : {}),
      ...(Option.isSome(secret) ? { proxySecret: Redacted.value(secret.value) } : {}),
    });
    const disconnected = () => resume(Effect.fail(new ConnectFailed({ reason: "disconnected" })));
    socket.on("error", disconnected);
    socket.once("close", disconnected);
    return Effect.sync(() => socket.terminate());
  });
});

const command = Command.make("y3-connect").pipe(
  Command.withSubcommands([
    Command.make("serve", {}, serve),
    Command.make(
      "connect",
      {
        server: Flag.String("server"),
        publicBaseUrl: Flag.String("public-base-url").pipe(Flag.optional),
        localPort: Flag.Int("local-port").pipe(Flag.withSchema(PortSchema)),
      },
      connect,
    ),
    Command.make(
      "binding-code",
      { route: Flag.String("route").pipe(Flag.optional) },
      Effect.fn("Y3Connect.printBindingCode")(function* ({ route }) {
        const binding = yield* selectBindingRoute(
          yield* configuredRoutes,
          Option.getOrUndefined(route),
        );
        const bindings = yield* HostBindings.HostBindings;
        yield* Console.log(yield* bindings.issueCode(binding));
      }, Effect.provide(layerBindings)),
    ),
    Command.make(
      "revoke-host",
      { environmentId: Argument.String("environment-id").pipe(Argument.withSchema(EnvironmentId)) },
      Effect.fn("Y3Connect.revokeHostCommand")(function* ({ environmentId }) {
        const bindings = yield* HostBindings.HostBindings;
        yield* bindings.revokeHost(environmentId);
      }, Effect.provide(layerBindings)),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
