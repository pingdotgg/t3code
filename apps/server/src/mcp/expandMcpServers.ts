import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";

/**
 * Expands servers' `${NAME}` references as agents' sessions do. One whose variable isn't set keeps
 * its references. Without a `spawner`, the login shell isn't asked for the variables missing here.
 */
export const expandMcpServers = (
  spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
) =>
  Effect.fn("expandMcpServers")(function* (servers: ReadonlyArray<ResolvedMcpServer>) {
    const names = environmentReferenceNames(servers);
    if (names.length === 0) return servers;
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.orElseSucceed(() => ({})),
          );
    const lookup = (name: string) => environment[name] ?? shell[name];
    // One at a time, so each result lines up with its input even when names repeat.
    return servers.map(
      (server) => expandEnvironmentReferences([server], lookup).servers[0] ?? server,
    );
  });
