/**
 * Environment MCP servers that providers offer to every agent session (`ProviderHost.mcpServer`);
 * context-agent offers its engine's tools this way. The secret store keeps a fingerprint of the
 * transport a provider wrote last. An entry that no longer matches it is the user's, and so is a
 * missing one: the host never writes over the first or brings back the second.
 */
import {
  type McpServerName,
  type McpServerTransport,
  type McpServerVariable,
  ServerSettingsError,
  type ServerSettingsOperation,
} from "@t3tools/contracts";
import type {
  ProviderMcpServer,
  ProviderMcpServerResult,
} from "@t3tools/provider-core/server/ProviderHost";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Where the fingerprint of a provider's entry is kept; a server name is safe in a file name. */
const fingerprintSecretName = (name: McpServerName) => `provider-mcp-server-${name}`;

const comparableVariables = (variables: ReadonlyArray<McpServerVariable>) =>
  variables.map((variable) => [variable.name, variable.value, variable.sensitive]);

/** A transport as written, without the marks the secret store leaves on a stored value. */
const comparableTransport = (transport: McpServerTransport) =>
  transport.type === "stdio"
    ? [transport.type, transport.command, transport.args, comparableVariables(transport.env)]
    : [
        transport.type,
        transport.url,
        comparableVariables(transport.headers),
        transport.oauth?.clientId ?? null,
        transport.oauth?.clientSecret?.value ?? null,
        transport.oauth?.clientSecret?.sensitive ?? null,
      ];

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  // One change at a time, so two checks cannot both find a server missing and both add it.
  const semaphore = yield* Semaphore.make(1);

  const failed =
    (operation: ServerSettingsOperation) => (cause: ServerSecretStore.SecretStoreError) =>
      new ServerSettingsError({ settingsPath: config.settingsPath, operation, cause });

  const fingerprint = (transport: McpServerTransport) =>
    digest
      .digest(Digest.sha256, textEncoder.encode(JSON.stringify(comparableTransport(transport))))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const remember = (name: McpServerName, written: string) =>
    secrets
      .set(fingerprintSecretName(name), textEncoder.encode(written))
      .pipe(Effect.mapError(failed("write-secret")));

  const forget = (name: McpServerName) =>
    secrets.remove(fingerprintSecretName(name)).pipe(Effect.mapError(failed("remove-secret")));

  /** The entry as settings hold it now, and the fingerprint of the one the provider wrote last. */
  const inspect = Effect.fn("ProviderMcpServers.inspect")(function* (name: McpServerName) {
    const settings = yield* serverSettings.getSettings;
    const entry = Object.hasOwn(settings.mcpServers, name) ? settings.mcpServers[name] : undefined;
    const written = yield* secrets
      .get(fingerprintSecretName(name))
      .pipe(
        Effect.map(Option.map((bytes) => textDecoder.decode(bytes))),
        Effect.mapError(failed("read-secret")),
      );
    return { entry, written };
  });

  const keep = Effect.fn("ProviderMcpServers.keep")(function* (
    name: McpServerName,
    transport: McpServerTransport,
  ): Effect.fn.Return<ProviderMcpServerResult, ServerSettingsError> {
    const { entry, written } = yield* inspect(name);
    const offered = yield* fingerprint(transport);
    if (entry === undefined) {
      // The provider wrote one before, so the user removed it.
      if (Option.isSome(written)) return "userRemoved";
      yield* serverSettings.updateSettings({
        mcpServers: { [name]: { enabled: true, transport } },
      });
      yield* remember(name, offered);
      return "added";
    }
    const current = yield* fingerprint(entry.transport);
    if (current === offered) {
      // An entry the user wrote the same way is taken as the provider's. That also mends a
      // fingerprint that failed to save after its entry did.
      if (!Option.contains(written, offered)) yield* remember(name, offered);
      return "unchanged";
    }
    if (!Option.contains(written, current)) return "userChanged";
    yield* serverSettings.updateSettings({
      mcpServers: { [name]: { enabled: entry.enabled, transport } },
    });
    yield* remember(name, offered);
    return "updated";
  });

  const release = Effect.fn("ProviderMcpServers.release")(function* (
    name: McpServerName,
  ): Effect.fn.Return<ProviderMcpServerResult, ServerSettingsError> {
    const { entry, written } = yield* inspect(name);
    const owned =
      entry !== undefined &&
      Option.isSome(written) &&
      written.value === (yield* fingerprint(entry.transport));
    if (owned) yield* serverSettings.updateSettings({ mcpServers: { [name]: null } });
    if (Option.isSome(written)) yield* forget(name);
    return owned ? "removed" : entry === undefined ? "unchanged" : "userChanged";
  });

  return (name: McpServerName): ProviderMcpServer => ({
    keep: (transport) => semaphore.withPermits(1)(keep(name, transport)),
    release: semaphore.withPermits(1)(release(name)),
  });
});
