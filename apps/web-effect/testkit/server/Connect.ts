import {
  EnvironmentCloudPreferencesRequest,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentHttpInternalServerError } from "@t3tools/contracts/environmentConnectHttp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { endpoints, json, serve, type ServerContext } from "./Context.ts";

const decodePreferences = Schema.decodeUnknownSync(
  Schema.fromJsonString(EnvironmentCloudPreferencesRequest),
);

/** The server's own T3 Connect link. */
export interface ConnectOptions {
  /** Its link as `link-state` reports it; the routes are not served unless set. */
  readonly link?: EnvironmentCloudLinkStateResult;
  /** `link-state` answers 500, as a server whose link can't be read. */
  readonly linkStateFails?: boolean;
}

/** The environment's `/api/connect` routes: its link, unlinking it, and its preferences. */
export const install = (ctx: ServerContext, options: ConnectOptions = {}) => {
  let link = options.link;
  if (link === undefined && options.linkStateFails !== true) {
    return { linkStateReads: [], unlinks: [], preferenceWrites: [], current: () => link };
  }
  const connect = endpoints.connect.endpoints;
  const failed = json(
    EnvironmentHttpInternalServerError,
    new EnvironmentHttpInternalServerError({ message: "The relay config could not be read." }),
    { status: 500 },
  );
  const linkStateReads = serve(ctx, connect.linkState, () =>
    Effect.succeed(options.linkStateFails === true || link === undefined ? failed : link),
  );
  const unlinks = serve(ctx, connect.unlink, () =>
    Effect.sync(() => {
      if (link !== undefined) {
        link = { ...link, linked: false, managedTunnelActive: false, publishAgentActivity: false };
      }
      return { ok: true, endpointRuntimeStatus: null };
    }),
  );
  const preferenceWrites = serve(ctx, connect.preferences, ({ body }) =>
    Effect.sync(() => {
      const request = decodePreferences(body ?? "");
      if (link === undefined) return failed;
      link = { ...link, ...request };
      return link;
    }),
  );
  return { linkStateReads, unlinks, preferenceWrites, current: () => link };
};

export type FakeConnect = ReturnType<typeof install>;
