import {
  PLUGIN_API_ROUTE_PREFIX,
  PluginConfigSchema,
  PluginConfigReadResponse,
  PluginFailureStage,
  type PluginConfigValues,
  type PluginHostAction,
  type PluginRenderFailure,
  type EnvironmentId,
  pluginApiRoutePath,
  pluginConfigEndpointPath,
  pluginHostActionPath,
  PluginStatus,
  type PluginSlotKind,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { HttpClientRequest } from "effect/http";
import { useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { useAccessEnvironment } from "../components/settings/useAccessEnvironment";
import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import {
  openPluginThread,
  type OpenPluginThreadContext,
  type PluginThreadRouteParams,
} from "./openThread";
import { createPluginFetch, fetchPluginText, importPluginModule } from "./pluginHttp";

import {
  ALLOWED_PLUGIN_SLOTS,
  isAllowedPluginSlot,
  type LoadedPluginEntry,
  type PluginClientModule,
  type PluginFetch,
  type PluginHostErrorRecord,
  type PluginHostSnapshot,
  type PluginSlotComponent,
  type PluginSlotProps,
} from "./types";

interface RawPluginDescriptor {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly clientUrl?: string;
  readonly activationId?: string;
  readonly slots: ReadonlyArray<string>;
  readonly status: PluginStatus;
  readonly lastError?: string;
  readonly failureStage?: PluginFailureStage;
  readonly configSchema?: PluginConfigSchema;
}

interface RawPluginsResponse {
  readonly hostVersion: string;
  readonly plugins: ReadonlyArray<RawPluginDescriptor>;
}

const RawPluginDescriptorSchema = Schema.Struct({
  pluginId: Schema.String,
  title: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  clientUrl: Schema.optionalKey(Schema.String),
  activationId: Schema.optionalKey(Schema.String),
  slots: Schema.Array(Schema.String),
  status: PluginStatus,
  lastError: Schema.optionalKey(Schema.String),
  failureStage: Schema.optionalKey(PluginFailureStage),
  configSchema: Schema.optionalKey(PluginConfigSchema),
});

const RawPluginsResponseSchema = Schema.Struct({
  hostVersion: Schema.String,
  plugins: Schema.Array(RawPluginDescriptorSchema),
});

const decodeRawPluginsResponse = Schema.decodeUnknownSync(RawPluginsResponseSchema);

export interface PluginHostOverrides {
  readonly environmentId?: EnvironmentId | null;
  readonly fetchPlugins?: () => Promise<RawPluginsResponse>;
  readonly importModule?: (clientUrl: string) => Promise<unknown>;
  readonly readConfig?: (pluginId: string) => Promise<PluginConfigValues>;
  readonly writeConfig?: (pluginId: string, values: PluginConfigValues) => Promise<void>;
  readonly performAction?: (pluginId: string, action: PluginHostAction) => Promise<void>;
  readonly reportRenderFailure?: (pluginId: string, failure: PluginRenderFailure) => Promise<void>;
  readonly readThreadShell?: OpenPluginThreadContext["readShell"];
}

const INITIAL_SNAPSHOT: PluginHostSnapshot = {
  status: "idle",
  hostVersion: null,
  plugins: [],
  errors: [],
  fetchError: null,
};

let snapshot: PluginHostSnapshot = INITIAL_SNAPSHOT;
let loadGeneration = 0;
let inflightLoad: Promise<void> | null = null;
let overrides: PluginHostOverrides = {};
let hostEnvironmentId: EnvironmentId | null = null;
let hostConnected = false;
let openPluginSettings: (() => void) | undefined;
let navigateToPluginThread: ((params: PluginThreadRouteParams) => Promise<unknown>) | undefined;
const listeners = new Set<() => void>();
const toastedPluginIds = new Set<string>();
const activePluginToastIds = new Set<ReturnType<typeof toastManager.add>>();
const pendingRenderReports = new Map<string, Promise<void>>();

function clearPluginErrorToasts(): void {
  toastedPluginIds.clear();
  for (const toastId of activePluginToastIds) {
    toastManager.close(toastId);
  }
  activePluginToastIds.clear();
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setSnapshot(next: PluginHostSnapshot): void {
  snapshot = next;
  emit();
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return typeof error === "string" && error.trim().length > 0
    ? error
    : // oxlint-disable-next-line t3code/no-untranslated-copy -- technical plugin diagnostic error message
      "Unknown plugin error.";
}

function recordError(
  pluginId: string,
  stage: PluginHostErrorRecord["stage"],
  message: string,
): PluginHostErrorRecord {
  console.error(`[refresh/plugins] (${pluginId}) [${stage}] ${message}`);
  return {
    pluginId,
    stage,
    message,
    timestamp: Date.now(),
  };
}

function unknownSlotMessage(unknownSlots: ReadonlyArray<string>): string {
  const joined = unknownSlots.map((slot) => `"${slot}"`).join(", ");
  // oxlint-disable-next-line t3code/no-untranslated-copy -- technical plugin diagnostic error message
  return `Unknown plugin slot ${joined}. Allowed slots: ${ALLOWED_PLUGIN_SLOTS.join(", ")}.`;
}

function validateClientModule(
  rawModule: unknown,
):
  | { readonly ok: true; readonly module: PluginClientModule }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawModule !== "object" || rawModule === null) {
    return { ok: false, reason: "Plugin client module did not export an object." };
  }
  const candidateSlots = (rawModule as { readonly slots?: unknown }).slots;
  if (candidateSlots === undefined) {
    return { ok: true, module: {} };
  }
  if (
    typeof candidateSlots !== "object" ||
    candidateSlots === null ||
    Array.isArray(candidateSlots)
  ) {
    return { ok: false, reason: 'Plugin client module "slots" export must be an object.' };
  }
  const slotEntries = Object.entries(candidateSlots as Record<string, unknown>);
  const unknownSlots = slotEntries.map(([key]) => key).filter((key) => !isAllowedPluginSlot(key));
  if (unknownSlots.length > 0) {
    return { ok: false, reason: unknownSlotMessage(unknownSlots) };
  }
  const validatedSlots: Partial<Record<PluginSlotKind, PluginSlotComponent>> = {};
  for (const [key, value] of slotEntries) {
    if (value === undefined) continue;
    if (typeof value !== "function") {
      return { ok: false, reason: `Plugin slot "${key}" export must be a function component.` };
    }
    if (isAllowedPluginSlot(key)) {
      validatedSlots[key] = value as PluginSlotComponent;
    }
  }
  return { ok: true, module: { slots: validatedSlots } };
}

function connectedPluginEnvironment() {
  if (hostEnvironmentId === null) throw new Error("No connected plugin environment.");
  return hostEnvironmentId;
}

const pluginFetches = new Map<string, PluginFetch>();

function pluginFetch(pluginId: string): PluginFetch {
  let fetch = pluginFetches.get(pluginId);
  if (fetch === undefined) {
    fetch = (path, init) => createPluginFetch(connectedPluginEnvironment(), pluginId)(path, init);
    pluginFetches.set(pluginId, fetch);
  }
  return fetch;
}

function openHostPluginThread(threadId: string): Promise<boolean> {
  return openPluginThread(threadId, {
    environmentId: overrides.environmentId ?? hostEnvironmentId,
    ...(navigateToPluginThread === undefined ? {} : { navigate: navigateToPluginThread }),
    ...(overrides.readThreadShell === undefined ? {} : { readShell: overrides.readThreadShell }),
    onToast: (toastId) => {
      activePluginToastIds.add(toastId);
    },
  });
}

export function pluginSlotProps(plugin: LoadedPluginEntry): PluginSlotProps {
  return {
    pluginId: plugin.pluginId,
    title: plugin.title,
    apiBaseUrl: pluginApiRoutePath(plugin.pluginId),
    fetch: pluginFetch(plugin.pluginId),
    openThread: openHostPluginThread,
  };
}

async function defaultFetchPlugins(): Promise<RawPluginsResponse> {
  const json: unknown = JSON.parse(
    await fetchPluginText(
      connectedPluginEnvironment(),
      HttpClientRequest.get(PLUGIN_API_ROUTE_PREFIX),
    ),
  );
  return decodeRawPluginsResponse(json);
}

const decodeReadConfig = Schema.decodeUnknownSync(Schema.fromJsonString(PluginConfigReadResponse));

export async function readPluginConfig(pluginId: string): Promise<PluginConfigValues> {
  if (overrides.readConfig) return overrides.readConfig(pluginId);
  const text = await fetchPluginText(
    connectedPluginEnvironment(),
    HttpClientRequest.get(pluginConfigEndpointPath(pluginId)),
  );
  return decodeReadConfig(text).values;
}

export async function writePluginConfig(
  pluginId: string,
  values: PluginConfigValues,
): Promise<void> {
  if (overrides.writeConfig) return overrides.writeConfig(pluginId, values);
  await fetchPluginText(
    connectedPluginEnvironment(),
    HttpClientRequest.post(pluginConfigEndpointPath(pluginId)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ values }),
    ),
  );
}

export async function performPluginAction(
  pluginId: string,
  action: PluginHostAction,
): Promise<void> {
  const environmentId = hostEnvironmentId;
  await pendingRenderReports.get(pluginId);
  if (environmentId !== hostEnvironmentId) throw new Error("Plugin environment changed.");
  if (overrides.performAction) {
    await overrides.performAction(pluginId, action);
  } else {
    await fetchPluginText(
      connectedPluginEnvironment(),
      HttpClientRequest.post(pluginHostActionPath(pluginId, action)),
    );
  }
  if (environmentId !== hostEnvironmentId) return;
  if (action === "enable") {
    toastedPluginIds.delete(pluginId);
    setSnapshot({
      ...snapshot,
      plugins: snapshot.plugins.map((plugin) => {
        if (plugin.pluginId !== pluginId || plugin.status !== "enabled") return plugin;
        const { renderError: _renderError, ...entry } = plugin;
        return entry;
      }),
    });
  }
  await reloadPlugins();
}

function defaultImportModule(clientUrl: string): Promise<unknown> {
  return importPluginModule(connectedPluginEnvironment(), clientUrl);
}

function normalizeEntry(
  raw: RawPluginDescriptor,
  errors: PluginHostErrorRecord[],
): LoadedPluginEntry {
  const unknownSlots = raw.slots.filter((slot) => !isAllowedPluginSlot(slot));
  const validSlots = raw.slots.filter(isAllowedPluginSlot);
  const { activationId, failureStage, lastError, ...descriptor } = raw;
  const metadata = {
    ...descriptor,
    declaredSlots: raw.slots,
    ...(activationId === undefined ? {} : { activationId }),
    ...(lastError === undefined
      ? {}
      : failureStage === "render"
        ? { renderError: lastError }
        : { lastError, ...(failureStage === undefined ? {} : { safeModeStage: failureStage }) }),
  };
  if (unknownSlots.length > 0) {
    const reason = unknownSlotMessage(unknownSlots);
    errors.push(recordError(raw.pluginId, "manifest", reason));
    return {
      ...metadata,
      slots: [],
      loadState: "rejected",
      loadError: reason,
    };
  }

  const shouldLoadClient = raw.status === "enabled" && raw.clientUrl !== undefined;
  return {
    ...metadata,
    slots: validSlots,
    loadState: shouldLoadClient ? "loading" : raw.status === "enabled" ? "loaded" : "idle",
  };
}

async function runLoad(generation: number): Promise<void> {
  const fetchFn = overrides.fetchPlugins ?? defaultFetchPlugins;
  const importFn = overrides.importModule ?? defaultImportModule;

  setSnapshot({
    ...snapshot,
    status: "loading",
    fetchError: null,
  });

  let response: RawPluginsResponse;
  try {
    response = await fetchFn();
  } catch (error) {
    if (generation !== loadGeneration) return;
    setSnapshot({
      ...snapshot,
      status: "error",
      fetchError: formatError(error),
    });
    return;
  }

  if (generation !== loadGeneration) return;

  const initialErrors: PluginHostErrorRecord[] = [];
  const entries = response.plugins.map((raw) => {
    const entry = normalizeEntry(raw, initialErrors);
    const previous = snapshot.plugins.find((plugin) => plugin.pluginId === raw.pluginId);
    if (
      entry.status === "enabled" &&
      previous?.activationId === entry.activationId &&
      previous?.renderError !== undefined
    ) {
      return { ...entry, loadState: "idle" as const, renderError: previous.renderError };
    }
    if (!isPluginUnhealthy(entry)) toastedPluginIds.delete(entry.pluginId);
    return entry;
  });
  setSnapshot({
    status: "ready",
    hostVersion: response.hostVersion,
    plugins: entries,
    errors: initialErrors,
    fetchError: null,
  });

  for (const entry of entries) {
    if (entry.status === "safe_disabled") {
      showPluginErrorToast(entry.pluginId, entry.title, entry.renderError === undefined);
    } else if (entry.status === "enabled" && entry.renderError !== undefined) {
      persistPluginRenderFailure(entry, entry.renderError);
    }
  }

  const toImport = entries.filter(
    (entry) => entry.loadState === "loading" && entry.clientUrl !== undefined,
  );
  if (toImport.length === 0) return;

  await Promise.all(
    toImport.map(async (entry) => {
      const clientUrl = entry.clientUrl!;
      try {
        const rawModule = await importFn(clientUrl);
        if (generation !== loadGeneration) return;
        const validated = validateClientModule(rawModule);
        if (!validated.ok) {
          const errorEntry = recordError(entry.pluginId, "load", validated.reason);
          setSnapshot({
            ...snapshot,
            plugins: snapshot.plugins.map((item) =>
              item.pluginId === entry.pluginId
                ? { ...item, slots: [], loadState: "rejected", loadError: validated.reason }
                : item,
            ),
            errors: [...snapshot.errors, errorEntry],
          });
          return;
        }
        setSnapshot({
          ...snapshot,
          plugins: snapshot.plugins.map((item) =>
            item.pluginId === entry.pluginId
              ? { ...item, loadState: "loaded", module: validated.module }
              : item,
          ),
        });
      } catch (error) {
        if (generation !== loadGeneration) return;
        const message = formatError(error);
        const errorEntry = recordError(entry.pluginId, "load", message);
        setSnapshot({
          ...snapshot,
          plugins: snapshot.plugins.map((item) =>
            item.pluginId === entry.pluginId
              ? { ...item, loadState: "error", loadError: message }
              : item,
          ),
          errors: [...snapshot.errors, errorEntry],
        });
      }
    }),
  );
}

function ensurePluginsLoaded(): Promise<void> {
  if (snapshot.status === "ready") {
    return inflightLoad ?? Promise.resolve();
  }
  if (inflightLoad !== null) {
    return inflightLoad;
  }
  const generation = ++loadGeneration;
  const promise = runLoad(generation).finally(() => {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  });
  inflightLoad = promise;
  return promise;
}

export function reloadPlugins(): Promise<void> {
  const generation = ++loadGeneration;
  const promise = runLoad(generation).finally(() => {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  });
  inflightLoad = promise;
  return promise;
}

export function recordPluginRenderError(plugin: LoadedPluginEntry, error: unknown): void {
  const { pluginId, activationId } = plugin;
  const current = snapshot.plugins.find((item) => item.pluginId === pluginId);
  if (current?.status !== "enabled" || current.activationId !== activationId) return;
  const message = formatError(error);
  const errorEntry = recordError(pluginId, "render", message);
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((item) =>
      item.pluginId === pluginId ? { ...item, renderError: message } : item,
    ),
    errors: [...snapshot.errors, errorEntry],
  });

  showPluginErrorToast(pluginId, plugin.title, false);
  persistPluginRenderFailure(plugin, message);
}

function persistPluginRenderFailure(plugin: LoadedPluginEntry, message: string): void {
  const { pluginId, activationId } = plugin;
  if (activationId === undefined || pendingRenderReports.has(pluginId)) return;

  const environmentId = hostEnvironmentId;
  if (environmentId === null && !overrides.reportRenderFailure) return;
  const failure = { activationId, message: message.trim().slice(0, 4096).trimEnd() };
  const report = overrides.reportRenderFailure
    ? overrides.reportRenderFailure(pluginId, failure)
    : fetchPluginText(
        connectedPluginEnvironment(),
        HttpClientRequest.post(pluginHostActionPath(pluginId, "render-failure")).pipe(
          HttpClientRequest.bodyJsonUnsafe(failure),
        ),
      );
  const pending = report
    .then(async () => {
      if (environmentId === hostEnvironmentId) await reloadPlugins();
    })
    .catch((cause: unknown) => {
      console.error("[refresh/plugins] Could not persist plugin render failure", cause);
    })
    .finally(() => {
      if (pendingRenderReports.get(pluginId) === pending) pendingRenderReports.delete(pluginId);
    });
  pendingRenderReports.set(pluginId, pending);
}

function showPluginErrorToast(pluginId: string, title: string, safeMode: boolean): void {
  if (toastedPluginIds.has(pluginId)) return;
  toastedPluginIds.add(pluginId);
  const toastId = toastManager.add({
    type: "error",
    title: m(msg`Plugin "${{ title }}" ran into an error`),
    description: safeMode
      ? m(msg`Refresh disabled this plugin during startup.`)
      : m(
          msg`It was hidden from the sidebar so Refresh stays usable. Open Plugin settings for details.`,
        ),
    actionProps: {
      children: m(msg`View in settings`),
      onClick: () => {
        toastManager.close(toastId);
        openPluginSettings?.();
      },
    },
    data: { hideCopyButton: true },
  });
  activePluginToastIds.add(toastId);
}

export function useLoadPluginHost(): void {
  const router = useRouter();
  const { environment } = useAccessEnvironment(null);
  const environmentId = environment?.environmentId ?? null;
  const connected = environment?.connection.phase === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the connected host used for plugin requests and toast navigation
  useEffect(() => {
    if (environmentId !== hostEnvironmentId) {
      hostEnvironmentId = environmentId;
      hostConnected = false;
      loadGeneration += 1;
      inflightLoad = null;
      clearPluginErrorToasts();
      pendingRenderReports.clear();
      setSnapshot(INITIAL_SNAPSHOT);
    }
    openPluginSettings = () => void router.navigate({ to: "/settings/plugins" });
    navigateToPluginThread = (params) =>
      router.navigate({ to: "/$environmentId/$threadId", params });
    if (connected && !hostConnected && snapshot.status !== "idle") {
      void reloadPlugins();
    } else if (connected || overrides.fetchPlugins) {
      void ensurePluginsLoaded();
    }
    hostConnected = connected;
  }, [connected, environmentId, router]);
}

export function isPluginUnhealthy(plugin: LoadedPluginEntry): boolean {
  return (
    plugin.status === "safe_disabled" ||
    plugin.loadError !== undefined ||
    plugin.renderError !== undefined
  );
}

export function getPluginHostSnapshot(): PluginHostSnapshot {
  return snapshot;
}

function subscribePluginHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePluginHostSnapshot(): PluginHostSnapshot {
  return useSyncExternalStore(subscribePluginHost, getPluginHostSnapshot, getPluginHostSnapshot);
}

export function setPluginHostOverridesForTests(next: PluginHostOverrides): void {
  overrides = next;
}

export function resetPluginHostForTests(): void {
  loadGeneration += 1;
  inflightLoad = null;
  overrides = {};
  hostEnvironmentId = null;
  hostConnected = false;
  pendingRenderReports.clear();
  openPluginSettings = undefined;
  navigateToPluginThread = undefined;
  clearPluginErrorToasts();
  setSnapshot(INITIAL_SNAPSHOT);
}
