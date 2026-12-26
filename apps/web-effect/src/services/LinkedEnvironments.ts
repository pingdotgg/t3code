import {
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Environments from "./Environments.ts";

/** apps/web's `useLinkedEnvironments`, per environment. */
export class LinkedEnvironments extends Context.Service<
  LinkedEnvironments,
  {
    /**
     * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
     * Its agents can read threads there.
     */
    readonly names: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyMap<EnvironmentId, string>>;
  }
>()("@t3tools/web-effect/services/LinkedEnvironments") {}

const NONE: ReadonlyMap<EnvironmentId, string> = new Map();

const make = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  // apps/web's `peerLinkEnvironment.names` query: it probes nothing, and stays fresh 10 s.
  const links = yield* Cache.makeWith(
    (environmentId: EnvironmentId) =>
      environments.rpc(environmentId).client.pipe(
        Effect.flatMap((client) => client[WS_METHODS.peerLinksNames]({})),
        Effect.map(({ links }) => links),
      ),
    { capacity: 64, timeToLive: (exit) => (Exit.isSuccess(exit) ? "10 seconds" : 0) },
  );
  return LinkedEnvironments.of({
    names: Effect.fn("LinkedEnvironments.names")(function* (environmentId) {
      const config = Option.getOrNull(yield* Stream.runHead(servers.config(environmentId)));
      if (!offersLinkedEnvironments(config)) return NONE;
      // Unread links name no machine, as apps/web's query before it answers.
      const found = yield* Cache.get(links, environmentId).pipe(Effect.orElseSucceed(() => []));
      const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
      return linkedEnvironmentNames({ links: found, environments: entries });
    }),
  });
});

export const layer = Layer.effect(LinkedEnvironments, make);
