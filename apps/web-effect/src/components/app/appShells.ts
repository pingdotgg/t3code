import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { ShellState } from "../../model.ts";
import * as Environments from "../../services/Environments.ts";

import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as T3Server from "../../services/T3Server.ts";
import { mergeShells } from "./appState.ts";

/** Restarts the merge only when the set of environments, or how one is shown, changes. */
const sameEnvironments = (
  a: ReadonlyArray<Environments.EnvironmentEntry>,
  b: ReadonlyArray<Environments.EnvironmentEntry>,
) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.environmentId === b[index]?.environmentId &&
      entry.label === b[index]?.label &&
      entry.primary === b[index]?.primary,
  );

export interface MergedShells {
  /** Every environment's shell in one list; see `mergeShells`. */
  readonly shell: ShellState;
  /** Whether the primary environment's shell has arrived. */
  readonly primaryLive: boolean;
}

/**
 * Every environment's shell, merged as one value. Each shell is client-runtime's shared atom,
 * so restarting the merge when an environment comes or goes re-reads them without a resync.
 */
export const mergedShells: Stream.Stream<
  MergedShells,
  string,
  Environments.Environments | EnvironmentServices.EnvironmentServices | T3Server.T3Server
> = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const primary = yield* T3Server.T3Server;
    return environments.entries.pipe(
      Stream.changesWith(sameEnvironments),
      Stream.switchMap((entries) => {
        const primaryId = entries.find((env) => env.primary)?.environmentId;
        const sources = entries.map((env) =>
          (env.primary
            ? primary.shellStream
            : Stream.unwrap(
                Effect.map(Effect.service(T3Server.T3Server), (server) => server.shellStream),
              ).pipe(
                EnvironmentServices.streamInEnvironment(env.environmentId),
                Stream.catch(() => Stream.empty),
              )
          ).pipe(Stream.map((shell) => [env.environmentId, shell] as const)),
        );
        return Stream.mergeAll(sources, { concurrency: "unbounded" }).pipe(
          Stream.mapAccum(
            (): ReadonlyMap<EnvironmentId, ShellState> => new Map(),
            (shells, [environmentId, shell]) => {
              const next = new Map(shells).set(environmentId, shell);
              const primaryShell = primaryId === undefined ? undefined : next.get(primaryId);
              const value: MergedShells = {
                shell: {
                  ...mergeShells(next, entries),
                  olderSettled: primaryShell?.olderSettled ?? null,
                },
                primaryLive: primaryShell !== undefined,
              };
              return [next, [value]] as const;
            },
          ),
        );
      }),
    );
  }),
);
