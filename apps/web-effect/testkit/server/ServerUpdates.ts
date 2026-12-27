import {
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerNpmRelease,
  ServerSelfUpdateError,
} from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** What this server's npm registry publishes, by dist-tag. */
export interface ServerUpdatesOptions {
  /** The release each dist-tag names; none unless set. */
  readonly npmReleases?: Readonly<Record<string, ServerNpmRelease>>;
}

/**
 * The server's own updates: its registry's releases, and a self-update that restarts the process
 * at the target version, which the lifecycle stream reports ready as the new process does.
 */
export const install = (ctx: ServerContext, options: ServerUpdatesOptions = {}) => {
  const { host } = ctx;
  let releases = options.npmReleases ?? {};
  let sequence = 0;
  let failing: { readonly reason: string; readonly refuse: boolean } | null = null;
  const lifecycle = subscription(host, WS_METHODS.subscribeServerLifecycle);
  const releaseReads = answer(
    host,
    WS_METHODS.serverGetNpmRelease,
    ({ spec }) => releases[spec] ?? null,
  );
  const updates = answer(host, WS_METHODS.serverUpdateServer, (input) => {
    const failure = failing;
    if (failure !== null) {
      failing = null;
      if (failure.refuse) {
        const refusedUpdates = [
          ...(host.serverConfig.refusedUpdates ?? []),
          { targetVersion: input.targetVersion, reason: failure.reason },
        ];
        host.serverConfig = { ...host.serverConfig, refusedUpdates };
        host.pushServerConfig({
          version: 1,
          type: "discoveryUpdated",
          payload: { refusedUpdates },
        });
      }
      return Effect.fail(new ServerSelfUpdateError({ reason: failure.reason }));
    }
    return Effect.map(DateTime.now, (now) => {
      const environment = {
        ...host.serverConfig.environment,
        serverVersion: input.targetVersion,
        ...(input.targetDatabaseMigration === undefined
          ? {}
          : { databaseMigration: input.targetDatabaseMigration }),
      };
      host.serverConfig = { ...host.serverConfig, environment };
      lifecycle.push([
        {
          version: 1,
          sequence: ++sequence,
          type: "ready",
          payload: { at: DateTime.formatIso(now), environment },
        },
      ]);
      return { targetVersion: input.targetVersion, method: "respawn" as const };
    });
  });
  return {
    releaseReads,
    updates,
    /** The server reports how its migration of the previous version's threads is going. */
    reportLegacyThreadMigration: (payload: ServerLifecycleLegacyThreadMigrationPayload) =>
      lifecycle.push([
        { version: 1, sequence: ++sequence, type: "legacyThreadMigration", payload },
      ]),
    /**
     * The next update fails with `reason`. With `refuse`, the server also refuses that release until
     * it restarts, as one whose launcher is too old does.
     */
    failNextUpdate: (reason: string, options: { readonly refuse?: boolean } = {}) => {
      failing = { reason, refuse: options.refuse === true };
    },
    /** The registry publishes `release` under `spec`, as a new build lands. */
    publish: (spec: string, release: ServerNpmRelease) => {
      releases = { ...releases, [spec]: release };
    },
  };
};

export type FakeServerUpdates = ReturnType<typeof install>;
