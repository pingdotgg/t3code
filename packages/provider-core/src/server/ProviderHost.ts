import type {
  BackgroundScope,
  ChatAttachment,
  McpServerName,
  McpServerTransport,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderCompatibilityLookup } from "./compatibility.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "t3"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

/**
 * What a provider's MCP server came to: written, already as offered, or left as the user changed
 * or removed it.
 */
export type ProviderMcpServerResult =
  | "added"
  | "updated"
  | "removed"
  | "unchanged"
  | "userChanged"
  | "userRemoved";

/**
 * An environment MCP server a provider offers to every agent session. The host changes only the
 * entry the provider wrote last: once the user edits or removes it, it stays as the user left it.
 */
export interface ProviderMcpServer {
  /** Adds the server with `transport`, or updates the provider's entry, keeping its on/off switch. */
  readonly keep: (
    transport: McpServerTransport,
  ) => Effect.Effect<ProviderMcpServerResult, ServerSettingsError>;
  /**
   * Removes the provider's entry, for when the provider stops offering it. A user's removal is
   * forgotten too, so a later `keep` adds the server again.
   */
  readonly release: Effect.Effect<ProviderMcpServerResult, ServerSettingsError>;
}

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * T3CODE_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: ProviderCompatibilityLookup;
    /** The environment MCP server named `name` that this provider offers to other agents. */
    readonly mcpServer?: (name: McpServerName) => ProviderMcpServer;
  }
>()("@t3tools/provider-core/server/ProviderHost") {}
