// Mobile crash and error reports from expo-observe, forwarded to Axiom. JS
// exception stacks are symbolicated first with their bundle's source map, read
// from R2 and kept parsed in module memory.
import { mobileSourceMapKey, type MobilePlatform } from "@t3tools/shared/mobileSourceMaps";

import { TimeDuration } from "spacetimedb";

import type { Http } from "./http.ts";
import { getObject, type R2Config } from "./r2.ts";
import {
  decodeSourceMap,
  stripBundlePaths,
  symbolicateStack,
  type CompactSourceMap,
} from "./sourceMap.ts";

/** The JS bundle a record came from, read from its OTLP resource. */
interface BundleIdentity {
  readonly platform: MobilePlatform;
  /** Observe reports one only for an OTA launch. */
  readonly updateId: string | undefined;
  readonly easBuildId: string | undefined;
}

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;

/**
 * The map for the bundle that threw. A build map never stands in for a
 * missing OTA map: its offsets belong to a different bundle.
 */
export function bundleSourceMapKey(identity: BundleIdentity): string | undefined {
  if (identity.updateId !== undefined) {
    return BUNDLE_ID_PATTERN.test(identity.updateId)
      ? mobileSourceMapKey(identity.platform, "ota", identity.updateId)
      : undefined;
  }
  if (identity.easBuildId !== undefined && BUNDLE_ID_PATTERN.test(identity.easBuildId)) {
    return mobileSourceMapKey(identity.platform, "build", identity.easBuildId);
  }
  return undefined;
}

interface JsException {
  readonly identity: BundleIdentity;
  readonly stack: string;
  /** The record's attribute list, updated in place by `applySymbolication`. */
  readonly attributes: Array<unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const arrayAt = (value: unknown, key: string): Array<unknown> | undefined => {
  const child = isRecord(value) ? value[key] : undefined;
  return Array.isArray(child) ? child : undefined;
};

const stringAttribute = (attributes: ReadonlyArray<unknown>, key: string): string | undefined => {
  for (const attribute of attributes) {
    if (!isRecord(attribute) || attribute.key !== key) continue;
    const value = isRecord(attribute.value) ? attribute.value.stringValue : undefined;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
};

const platformOf = (attributes: ReadonlyArray<unknown>): MobilePlatform | undefined => {
  const osType = stringAttribute(attributes, "os.type");
  if (osType === "darwin") return "ios";
  if (osType === "linux") return "android";
  return undefined;
};

/** JavaScript exception records with a stack; native crash frames are not in the bundle. */
export function collectJsExceptions(payload: unknown): ReadonlyArray<JsException> {
  const exceptions: Array<JsException> = [];
  for (const resourceLogs of arrayAt(payload, "resourceLogs") ?? []) {
    const resourceAttributes =
      arrayAt(isRecord(resourceLogs) ? resourceLogs.resource : undefined, "attributes") ?? [];
    const platform = platformOf(resourceAttributes);
    if (platform === undefined) continue;
    const identity: BundleIdentity = {
      platform,
      updateId:
        stringAttribute(resourceAttributes, "expo.app.updates.id") ??
        stringAttribute(resourceAttributes, "expo.app.update_id"),
      easBuildId: stringAttribute(resourceAttributes, "expo.eas_build.id"),
    };
    for (const scopeLogs of arrayAt(resourceLogs, "scopeLogs") ?? []) {
      for (const logRecord of arrayAt(scopeLogs, "logRecords") ?? []) {
        const attributes = arrayAt(logRecord, "attributes");
        if (!attributes) continue;
        const stack = stringAttribute(attributes, "exception.stacktrace");
        if (stack === undefined) continue;
        if (stringAttribute(attributes, "expo.error.source") === "nativeCrash") continue;
        exceptions.push({ identity, stack, attributes });
      }
    }
  }
  return exceptions;
}

const stringValue = (key: string, value: string) => ({ key, value: { stringValue: value } });

const setAttribute = (attributes: Array<unknown>, key: string, value: string) => {
  const index = attributes.findIndex((attribute) => isRecord(attribute) && attribute.key === key);
  if (index === -1) attributes.push(stringValue(key, value));
  else attributes[index] = stringValue(key, value);
};

/** Why a stack stayed minified, recorded as `relay.symbolication.status`. */
export type SourceMapMiss =
  /** A development or local build: no update or EAS build to name a map. */
  | "no_bundle_id"
  | "source_map_missing"
  | "source_map_too_large"
  | "source_map_invalid"
  /** The bucket could not be read; retried shortly. */
  | "source_map_unavailable"
  /** The request named more bundles than the relay decodes for one request. */
  | "source_map_limit";

/**
 * Rewrites one exception's stack, growing it by at most `maxGrowth`, and
 * records the outcome on the record so a stack still minified in Axiom
 * explains itself.
 */
export function applySymbolication(
  exception: JsException,
  found: { readonly key: string; readonly map: CompactSourceMap } | SourceMapMiss,
  maxGrowth: number,
): { readonly symbolicated: boolean; readonly growth: number } {
  const stack = stripBundlePaths(exception.stack);
  if (stack !== exception.stack) setAttribute(exception.attributes, "exception.stacktrace", stack);
  if (typeof found === "string") {
    setAttribute(exception.attributes, "relay.symbolication.status", found);
    return { symbolicated: false, growth: 0 };
  }
  const result = symbolicateStack(stack, found.map, maxGrowth);
  setAttribute(exception.attributes, "relay.symbolication.source_map", found.key);
  if (result.mappedFrames === 0) {
    setAttribute(exception.attributes, "relay.symbolication.status", "no_bundle_frames");
    return { symbolicated: false, growth: 0 };
  }
  setAttribute(exception.attributes, "relay.symbolication.status", "symbolicated");
  setAttribute(exception.attributes, "relay.symbolication.raw_stacktrace", stack);
  setAttribute(exception.attributes, "exception.stacktrace", result.stack);
  return { symbolicated: true, growth: result.growth };
}

const isFatal = (attributes: ReadonlyArray<unknown>) =>
  attributes.some(
    (attribute) =>
      isRecord(attribute) &&
      attribute.key === "expo.error.is_fatal" &&
      isRecord(attribute.value) &&
      attribute.value.boolValue === true,
  );

/**
 * A fatal JS error ends in a native abort, which Observe reports as a second crash with the
 * same generic stack in the same session. Marks those `relay.crash.js_fatal` so they don't
 * bury real native crashes. Both arrive together on the next launch.
 */
export function markJsFatalCrashes(payload: unknown): number {
  const records: Array<Array<unknown>> = [];
  const fatalSessions = new Set<string>();
  for (const resourceLogs of arrayAt(payload, "resourceLogs") ?? []) {
    for (const scopeLogs of arrayAt(resourceLogs, "scopeLogs") ?? []) {
      for (const logRecord of arrayAt(scopeLogs, "logRecords") ?? []) {
        const attributes = arrayAt(logRecord, "attributes");
        if (!attributes || !isFatal(attributes)) continue;
        const session = stringAttribute(attributes, "session.id");
        if (session === undefined) continue;
        if (stringAttribute(attributes, "expo.error.source") === "nativeCrash") {
          records.push(attributes);
        } else {
          fatalSessions.add(session);
        }
      }
    }
  }
  let marked = 0;
  for (const attributes of records) {
    if (!fatalSessions.has(stringAttribute(attributes, "session.id")!)) continue;
    attributes.push({ key: "relay.crash.js_fatal", value: { boolValue: true } });
    marked += 1;
  }
  return marked;
}

// The mobile app's EAS project id (apps/mobile/app.config.ts). Observe posts to
// `<endpoint>/<project id>/v1/<signal>`, and module routes match exact paths.
export const EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";

export const OBSERVE_SIGNALS = ["logs", "metrics", "traces"] as const;
export type ObserveSignal = (typeof OBSERVE_SIGNALS)[number];

/** Observe splits batches the endpoint answers 413 for, so this only bounds one request. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Per install (`expo.eas_client.id`): an app flushes a few batches per launch and background. */
export const DEVICE_LIMIT_PER_MINUTE = 120;
/** Across installs: the client's install id is its own claim, so this bounds what reaches Axiom. */
export const GLOBAL_LIMIT_PER_MINUTE = 6000;
/** Fetching and decoding a map costs ~0.5 s; over this, stacks go out minified. */
export const MAP_LOADS_PER_MINUTE = 6;
const UPSTREAM_TIMEOUT = TimeDuration.fromMillis(7_000);
const MAX_UPSTREAM_RESPONSE_CHARS = 64 * 1024;
/** Our iOS map is about 12 MB once uploads drop what is never read; larger is skipped. */
const MAX_SOURCE_MAP_CHARS = 16 * 1024 * 1024;
/** A request can carry thousands of frames, each rewritten to a longer source path. */
const MAX_SYMBOLICATION_GROWTH = 1024 * 1024;
/** One app names one bundle, or two across an OTA update; more would evict cached maps. */
const MAX_SOURCE_MAPS_PER_REQUEST = 2;
/** A decoded map holds ~20 MB, so the module keeps two, which covers iOS and Android. */
const SOURCE_MAP_CACHE_CAPACITY = 2;
/** A map can land in R2 a moment after its update ships, so a miss is retried. */
const MISSING_SOURCE_MAP_TTL_MS = 5 * 60_000;
const FAILED_SOURCE_MAP_TTL_MS = 30_000;

export interface TelemetryConfig {
  readonly axiomToken: string;
  readonly datasets: Readonly<Record<ObserveSignal, string>>;
  /** Null without `MOBILE_SOURCEMAPS_R2_READ`: stacks go out minified. */
  readonly r2: R2Config | null;
}

interface FoundSourceMap {
  readonly key: string;
  readonly map: CompactSourceMap;
}

// Kept while the module instance lives, which is what makes symbolication
// cheap; an instance that doesn't live long pays a fetch per crash report.
const sourceMaps = new Map<
  string,
  { readonly value: FoundSourceMap | SourceMapMiss; readonly expiresAtMs: number }
>();

/** Drops the cached maps; for tests. */
export const clearSourceMaps = () => sourceMaps.clear();

function findSourceMap(
  key: string,
  load: () => string | null,
  mayLoad: () => boolean,
  nowMs: number,
): FoundSourceMap | SourceMapMiss {
  const cached = sourceMaps.get(key);
  if (cached && cached.expiresAtMs > nowMs) return cached.value;
  if (!mayLoad()) return "source_map_unavailable";
  let value: FoundSourceMap | SourceMapMiss;
  let ttl = Number.POSITIVE_INFINITY;
  try {
    const text = load();
    if (text === null) {
      value = "source_map_missing";
      ttl = MISSING_SOURCE_MAP_TTL_MS;
    } else if (text.length > MAX_SOURCE_MAP_CHARS) {
      value = "source_map_too_large";
      ttl = MISSING_SOURCE_MAP_TTL_MS;
    } else {
      let raw: unknown = null;
      try {
        raw = JSON.parse(text);
      } catch {}
      const map = decodeSourceMap(raw);
      if (typeof map === "string") {
        value = map === "too_large" ? "source_map_too_large" : "source_map_invalid";
        ttl = MISSING_SOURCE_MAP_TTL_MS;
      } else {
        value = { key, map };
      }
    }
  } catch (error) {
    console.warn(`Mobile source map ${key} could not be read: ${String(error)}`);
    value = "source_map_unavailable";
    ttl = FAILED_SOURCE_MAP_TTL_MS;
  }
  if (typeof value !== "string") {
    // Oldest first: evict the map loaded longest ago.
    const found = [...sourceMaps].filter(([, entry]) => typeof entry.value !== "string");
    while (found.length >= SOURCE_MAP_CACHE_CAPACITY) sourceMaps.delete(found.shift()![0]);
  }
  sourceMaps.set(key, { value, expiresAtMs: nowMs + ttl });
  return value;
}

function symbolicateLogs(
  payload: unknown,
  load: (key: string) => string | null,
  mayLoad: () => boolean,
  nowMs: number,
) {
  const exceptions = collectJsExceptions(payload);
  const jsFatalCrashes = markJsFatalCrashes(payload);
  if (exceptions.length === 0 && jsFatalCrashes === 0) return false;
  let growthLeft = MAX_SYMBOLICATION_GROWTH;
  const keys = new Set<string>();
  for (const exception of exceptions) {
    const key = bundleSourceMapKey(exception.identity);
    if (key !== undefined && keys.size < MAX_SOURCE_MAPS_PER_REQUEST) keys.add(key);
    const outcome = applySymbolication(
      exception,
      key === undefined
        ? "no_bundle_id"
        : keys.has(key)
          ? findSourceMap(key, () => load(key), mayLoad, nowMs)
          : "source_map_limit",
      growthLeft,
    );
    growthLeft -= outcome.growth;
  }
  return true;
}

/** The install a batch came from, for its rate limit; "" when it names none. */
export function installOf(payload: unknown): string {
  for (const key of ["resourceLogs", "resourceMetrics", "resourceSpans"]) {
    for (const resource of arrayAt(payload, key) ?? []) {
      const attributes =
        arrayAt(isRecord(resource) ? resource.resource : undefined, "attributes") ?? [];
      const id = stringAttribute(attributes, "expo.eas_client.id");
      if (id) return id.slice(0, 64);
    }
  }
  return "";
}

export interface IngestResult {
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string>;
}

const failure = (status: number, error: string, headers: Record<string, string> = {}) => ({
  status,
  body: JSON.stringify({ error }),
  headers: { "content-type": "application/json", ...headers },
});

/**
 * One Observe batch: rate-limited per install, symbolicated when it carries JS
 * exceptions, forwarded to the signal's Axiom dataset. Axiom's answer goes back
 * as is, since Observe's retries read it.
 */
export function ingest(input: {
  readonly signal: ObserveSignal;
  readonly body: Uint8Array;
  readonly http: Http;
  readonly config: TelemetryConfig;
  readonly nowMs: number;
  /** Takes a slot for the install, and one under the global ceiling. */
  readonly admit: (install: string) => boolean;
  /** Takes a slot under MAP_LOADS_PER_MINUTE. */
  readonly mayLoadMap: () => boolean;
}): IngestResult {
  if (input.body.length > MAX_BODY_BYTES) return failure(413, "body_too_large");
  let text = new TextDecoder().decode(input.body);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!input.admit(installOf(payload))) {
    return failure(429, "rate_limited", { "retry-after": "60" });
  }
  const r2 = input.config.r2;
  if (input.signal === "logs" && payload !== undefined) {
    // Forwarding matters more than symbolication: on any defect the batch goes as sent.
    try {
      const changed = symbolicateLogs(
        payload,
        (key) => (r2 ? getObject(input.http, r2, key, input.nowMs) : null),
        () => r2 !== null && input.mayLoadMap(),
        input.nowMs,
      );
      if (changed) text = JSON.stringify(payload);
    } catch (error) {
      console.warn(`Mobile stack symbolication failed: ${String(error)}`);
    }
  }
  let response;
  try {
    response = input.http.fetch(`https://api.axiom.co/v1/${input.signal}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.config.axiomToken}`,
        "x-axiom-dataset": input.config.datasets[input.signal],
        "content-type": "application/json",
      },
      body: text,
      timeout: UPSTREAM_TIMEOUT,
    });
  } catch (error) {
    console.warn(`Mobile telemetry forward failed: ${String(error)}`);
    return failure(502, "upstream_unavailable");
  }
  // Observe's retry and partial-success handling reads only these from Axiom's answer.
  const headers: Record<string, string> = {};
  const contentType = response.headers?.get("content-type");
  const retryAfter = response.headers?.get("retry-after");
  if (contentType) headers["content-type"] = contentType;
  if (retryAfter) headers["retry-after"] = retryAfter;
  return {
    status: response.status,
    body: response.text().slice(0, MAX_UPSTREAM_RESPONSE_CHARS),
    headers,
  };
}
