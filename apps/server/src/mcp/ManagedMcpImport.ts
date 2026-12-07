import {
  ManagedMcpImportError,
  type ManagedMcpImportResult,
  type ManagedMcpServer,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { NativeMcpServer } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const ID_MAX_LENGTH = 24;

/** A managed id close to the provider's name: letters first, no other characters, unique. */
const managedIdFor = (name: string, taken: ReadonlySet<string>): string => {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const base = (/^[a-zA-Z]/.test(cleaned) ? cleaned : `mcp-${cleaned}`).slice(0, ID_MAX_LENGTH);
  for (let suffix = 2, id = base; ; suffix++) {
    if (!taken.has(id)) return id;
    id = `${base.slice(0, ID_MAX_LENGTH - String(suffix).length - 1)}-${suffix}`;
  }
};

/** Adds a provider's own servers to the managed list, each remembering the registration it replaces. */
export const planManagedMcpImport = (
  existing: ReadonlyArray<ManagedMcpServer>,
  providerInstanceId: ProviderInstanceId,
  native: ReadonlyArray<NativeMcpServer>,
): {
  readonly servers: ReadonlyArray<ManagedMcpServer>;
  readonly result: ManagedMcpImportResult;
} => {
  const taken = new Set(existing.map((server) => server.id));
  const replaced = new Set(
    existing.flatMap((server) =>
      server.source?.providerInstanceId === providerInstanceId ? [server.source.name] : [],
    ),
  );
  const added: Array<ManagedMcpServer> = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const server of native) {
    if ("unsupported" in server) {
      skipped.push({ name: server.name, reason: server.unsupported });
      continue;
    }
    if (replaced.has(server.name)) {
      skipped.push({ name: server.name, reason: "T3 Code already manages this server." });
      continue;
    }
    const id = managedIdFor(server.name, taken);
    taken.add(id);
    added.push({
      id,
      enabled: true,
      transport: server.transport,
      environment: server.environment,
      source: { providerInstanceId, name: server.name },
    });
  }
  return {
    servers: [...existing, ...added],
    result: { imported: added.map((server) => server.id), skipped },
  };
};

export class ManagedMcpImport extends Context.Service<
  ManagedMcpImport,
  {
    readonly importFromProvider: (
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ManagedMcpImportResult, ManagedMcpImportError>;
  }
>()("t3/mcp/ManagedMcpImport") {}

export const layer = Layer.effect(
  ManagedMcpImport,
  Effect.gen(function* () {
    const registry = yield* ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    // Two imports at once would each write the list they read.
    const writes = yield* Semaphore.make(1);
    return {
      importFromProvider: Effect.fn("ManagedMcpImport.importFromProvider")(
        function* (providerInstanceId) {
          const fail = (detail: string) =>
            new ManagedMcpImportError({ providerInstanceId, detail });
          const instance = yield* registry.getInstance(providerInstanceId);
          if (instance === undefined) return yield* fail("This provider is not available.");
          if (instance.nativeMcpServers === undefined) {
            return yield* fail("T3 Code can't replace this provider's MCP servers yet.");
          }
          const native = yield* instance.nativeMcpServers.pipe(
            Effect.mapError((cause) => fail(cause.detail)),
          );
          return yield* writes.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* settings.getSettings;
              const plan = planManagedMcpImport(
                current.managedMcpServers,
                providerInstanceId,
                native,
              );
              if (plan.result.imported.length > 0) {
                yield* settings.updateSettings({ managedMcpServers: plan.servers });
              }
              return plan.result;
            }).pipe(Effect.mapError((cause) => fail(cause.message))),
          );
        },
      ),
    };
  }),
);
