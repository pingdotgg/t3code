import type {
  PluginConfigSchema,
  PluginFailureStage,
  PluginSlotKind,
  PluginStatus,
} from "@t3tools/contracts";
import type { ComponentType } from "react";

export const ALLOWED_PLUGIN_SLOTS = [
  "sidebar",
  "main",
  "config",
] as const satisfies ReadonlyArray<PluginSlotKind>;

const ALLOWED_PLUGIN_SLOT_SET: ReadonlySet<string> = new Set(ALLOWED_PLUGIN_SLOTS);

export function isAllowedPluginSlot(slot: string): slot is PluginSlotKind {
  return ALLOWED_PLUGIN_SLOT_SET.has(slot);
}

export interface PluginSlotProps {
  readonly pluginId: string;
  readonly title: string;
  readonly apiBaseUrl: string;
  readonly fetch: PluginFetch;
  readonly openThread: (threadId: string) => Promise<boolean>;
}

export interface PluginFetchInit {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

/** Calls the plugin's own API through the connected environment; every HTTP status resolves. */
export type PluginFetch = (path: string, init?: PluginFetchInit) => Promise<Response>;

export type PluginSlotComponent = ComponentType<PluginSlotProps>;

export interface PluginClientModule {
  readonly slots?: Partial<Record<PluginSlotKind, PluginSlotComponent>>;
}

export type PluginLoadState = "idle" | "loading" | "loaded" | "rejected" | "error";

export interface LoadedPluginEntry {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly clientUrl?: string;
  readonly activationId?: string;
  readonly slots: ReadonlyArray<PluginSlotKind>;
  readonly declaredSlots: ReadonlyArray<string>;
  readonly status: PluginStatus;
  readonly lastError?: string;
  readonly safeModeStage?: Exclude<PluginFailureStage, "render">;
  readonly configSchema?: PluginConfigSchema;
  readonly loadState: PluginLoadState;
  readonly loadError?: string;
  readonly renderError?: string;
  readonly module?: PluginClientModule;
}

export interface PluginHostErrorRecord {
  readonly pluginId: string;
  readonly stage: "manifest" | "load" | "render";
  readonly message: string;
  readonly timestamp: number;
}

export interface PluginHostSnapshot {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly hostVersion: string | null;
  readonly plugins: ReadonlyArray<LoadedPluginEntry>;
  readonly errors: ReadonlyArray<PluginHostErrorRecord>;
  readonly fetchError: string | null;
}
