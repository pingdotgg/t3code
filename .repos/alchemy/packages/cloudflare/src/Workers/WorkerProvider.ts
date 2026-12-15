import * as crypto from "node:crypto";
import * as durableObjectsApi from "@distilled.cloud/cloudflare/durable-objects";
import * as rulesets from "@distilled.cloud/cloudflare/rulesets";
import * as workers from "@distilled.cloud/cloudflare/workers";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import { Unowned, Unresolved } from "alchemy/AdoptPolicy";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import { Artifacts } from "alchemy/Artifacts";
import { havePropsChanged, isResolved, stripEffects } from "alchemy/Diff";
import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import type { ScopedPlanStatusSession } from "alchemy/Report";
import { type ResourceBinding } from "alchemy/Resource";
import { isRedactedMarker } from "alchemy/RuntimeContext";
import { Stack } from "alchemy/Stack";
import { cachedFunction } from "alchemy/Util/cached-function";
import { sha256Object } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { isHttpClientError } from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { CloudflareEnvironment } from "../CloudflareEnvironment.ts";
import {
  assertBindingContainersOnAsyncClasses,
  mergeWorkerContainers,
} from "../Containers/ContainerConfiguration.ts";
import { localRuntimeServices } from "../LocalRuntime.ts";
import { CloudflareLogs } from "../Logs.ts";
import { detachQueueConsumersOfScript } from "../Queues/Consumer.ts";
import { resolveZoneId, type Reference as ZoneReference } from "../Zone/lookup.ts";
import {
  getAssetsPathPrefix,
  mergeAssetsConfigFiles,
  readAssets,
  readAssetsConfigFiles,
  uploadAssets,
} from "./Assets.ts";
import { resolveBuildEnv } from "./BuildEnv.ts";
import { getCompatibility } from "./Compatibility.ts";
import { isDurableObjectExport } from "./DurableObject.ts";
import {
  DurableObjectRetirement,
  MissingDurableObjectRetirement,
  retiringBindings,
  type RetiringClass,
} from "./DurableObjectRetirement.ts";
import { LocalWorkerProvider } from "./LocalWorkerProvider.ts";
import { placeholderResetReason } from "./Placeholder.ts";
import { routePatternUrl } from "./RoutePattern.ts";
import { isAssetsOnly, makeSourceContext, resolveSource } from "./Source.ts";
import { assertCloudflareTelemetryCompatibility } from "./Telemetry.ts";
import {
  Worker,
  type WorkerProps,
  type WorkerRouteConfig,
  type WorkerVersionAffinity,
} from "./Worker.ts";
import { getCacheBinding, getCronBindings, resolveObservability } from "./WorkerAsyncBindings.ts";
import {
  type WireWorkerBinding,
  type WorkerBinding,
  type WorkerSettingsBinding,
  withoutDevOnlyBindings,
} from "./WorkerBinding.ts";
import { createWorkerName } from "./WorkerName.ts";
class MissingDurableObjects extends Data.TaggedError("MissingDurableObjects")<{
  scriptName: string;
  expected: string[];
}> {
  override get message() {
    return `Durable Object namespaces not found for Worker '${this.scriptName}': ${this.expected.join(", ")}`;
  }
}

/**
 * A Durable Object class is being dropped from this Worker while a binding in
 * the same deploy still references it on another script — the class moved
 * cross-script, but its namespace (and every stored object in it) still lives
 * on this Worker. Cloudflare rejects a single upload that both deletes the
 * class and ships a binding referencing it, and silently deleting would
 * destroy the namespace's data irreversibly, so the deploy fails before any
 * upload.
 *
 * Moving a Durable Object class between Workers is always declared: set
 * `transferredFrom` on the Durable Object at its **new host** — naming the
 * former host by Worker logical id (same stack) or physical script name — and
 * Alchemy moves the namespace, with its data, on the new host's deploy; this
 * deploy then converges on its own. To abandon the
 * data instead, remove the binding entirely in one deploy (which deletes the
 * class and its data), then add the cross-script binding in a second deploy.
 */
export class DurableObjectTransferRequired extends Data.TaggedError(
  "DurableObjectTransferRequired",
)<{ scriptName: string; className: string; targetScriptName: string | undefined }> {
  override get message() {
    return (
      `Durable Object class '${this.className}' still lives on Worker '${this.scriptName}' but this deploy re-binds it as a cross-script reference` +
      (this.targetScriptName ? ` to '${this.targetScriptName}'` : "") +
      ". Durable Object data does NOT move with the class automatically. " +
      `To move the data, set transferredFrom: "${this.scriptName}" (the former host's script name, or its Worker logical id for same-stack moves) on the Durable Object declaration in its new host Worker. ` +
      "To abandon the data, remove the binding entirely in one deploy before re-adding it as a cross-script reference."
    );
  }
}

/**
 * More than one script matches the `transferredFrom` declaration of a Durable
 * Object (e.g. an orphaned script left behind by a `name` prop change still
 * carries the same alchemy tags, or the host history lists several scripts
 * that each still hold a same-class namespace). Alchemy refuses to guess
 * which namespace's data to move — narrow the declaration to the exact
 * physical script name that holds the data.
 */
export class AmbiguousDurableObjectTransfer extends Data.TaggedError(
  "AmbiguousDurableObjectTransfer",
)<{ scriptName: string; logicalId: string; className: string; sources: string[] }> {
  override get message() {
    return (
      `Durable Object '${this.logicalId}' (class '${this.className}') is new to Worker '${this.scriptName}' and multiple scripts match its transferredFrom declaration: ${this.sources.join(", ")}. ` +
      `Narrow transferredFrom to the exact physical script name that holds the data.`
    );
  }
}

/**
 * Two Durable Object classes of one deploy declare `renamedFrom` the same
 * class, which the Worker still hosts. A class's namespace, and every object
 * stored in it, can move to one class only, so the deploy fails before any
 * upload. Keep `renamedFrom` on the class that takes over the objects; the
 * others start empty.
 */
export class DurableObjectRenameConflict extends Data.TaggedError("DurableObjectRenameConflict")<{
  scriptName: string;
  renamedFrom: string;
  classNames: string[];
}> {
  override get message() {
    return (
      `Durable Object classes ${this.classNames.map((className) => `'${className}'`).join(", ")} on Worker '${this.scriptName}' are all renamed from '${this.renamedFrom}', which the Worker still hosts. ` +
      `Only one class can take over its objects: keep renamedFrom on that one, and remove it from the others.`
    );
  }
}

/**
 * An in-place Worker update would remove inline Durable Object storage while
 * protected. Deleting a class can destroy its namespace and every stored
 * object, even though the Worker resource itself survives the update.
 *
 * Drop `RemovalPolicy.protect()` to delete the class on purpose. A declared
 * rename preserves its identity.
 */
export class ProtectedDurableObjectClassDeletion extends Data.TaggedError(
  "ProtectedDurableObjectClassDeletion",
)<{ scriptName: string; classNames: string[] }> {
  override get message() {
    return (
      `Refusing to delete Durable Object class(es) ${this.classNames.map((name) => `'${name}'`).join(", ")} from protected Worker '${this.scriptName}'. ` +
      "Drop RemovalPolicy.protect() from the Worker to delete them on purpose."
    );
  }
}

/**
 * Resolve the Workers for Platforms dispatch-namespace *name* from a resolved
 * `namespace` prop or persisted attribute. The engine resolves a passed
 * {@link DispatchNamespace} resource to its Attributes object (see
 * `Input.Resolve` / Plan.ts), so the value is either the namespace name
 * string, that attributes object, or `undefined` for a regular Worker.
 *
 * @internal
 */
export const resolveNamespaceName = (namespace: unknown): string | undefined => {
  if (namespace == null) return undefined;
  if (typeof namespace === "string") return namespace;
  return (namespace as { name?: string }).name;
};

/**
 * Resolve a Worker's `tailConsumers` / `streamingTailConsumers` prop into
 * the wire-shape consumer list
 * (`[{ service }]`). The engine resolves a passed {@link Worker} to its
 * Attributes object — possibly stables-only during planning, but
 * `workerName` is always a stable — so each entry is either a script-name
 * string or that attributes object. Whole-resource entries are reduced to
 * the script name alone so hashing/diffing never sees the consumer's
 * per-deploy fields (`hash`, `url`, ...), mirroring
 * {@link resolveVersionParentName}.
 *
 * An empty array resolves to `[]` (explicitly detach every consumer);
 * `undefined`/absent resolves to `undefined`.
 *
 * This is also the seam for local emulation: the local provider lowers this
 * same resolved list into workerd's `Worker.tails` / `Worker.streamingTails`
 * service designators (`RuntimeWorker.tails` / `RuntimeWorker.streamingTails`).
 *
 * @internal
 */
export const resolveTailConsumers = (
  tailConsumers: WorkerProps["tailConsumers" | "streamingTailConsumers"],
): { service: string }[] | undefined => {
  if (tailConsumers == null) return undefined;
  return tailConsumers.flatMap((consumer) => {
    const service =
      typeof consumer === "string" ? consumer : (consumer as { workerName?: unknown }).workerName;
    return typeof service === "string" ? [{ service }] : [];
  });
};

/**
 * A Worker's `version` configuration is invalid — a prop that can't be
 * combined with `version.parent` (script-level settings belong to the
 * parent), a locally-hosted Durable Object / Workflow class on a version
 * worker, an out-of-range `traffic`, or a gradual rollout that requires
 * changes the versions API can't carry (assets, DO migrations).
 */
export class WorkerVersionConfigError extends Data.TaggedError("WorkerVersionConfigError")<{
  message: string;
}> {}

/**
 * Resolve the parent script *name* from a resolved `version.parent` prop or
 * persisted props. The engine resolves a passed {@link Worker} (or
 * `Worker.ref(...)`) to its Attributes object — possibly stables-only during
 * planning, but `workerName` is always a stable — so the value is either the
 * script name string, that attributes object, or `undefined`.
 *
 * @internal
 */
export const resolveVersionParentName = (version: WorkerProps["version"]): string | undefined => {
  const parent = version?.parent;
  if (parent == null) return undefined;
  if (typeof parent === "string") return parent;
  const workerName = (parent as { workerName?: unknown }).workerName;
  return typeof workerName === "string" ? workerName : undefined;
};

/**
 * A Worker's `preview` configuration is invalid — combined with
 * `version.parent`, missing `preview.of`, a bad Preview name, or a
 * script-level setting that belongs to the parent.
 */
export class WorkerPreviewConfigError extends Data.TaggedError("WorkerPreviewConfigError")<{
  message: string;
}> {}

/**
 * Resolve the parent script *name* from a resolved `preview.of` prop.
 *
 * @internal
 */
export const resolvePreviewParentName = (preview: WorkerProps["preview"]): string | undefined => {
  const parent = preview?.of;
  if (parent == null) return undefined;
  if (typeof parent === "string") return parent;
  const workerName = (parent as { workerName?: unknown }).workerName;
  return typeof workerName === "string" ? workerName : undefined;
};

/**
 * Whether a Preview's observed observability already holds every field the
 * desired settings set. A desired `false` also matches an absent field, so
 * a Preview that never had traces is not patched to turn them off.
 */
const observabilityCovered = (desired: unknown, observed: unknown): boolean => {
  if (desired === undefined) return true;
  if (desired === false) return observed === undefined || observed === null || observed === false;
  if (Array.isArray(desired)) return JSON.stringify(desired) === JSON.stringify(observed ?? []);
  if (desired !== null && typeof desired === "object") {
    const fields = (observed ?? {}) as Record<string, unknown>;
    return Object.entries(desired).every(([key, value]) =>
      observabilityCovered(value, fields[key]),
    );
  }
  return desired === observed;
};

const toPreviewWireKey = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const toPreviewWire = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(toPreviewWire);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        toPreviewWireKey(k),
        toPreviewWire(v),
      ]),
    );
  }
  return value;
};

const previewVerbatimFields = new Set(["json", "algorithm", "keyJwk", "props"]);

/** Convert Alchemy's binding array into wrangler's Preview `env` map. */
const bindingsToPreviewEnv = (bindings: WorkerBinding[]): Record<string, unknown> => {
  const env: Record<string, unknown> = {};
  for (const binding of bindings) {
    const { name, ...rest } = binding as unknown as { name?: unknown } & Record<string, unknown>;
    if (typeof name !== "string") continue;
    env[name] = Object.fromEntries(
      Object.entries(rest).map(([k, v]) => [
        toPreviewWireKey(k),
        previewVerbatimFields.has(k) ? v : toPreviewWire(v),
      ]),
    );
  }
  return env;
};

/**
 * The traffic percentage a *self-owned* Worker's new version should receive,
 * or `undefined` for the default full cutover. Only a `version` prop without
 * a `parent` participates — version workers handle traffic separately.
 *
 * @internal
 */
const getSelfRolloutTraffic = (news: WorkerProps): number | undefined => {
  if (!news.version || news.version.parent != null) return undefined;
  const traffic = news.version.traffic;
  return traffic === undefined || traffic >= 100 ? undefined : traffic;
};

const validateTraffic = (traffic: number | undefined) =>
  traffic !== undefined && (!Number.isFinite(traffic) || traffic < 0 || traffic > 100)
    ? Effect.fail(
        new WorkerVersionConfigError({
          message: `version.traffic must be a percentage between 0 and 100, got ${traffic}`,
        }),
      )
    : Effect.void;

/** The request header Cloudflare hashes to pin a request to a version. */
const AFFINITY_HEADER = "Cloudflare-Workers-Version-Key";

/**
 * `version.affinity` normalized to a single key source plus the optional
 * IP fallback.
 *
 * @internal exported for unit testing.
 */
export interface ResolvedVersionAffinity {
  source:
    | { kind: "cookie" | "header"; name: string }
    | { kind: "ip" }
    | { kind: "key"; expression: string };
  ipFallback: boolean;
}

// Cookie / header names are interpolated into a double-quoted Rules-language
// string literal — restrict them to the token characters real-world names
// use so a name can never terminate the literal or smuggle expression text.
const AFFINITY_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * Validate `version.affinity` and normalize it to its key source: exactly
 * one of `cookie` / `header` / `key`, or `ip: true` alone; `ip` combines
 * with `cookie` / `header` as the absent-source fallback.
 *
 * @internal exported for unit testing.
 */
export const resolveVersionAffinity = (
  affinity: WorkerVersionAffinity,
): Effect.Effect<ResolvedVersionAffinity, WorkerVersionConfigError> =>
  Effect.gen(function* () {
    const declared = [
      ...(affinity.cookie !== undefined ? ["cookie"] : []),
      ...(affinity.header !== undefined ? ["header"] : []),
      ...(affinity.key !== undefined ? ["key"] : []),
    ];
    if (declared.length > 1) {
      return yield* new WorkerVersionConfigError({
        message: `version.affinity accepts exactly one key source, got ${declared.join(" and ")}. Combine sources with a raw \`key\` expression instead.`,
      });
    }
    if (declared.length === 0 && affinity.ip !== true) {
      return yield* new WorkerVersionConfigError({
        message:
          "version.affinity requires a key source: set `cookie`, `header`, `key`, or `ip: true`.",
      });
    }
    if (affinity.key !== undefined && affinity.ip === true) {
      return yield* new WorkerVersionConfigError({
        message:
          "version.affinity: `ip` is the fallback for an absent `cookie`/`header` — a raw `key` expression has no absence condition to fall back from. Fold `ip.src` into the expression instead.",
      });
    }
    for (const [prop, name] of [
      ["cookie", affinity.cookie],
      ["header", affinity.header],
    ] as const) {
      if (name !== undefined && !AFFINITY_NAME_PATTERN.test(name)) {
        return yield* new WorkerVersionConfigError({
          message: `version.affinity.${prop} '${name}' is not a valid ${prop} name: expected only letters, digits, '_', '.', and '-'.`,
        });
      }
    }
    const source: ResolvedVersionAffinity["source"] =
      affinity.cookie !== undefined
        ? { kind: "cookie", name: affinity.cookie }
        : affinity.header !== undefined
          ? // Rules-language header map keys are lowercase.
            { kind: "header", name: affinity.header.toLowerCase() }
          : affinity.key !== undefined
            ? { kind: "key", expression: affinity.key }
            : { kind: "ip" };
    return {
      source,
      ipFallback: affinity.ip === true && (source.kind === "cookie" || source.kind === "header"),
    };
  });

/** A hostname a Worker serves on within one zone. */
interface AffinityZoneHost {
  host: string;
  /** `true` when `host` came from a route pattern containing `*`. */
  wildcard: boolean;
}

/**
 * The `http.host` clause scoping a zone's affinity rules to the Worker's
 * own hostnames, so unrelated zone traffic — and other Workers' rollouts
 * on the same zone — never get this Worker's version key.
 *
 * @internal exported for unit testing.
 */
export const affinityHostExpression = (hosts: readonly AffinityZoneHost[]): string => {
  const dedupe = (values: string[]) => [...new Set(values)].sort();
  const exact = dedupe(hosts.filter((h) => !h.wildcard).map((h) => h.host));
  const wild = dedupe(hosts.filter((h) => h.wildcard).map((h) => h.host));
  const clauses = [
    ...(exact.length === 1
      ? [`http.host eq "${exact[0]}"`]
      : exact.length > 1
        ? [`http.host in {${exact.map((h) => `"${h}"`).join(" ")}}`]
        : []),
    ...wild.map((h) => `http.host wildcard "${h}"`),
  ];
  return clauses.length === 1 ? clauses[0] : `(${clauses.join(" or ")})`;
};

interface AffinityRuleSpec {
  description: string;
  expression: string;
  /** Rules-language expression producing the header value. */
  value: string;
}

const affinityRulePrefix = (scriptName: string) => `alchemy:worker:${scriptName}:affinity`;

/**
 * The transform rules pinning one zone's traffic: a primary rule filling
 * the version-key header from the configured source, plus — for
 * `cookie`/`header` sources with `ip: true` — a fallback rule keying
 * requests that lack the source by client IP.
 *
 * @internal exported for unit testing.
 */
export const buildAffinityZoneRules = (
  scriptName: string,
  affinity: ResolvedVersionAffinity,
  hosts: readonly AffinityZoneHost[],
): AffinityRuleSpec[] => {
  const prefix = affinityRulePrefix(scriptName);
  const hostExpr = affinityHostExpression(hosts);
  const { source } = affinity;
  if (source.kind === "ip" || source.kind === "key") {
    return [
      {
        description: `${prefix}:key`,
        expression: hostExpr,
        value: source.kind === "ip" ? "to_string(ip.src)" : source.expression,
      },
    ];
  }
  const field =
    source.kind === "cookie"
      ? `http.request.cookies["${source.name}"]`
      : `http.request.headers["${source.name}"]`;
  return [
    {
      description: `${prefix}:key`,
      expression: `${hostExpr} and len(${field}) > 0`,
      value: `${field}[0]`,
    },
    ...(affinity.ipFallback
      ? [
          {
            // An absent cookie/header is a *missing* value in the Rules
            // language, and every comparison on missing evaluates false —
            // `len(field) == 0` can never match. `not (len(field) > 0)`
            // is the complement that does: missing → false → `not` → true.
            description: `${prefix}:ip`,
            expression: `${hostExpr} and not (len(${field}) > 0)`,
            value: "to_string(ip.src)",
          },
        ]
      : []),
  ];
};

/**
 * A Worker's `domain` configuration is invalid — a hostname appears in more
 * than one role (name/aliases/redirects), or a redirect targets itself.
 */
export class WorkerDomainConfigError extends Data.TaggedError("WorkerDomainConfigError")<{
  message: string;
}> {}

/**
 * The resolved shape of `WorkerProps.workersDev`: `enabled` drives the
 * stable `<name>.<account>.workers.dev` URL, `previewsEnabled` the
 * per-version preview URLs. The two toggles are independent on the
 * Cloudflare API.
 *
 * @internal exported for unit testing.
 */
export interface ResolvedWorkersDev {
  enabled: boolean;
  previewsEnabled: boolean;
}

/**
 * Resolve the `workersDev` prop to its full shape. `true` / omitted means
 * "default workers.dev behavior" (stable URL + version previews), `false`
 * disables both, and the object form fills unset toggles with `true`.
 *
 * @internal exported for unit testing.
 */
export const resolveWorkersDev = (workersDev: WorkerProps["workersDev"]): ResolvedWorkersDev => {
  if (workersDev === undefined || workersDev === true) {
    return { enabled: true, previewsEnabled: true };
  }
  if (workersDev === false) {
    return { enabled: false, previewsEnabled: false };
  }
  return {
    enabled: workersDev.enabled ?? true,
    previewsEnabled: workersDev.previewsEnabled ?? true,
  };
};

/**
 * The resolved shape of `WorkerProps.domain`: the canonical hostname plus
 * alias and redirect hostname lists, all punycode-normalized and
 * de-duplicated.
 *
 * @internal exported for unit testing.
 */
export interface ResolvedWorkerDomain {
  name: string;
  aliases: string[];
  redirects: string[];
  /** Pinned zone from props, when the caller set zoneId / zone / zoneName. */
  zone?: ZoneReference;
  /** Serve Worker Previews on this custom domain. */
  previews?: boolean;
}

const isZoneReference = (value: unknown): value is ZoneReference => {
  if (typeof value === "string") return true;
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { zoneId?: unknown; name?: unknown };
  return (
    typeof candidate.zoneId === "string" &&
    (candidate.name === undefined || typeof candidate.name === "string")
  );
};

/** Collapse Worker.domain zone pin fields to one {@link ZoneReference}. */
export const resolveWorkerDomainZone = (
  config:
    | { readonly zoneId?: unknown; readonly zoneName?: unknown; readonly zone?: unknown }
    | undefined,
): ZoneReference | undefined => {
  if (config === undefined) return undefined;
  if (typeof config.zoneId === "string") return config.zoneId;
  if (isZoneReference(config.zone)) return config.zone;
  if (typeof config.zoneName === "string") return config.zoneName;
  return undefined;
};

/** Whether an existing attachment must move to satisfy an explicit zone pin. */
export const shouldRecreateWorkerDomainAttachment = (
  liveZoneId: string,
  desiredZoneId: string | undefined,
): boolean => desiredZoneId !== undefined && liveZoneId !== desiredZoneId;

// After deleting a custom-domain attachment, Cloudflare can briefly retain
// ownership of the hostname and reject the replacement with code 100116.
const workerDomainConflictSchedule = Schedule.max([
  Schedule.spaced("2 seconds"),
  Schedule.recurs(8),
]);

// Convert non-ASCII hostnames (emoji, IDN, etc.) to punycode so the
// Cloudflare API receives the form it stores domains in. `new URL(...)`
// does IDNA via WHATWG URL parsing — `📦.alchemy.run` → `xn--5z8h.alchemy.run`.
const toPunycode = (hostname: string): string => {
  try {
    return new URL(`https://${hostname}`).hostname;
  } catch {
    return hostname;
  }
};

/**
 * Resolve the `domain` prop to its full shape — a bare string is shorthand
 * for `{ name }`. Hostnames are punycode-normalized and de-duplicated;
 * a hostname may only play one role, so aliases/redirects that repeat the
 * canonical name (or each other) fail with a typed error.
 *
 * @internal exported for unit testing.
 */
export const resolveWorkerDomain = (
  // `string[]` is the pre-redesign prop shape — it can still reach us from
  // persisted `olds` written by older providers (read's classification).
  domain: WorkerProps["domain"] | string[],
): Effect.Effect<ResolvedWorkerDomain | undefined, WorkerDomainConfigError> =>
  Effect.gen(function* () {
    if (domain === undefined || domain === null) return undefined;
    // Legacy array form: the first hostname was the primary custom domain
    // (`url = domains[0]` back then), the rest map to aliases. A legacy
    // empty array was the explicit detach-all — no domain.
    const config =
      typeof domain === "string"
        ? { name: domain }
        : Array.isArray(domain)
          ? domain.length > 0
            ? { name: domain[0], aliases: domain.slice(1) }
            : undefined
          : domain;
    if (config === undefined) return undefined;
    const name = toPunycode(config.name);
    const aliases = Array.from(new Set((config.aliases ?? []).map(toPunycode)));
    const redirects = Array.from(new Set((config.redirects ?? []).map(toPunycode)));
    const overlap = [
      ...aliases.filter((h) => h === name),
      ...redirects.filter((h) => h === name || aliases.includes(h)),
    ];
    if (overlap.length > 0) {
      return yield* new WorkerDomainConfigError({
        message: `Each hostname may play only one role in a Worker's domain config; ${[...new Set(overlap)].map((h) => `'${h}'`).join(", ")} appears in more than one of name/aliases/redirects.`,
      });
    }
    const zone = resolveWorkerDomainZone(config);
    const previews = "previews" in config && config.previews === true ? true : undefined;
    return {
      name,
      aliases,
      redirects,
      ...(zone === undefined ? {} : { zone }),
      ...(previews === undefined ? {} : { previews }),
    };
  });

/**
 * Preserve the resolved domain metadata only while the declared canonical
 * hostname is attached. Alias, redirect, and unknown-hostname classification
 * is supplied by `read`; zone and previews retain reconcile's persisted shape.
 */
const resolveObservedWorkerDomain = (
  serving: readonly string[],
  redirects: string[],
  declared: ResolvedWorkerDomain | undefined,
): ResolvedWorkerDomain | undefined =>
  serving.length > 0
    ? {
        ...(declared?.name === serving[0] ? declared : {}),
        name: serving[0],
        aliases: serving.slice(1),
        redirects,
      }
    : undefined;

const isWorkersDevHostname = (hostname: string) => hostname.endsWith(".workers.dev");

// Hostnames that only appear in local-dev state (the dev server's
// localhost/LAN URLs), never as attachable custom domains.
const isLocalDevHostname = (hostname: string) =>
  hostname === "localhost" || hostname === "::1" || /^\d+\.\d+\.\d+\.\d+$/.test(hostname);

const urlHostname = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/** The `rules` payload shape of a zone phase-entrypoint PUT. */
type PutZoneRedirectRules = rulesets.PutPhasForZoneRequest["rules"];
/** A rule as a zone phase entrypoint read returns it. */
type PhaseRule = NonNullable<rulesets.GetPhasResponse["rules"]>[number];

/**
 * The *custom domain* hostnames recorded in a Worker's persisted legacy
 * `domains` state — minus the workers.dev (stable or preview) and local-dev
 * entries that shared the list in older formats.
 *
 * @internal exported for unit testing.
 */
export const stateCustomDomains = (domains: readonly unknown[] | undefined): string[] =>
  normalizeStateDomains(domains).filter(
    (hostname) => !isWorkersDevHostname(hostname) && !isLocalDevHostname(hostname),
  );

/**
 * The Worker's persisted domain configuration: the `domain` attribute for
 * state written by the current format, else re-derived from the legacy
 * `domains` list (first custom hostname = canonical name, rest = aliases;
 * legacy state had no redirects).
 *
 * @internal exported for unit testing.
 */
export const stateWorkerDomain = (output: object | undefined): ResolvedWorkerDomain | undefined => {
  const state = output as
    | {
        domain?: {
          name?: unknown;
          aliases?: unknown[];
          redirects?: unknown[];
          zone?: ZoneReference;
          zoneId?: unknown;
          zoneName?: unknown;
          previews?: unknown;
        } | null;
        domains?: unknown[];
      }
    | undefined;
  const domain = state?.domain;
  if (domain && typeof domain.name === "string") {
    const zone = resolveWorkerDomainZone(domain);
    return {
      name: domain.name,
      aliases: (domain.aliases ?? []).filter((h): h is string => typeof h === "string"),
      redirects: (domain.redirects ?? []).filter((h): h is string => typeof h === "string"),
      ...(zone === undefined ? {} : { zone }),
      ...(domain.previews === true ? { previews: true } : {}),
    };
  }
  const legacy = stateCustomDomains(state?.domains);
  return legacy.length > 0
    ? { name: legacy[0], aliases: legacy.slice(1), redirects: [] }
    : undefined;
};

// Workers for Platforms "user workers" live inside a dispatch namespace and
// use a parallel family of script endpoints (`/workers/dispatch/namespaces/
// :namespace/scripts/...`). The request/response shapes are identical to the
// account-level Workers API for everything the provider touches, so these
// helpers route by `dispatchNamespace` and the call sites stay agnostic.

/**
 * Read a script's combined settings, routing to the dispatch-namespace
 * endpoint when `dispatchNamespace` is set. The two response shapes are
 * structurally identical for the fields the provider consumes (`bindings`,
 * `tags`, `logpush`), so the WFP response is surfaced as the workers shape.
 *
 * @internal
 */
const getScriptSettings = (
  accountId: string,
  scriptName: string,
  dispatchNamespace: string | undefined,
) =>
  // `Effect.gen` (rather than a ternary) so the two branches unify into a
  // single `Effect<Settings, WorkersErr | WfpErr>` instead of a *union* of
  // Effects, which `.pipe`/`catchTag` at the call sites can't consume.
  Effect.gen(function* () {
    if (dispatchNamespace) {
      const settings = yield* wfp.getDispatchNamespaceScriptSetting({
        accountId,
        dispatchNamespace,
        scriptName,
      });
      // The dispatch-namespace settings response is structurally identical to
      // the account-level one for the fields the provider reads.
      return settings as unknown as workers.GetScriptScriptAndVersionSettingResponse;
    }
    return yield* workers.getScriptScriptAndVersionSetting({ accountId, scriptName });
  });

/**
 * Look up a dispatch-namespace script, or `undefined` when it or its
 * namespace does not exist. The settings endpoint answers a missing
 * namespace with an untyped 500, so check existence here first.
 */
const findDispatchNamespaceScript = (
  accountId: string,
  dispatchNamespace: string,
  scriptName: string,
) =>
  wfp
    .getDispatchNamespaceScript({ accountId, dispatchNamespace, scriptName })
    .pipe(
      Effect.catchTag(
        ["DispatchNamespaceNotFound", "DispatchNamespaceScriptNotFound"],
        () => Effect.undefined,
      ),
    );

/**
 * Deploy-time binding validation rejects an upload whose bindings
 * reference a resource Cloudflare can't see (each resource type has
 * its own typed not-found error, verified against the live API).
 * Every bound resource is provisioned before the Worker deploys —
 * dependency order for KV/R2/D1/queues/etc., a pre-created stub
 * (which exports the Durable Object classes) for circular
 * Worker↔Worker references — so a not-found here is either
 * propagation lag on a just-created resource (a Secrets Store secret
 * still `pending`, a stub script not yet in the registry) that
 * retrying converges, or a genuine misconfiguration that keeps
 * failing and surfaces as the typed error once the bounded budget is
 * exhausted.
 */
const isBindingTargetNotFound = (
  e:
    | Effect.Error<ReturnType<typeof workers.putScript>>
    | Effect.Error<ReturnType<typeof wfp.putDispatchNamespaceScript>>
    | Effect.Error<ReturnType<typeof workers.createScriptVersion>>,
): boolean =>
  e._tag === "SecretsStoreBindingNotFound" ||
  e._tag === "KVNamespaceNotFound" ||
  e._tag === "R2BucketNotFound" ||
  e._tag === "D1DatabaseNotFound" ||
  e._tag === "QueueNotFound" ||
  e._tag === "ServiceBindingNotFound" ||
  e._tag === "DurableObjectClassNotFound" ||
  e._tag === "HyperdriveConfigNotFound" ||
  e._tag === "VectorizeIndexNotFound" ||
  e._tag === "DispatchNamespaceNotFound" ||
  e._tag === "MtlsCertificateNotFound";

const bindingTargetNotFoundRetrySchedule = () =>
  Schedule.max([Schedule.fixed("2 seconds"), Schedule.recurs(10)]);

/**
 * Script PUT is an idempotent upsert, so a pure transport failure (the
 * request died before any response — e.g. Cloudflare closing a keep-alive
 * socket that idled while slow upstream resources provisioned earlier in the
 * deploy) is safe to replay. Errors that carry a response are real API
 * verdicts and are NOT retried here.
 */
const isScriptPutTransportError = (e: { _tag?: string }): boolean =>
  isHttpClientError(e) && e.reason._tag === "TransportError";

const retryableScriptPut = (e: Parameters<typeof isBindingTargetNotFound>[0]): boolean =>
  isBindingTargetNotFound(e) || isScriptPutTransportError(e);

/**
 * Upsert a Worker script, routing to the dispatch-namespace endpoint when
 * `dispatchNamespace` is set. The metadata/files contract is identical, and
 * both endpoints run the same binding validation (see
 * {@link isBindingTargetNotFound}), so both get the same bounded retry.
 *
 * @internal
 */
/**
 * A cached `workerId` attribute usable as the immutable script ID — rules
 * out the legacy shape (older releases persisted the script *name*), the
 * `dev:`-marked local identity, and the precreate stub's provisional `""`.
 */
const cachedWorkerId = (value: string | undefined, scriptName: string): string | undefined =>
  value !== undefined && value !== "" && value !== scriptName && !value.startsWith("dev:")
    ? value
    : undefined;

/**
 * Whether `output` is a precreate stub that uploaded nothing: a version,
 * preview, or dispatch-namespace worker's provisional row (`workerId: ""`).
 * Its `workerName` names no script this resource wrote. Without a recorded
 * namespace it can't even say which endpoint the attempt targeted — a
 * dispatch stub's namespace may still have been unresolved — so the
 * account-level script of that name proves nothing (#2533).
 */
const isUnscopedStub = (output: Worker["Attributes"]): boolean =>
  output.workerId === "" && !output.namespace;

export class WorkerIdNotFound extends Data.TaggedError("WorkerIdNotFound")<{
  scriptName: string;
  message: string;
}> {}

/**
 * Resolve a script's immutable Worker ID (carried as `tag` on Cloudflare's
 * wire) by script name. Neither the settings endpoints nor GET /content
 * expose it, so scan the account's script listing lazily and stop at the
 * first match. The listing is eventually consistent, so a missing entry is
 * retried briefly before failing.
 */
const findWorkerId = (accountId: string, scriptName: string) =>
  workers.listScripts.items({ accountId }).pipe(
    Stream.filter((script) => script.id === scriptName),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
    Effect.flatMap((script) =>
      script?.tag != null
        ? Effect.succeed(script.tag)
        : Effect.fail(
            new WorkerIdNotFound({
              scriptName,
              message: `Cloudflare Worker: could not resolve the immutable ID of script '${scriptName}' from the account listing`,
            }),
          ),
    ),
    Effect.retry({
      while: (e) => e._tag === "WorkerIdNotFound",
      schedule: Schedule.max([Schedule.spaced(2000), Schedule.recurs(3)]),
    }),
  );

export class WorkerCodeUpdateStrategyError extends Data.TaggedError(
  "WorkerCodeUpdateStrategyError",
)<{
  message: string;
}> {}

/**
 * Lower `codeUpdateStrategy` to its wire shape: `max_delay` is seconds with
 * millisecond precision, between 0 and 24 hours, and only `deferred` accepts
 * it (Cloudflare rejects `max_delay` alongside `immediate`).
 */
const resolveCodeUpdateStrategy = Effect.fn(function* (
  strategy: WorkerProps["codeUpdateStrategy"],
) {
  if (strategy === undefined) return undefined;
  if (strategy.mode === "immediate") {
    return { mode: "immediate" } satisfies workers.CodeUpdateStrategy;
  }
  if (strategy.maxDelay === undefined) {
    return { mode: "deferred" } satisfies workers.CodeUpdateStrategy;
  }
  const maxDelay = Duration.fromInput(strategy.maxDelay).pipe(
    Option.map((d) => Math.round(Duration.toMillis(d)) / 1000),
    Option.filter((seconds) => seconds >= 0 && seconds <= 86_400),
  );
  if (Option.isNone(maxDelay)) {
    return yield* new WorkerCodeUpdateStrategyError({
      message: `codeUpdateStrategy.maxDelay must be a duration between 0 and 24 hours, got ${JSON.stringify(strategy.maxDelay)}.`,
    });
  }
  return { mode: "deferred", maxDelay: maxDelay.value } satisfies workers.CodeUpdateStrategy;
});

export const putWorkerScript = (params: {
  accountId: string;
  scriptName: string;
  dispatchNamespace: string | undefined;
  metadata: workers.PutScriptRequest["metadata"];
  files: workers.PutScriptRequest["files"];
}) =>
  Effect.gen(function* () {
    if (params.dispatchNamespace) {
      return yield* wfp
        .putDispatchNamespaceScript({
          accountId: params.accountId,
          dispatchNamespace: params.dispatchNamespace,
          scriptName: params.scriptName,
          metadata: params.metadata,
          files: params.files,
        })
        .pipe(
          Effect.retry({
            while: retryableScriptPut,
            schedule: bindingTargetNotFoundRetrySchedule(),
          }),
        );
    }
    return yield* workers
      .putScript({
        accountId: params.accountId,
        scriptName: params.scriptName,
        metadata: params.metadata,
        files: params.files,
      })
      .pipe(
        Effect.retry({ while: retryableScriptPut, schedule: bindingTargetNotFoundRetrySchedule() }),
      );
  });

/**
 * Delete a Worker script, routing to the dispatch-namespace endpoint when
 * `dispatchNamespace` is set.
 *
 * @internal
 */
const deleteWorkerScript = (
  accountId: string,
  scriptName: string,
  dispatchNamespace: string | undefined,
) =>
  Effect.gen(function* () {
    if (dispatchNamespace) {
      return yield* wfp.deleteDispatchNamespaceScript({
        accountId,
        dispatchNamespace,
        scriptName,
        force: true,
      });
    }
    return yield* workers.deleteScript({ accountId, scriptName, force: true }).pipe(
      // The script is still registered as a queue consumer (even with
      // `force`). Normally the sibling Consumer resource detaches first,
      // but state loss (e.g. a consumer row rewritten by a pre-stamping
      // dev run) can strand a live consumer pointing at this script with
      // nothing left to delete it. The script is going away, so any
      // consumer wiring pointing at it is dead — detach and retry.
      Effect.catchTag("QueueConsumerConflict", () =>
        detachQueueConsumersOfScript(accountId, scriptName).pipe(
          Effect.andThen(workers.deleteScript({ accountId, scriptName, force: true })),
        ),
      ),
    );
  });

/**
 * Normalize a Worker's persisted *legacy* `domains` state to bare
 * hostnames. Alchemy <= beta.44 stored each custom domain as a
 * `{ id, hostname, zoneId }` object; beta.45+ stored `https://<hostname>`
 * URL strings (with the workers.dev URL mixed in); current state stores the
 * `domain` config object instead of a `domains` list. All legacy
 * generations coerce to hostnames so the diff never throws on older state
 * (#546). Entries that fit no generation are dropped rather than turned
 * into a bogus hostname that would skew the diff.
 *
 * @internal exported for unit testing.
 */
export const normalizeStateDomains = (domains: readonly unknown[] | undefined): string[] =>
  (domains ?? []).flatMap((u) => {
    if (typeof u === "string") {
      if (u.includes("://")) {
        try {
          return [new URL(u).hostname];
        } catch {
          return [];
        }
      }
      return u.length > 0 ? [u] : [];
    }
    const hostname = (u as { hostname?: unknown } | null)?.hostname;
    return typeof hostname === "string" ? [hostname] : [];
  });

/**
 * Custom domains Alchemy is responsible for on this Worker — either declared
 * on props (`domain`) or already persisted as non-`workers.dev` URLs in state.
 * Used by `read` to skip `listDomains` when the surface is unmanaged (#926).
 *
 * @internal exported for unit testing.
 */
export const shouldObserveWorkerDomains = (
  olds: Pick<WorkerProps, "domain"> | undefined,
  output: object | undefined,
): boolean => olds?.domain !== undefined || stateWorkerDomain(output) !== undefined;

/**
 * Zone routes Alchemy is responsible for on this Worker. Used by `read` to
 * skip account-wide zone/route fan-out when the surface is unmanaged (#926).
 *
 * @internal exported for unit testing.
 */
export const shouldObserveWorkerRoutes = (
  olds: Pick<WorkerProps, "routes"> | undefined,
  output: Pick<Worker["Attributes"], "routes"> | undefined,
): boolean => olds?.routes !== undefined || (output?.routes?.length ?? 0) > 0;

const routeKey = (route: { pattern: string; zoneId: string }) => `${route.zoneId}:${route.pattern}`;

/**
 * Order observed zone routes the way state records them. `listRoutes`
 * returns routes in Cloudflare's order while `reconcile` records them in
 * declared order, and drift compares attributes positionally, so the same
 * routes in another order would read as drift. Routes missing from state
 * keep their listing order after the known ones.
 *
 * @internal exported for unit testing.
 */
export const orderObservedWorkerRoutes = <Route extends { pattern: string; zoneId: string }>(
  observed: readonly Route[],
  known: readonly { pattern: string; zoneId: string }[] | undefined,
): Route[] => {
  const position = new Map((known ?? []).map((route, index) => [routeKey(route), index]));
  const rank = (route: Route) => position.get(routeKey(route)) ?? position.size;
  return [...observed].sort((a, b) => rank(a) - rank(b));
};

/**
 * Cron triggers Alchemy is responsible for on this Worker. Used by `read` to
 * skip `getScriptSchedule` when the surface is unmanaged (#926). Effect-native
 * `cron()` bindings persist into `output.crons` after the first reconcile, so
 * subsequent reads still observe them.
 *
 * @internal exported for unit testing.
 */
export const shouldObserveWorkerCrons = (
  olds: Pick<WorkerProps, "crons"> | undefined,
  output: Pick<Worker["Attributes"], "crons"> | undefined,
): boolean => olds?.crons !== undefined || (output?.crons?.length ?? 0) > 0;

/**
 * Optional override for the account's stable `workers.dev` subdomain
 * (`<subdomain>` in `https://<script>.<subdomain>.workers.dev`). When set,
 * Worker URL construction skips `GET /accounts/{id}/workers/subdomain`.
 */
const CLOUDFLARE_WORKERS_SUBDOMAIN = Config.String("CLOUDFLARE_WORKERS_SUBDOMAIN").pipe(
  Config.map((value) => value.trim()),
  Config.option,
);

const WORKERS_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Max concurrent `GET /zones/{id}/workers/routes` calls when observing the
 * routes attached to a Worker. Route listing is per-zone, so this fans out
 * with the number of zones the Worker has routes in; unbounded fan-out here
 * is what trips Cloudflare account-level 429 / code 971 throttling (#926).
 */
const WORKER_ROUTE_LIST_CONCURRENCY = 8;

type MetadataHashValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly MetadataHashValue[]
  | { readonly [key: string]: MetadataHashValue };

/**
 * Deeply materialize an arbitrary value into a JSON-stable shape for hashing:
 * unwrap `Redacted` secrets by value, ISO-stringify `Date`s, keep plain
 * objects/arrays/primitives, and drop Effects, functions, `undefined`, and
 * class instances (which don't round-trip through `JSON.stringify`). Redacted
 * values contribute by value, not by reference identity, so two
 * independently-constructed secrets with the same contents hash identically.
 *
 * Effects are dropped, never executed: evaluating one here may require
 * plan-phase context that is not available inside lifecycle operations.
 */
const resolveMetadataHashValue = (value: unknown): Effect.Effect<MetadataHashValue> =>
  Effect.gen(function* () {
    if (Effect.isEffect(value)) {
      return undefined;
    }
    const resolved = Redacted.isRedacted(value) ? Redacted.value(value) : value;

    if (
      resolved === null ||
      Predicate.isString(resolved) ||
      Predicate.isNumber(resolved) ||
      Predicate.isBoolean(resolved)
    ) {
      return resolved;
    }
    if (resolved === undefined || Predicate.isFunction(resolved)) {
      return undefined;
    }
    if (Predicate.isDate(resolved)) {
      return resolved.toISOString();
    }
    if (Array.isArray(resolved)) {
      return yield* Effect.forEach(resolved, (item) => resolveMetadataHashValue(item), {
        concurrency: "unbounded",
      });
    }
    if (Predicate.isObject(resolved)) {
      // Only plain objects round-trip predictably. A class instance would
      // serialize to `{}` (or throw), so drop it rather than hash a lie.
      const prototype = Object.getPrototypeOf(resolved);
      if (prototype !== Object.prototype && prototype !== null) {
        return undefined;
      }
      const entries = yield* Effect.forEach(
        Object.entries(resolved),
        ([key, nested]) =>
          resolveMetadataHashValue(nested).pipe(
            Effect.map((materializedNested) => [key, materializedNested] as const),
          ),
        { concurrency: "unbounded" },
      );
      return Object.fromEntries(entries.filter(([, nested]) => nested !== undefined));
    }
    return undefined;
  });

/**
 * The deploy-time metadata surface of a Worker whose changes must trigger an
 * update but that never touch the bundle/vite/asset-content hashes:
 * compatibility, env/bindings, asset routing config, cache, limits, logpush,
 * observability, placement, subdomain, and tags. See #745.
 */
interface WorkerMetadataHashInput {
  readonly props: WorkerProps;
  readonly bindings: readonly ResourceBinding<Worker["Binding"]>[];
  readonly accountId: string;
  readonly stack: { readonly name: string; readonly stage: string };
  /**
   * The resolved URL a `Worker.URL` (`self_url`) binding lowers into.
   * Included in the hash so external URL changes (an account-subdomain
   * rename, a custom-domain reorder) redeploy the Worker with the fresh
   * value even though props and binding data are unchanged.
   */
  readonly selfUrl?: string;
}

// The asset router config the resource declares (htmlHandling,
// notFoundHandling, ...), minus the local `directory` path (machine-specific,
// would break hash stability across machines) and the precomputed `hash`
// (already compared via `output.hash.assets`). A bare string `assets` is just
// a directory path, so it contributes nothing here.
const workerAssetConfigForHash = (assets: WorkerProps["assets"]) => {
  if (!assets || typeof assets === "string") {
    return undefined;
  }
  const { directory: _directory, ...config } = assets;
  if (Predicate.hasProperty(config, "hash")) {
    const { hash: _hash, ...configWithoutHash } = config;
    return configWithoutHash;
  }
  return config;
};

/**
 * Hash a Worker's deploy-time metadata surface so metadata-only edits are
 * detected by the diff (#745). Previously the update decision compared only
 * the bundle/vite/asset-content hashes, so a change to e.g. a compatibility
 * flag or observability config planned as a noop and silently never deployed.
 */
const resolveWorkerMetadataHash = ({
  props,
  bindings,
  accountId,
  stack,
  selfUrl,
}: WorkerMetadataHashInput): Effect.Effect<string> =>
  resolveMetadataHashValue({
    accountId,
    selfUrl,
    stack: { name: stack.name, stage: stack.stage },
    compatibility: getCompatibility(props),
    // Every `env` entry is lowered into binding data by
    // `bindWorkerAsyncBindings`, including literals and VITE_ values. Hash only
    // that canonical wire representation. Resource-backed env values can be
    // materialized as different attribute projections between reconcile and a
    // later plan; hashing props.env as well would turn those irrelevant shape
    // differences into perpetual updates.
    bindings: bindings.map((binding) => ({ sid: binding.sid, data: binding.data })),
    assets: workerAssetConfigForHash(props.assets),
    cache: props.cache,
    entrypoints: props.entrypoints,
    limits: props.limits,
    logpush: props.logpush,
    observability: props.observability,
    placement: props.placement,
    // The source descriptor is plain JSON data; hashing it means
    // switching providers (or changing provider options) triggers an
    // update even when no hash slot the new source computes differs.
    source: props.source,
    tags: props.tags,
    // Reduce each consumer to its script name: a referenced Worker's other
    // attributes (hash, url, ...) change on every consumer deploy, which
    // would spuriously re-deploy this producer.
    tailConsumers: resolveTailConsumers(props.tailConsumers),
    streamingTailConsumers: resolveTailConsumers(props.streamingTailConsumers),
    workersDev: resolveWorkersDev(props.workersDev),
    // Reduce `version.parent` to the parent's script name: the resolved
    // parent is a full attributes object whose *other* fields (hash, url,
    // ...) change on every parent deploy, which would spuriously re-version
    // this Worker even though nothing about the version itself changed.
    version: props.version
      ? {
          parent: resolveVersionParentName(props.version),
          traffic: props.version.traffic,
          alias: props.version.alias,
          affinity: props.version.affinity,
          message: props.version.message,
          tag: props.version.tag,
        }
      : undefined,
    preview: props.preview
      ? {
          of: resolvePreviewParentName(props.preview),
          name: props.preview.name,
          message: props.preview.message,
          tag: props.preview.tag,
        }
      : undefined,
  }).pipe(Effect.flatMap((metadata) => sha256Object({ metadata })));

export const WorkerProvider = () =>
  ProviderLayer.dual(Worker, {
    live: () => LiveWorkerProvider(),
    // The local runtime deps (workerd, WorkerProxy, LocalRuntimeState)
    // compose INTO the local variant so a live deploy only constructs them
    // if the local provider is actually demanded (e.g. deleting a local
    // dev worker's state row). See ProviderLayer.dual.
    local: () => LocalWorkerProvider().pipe(Layer.provide(localRuntimeServices())),
  });

export const LiveWorkerProvider = () =>
  Provider.effect(
    Worker,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const dotAlchemy = yield* dotAlchemyDirectory;

      // const createScriptSubdomain = yield* workers.createScriptSubdomain;
      // const deleteScript = yield* workers.deleteScript;
      // const getScriptSubdomain = yield* workers.getScriptSubdomain;
      // const getScriptSchedule = yield* workers.getScriptSchedule;
      // const getScriptSettings = yield* workers.getScriptScriptAndVersionSetting;
      // const getSubdomain = yield* workers.getSubdomain;
      // const putScript = yield* workers.putScript;
      // const putScriptSchedule = yield* workers.putScriptSchedule;
      // const putDomain = yield* workers.putDomain;
      // const listDomains = yield* workers.listDomains;
      // const deleteDomain = yield* workers.deleteDomain;
      // const listZones = yield* zones.listZones;
      const telemetry = yield* CloudflareLogs;

      // Account subdomain is invariant for the life of a provider layer —
      // memoize so N Workers (or repeated plan/deploy reads) don't each hit
      // GET /accounts/{id}/workers/subdomain and trip Cloudflare's 429/971
      // throttle (#926). `CLOUDFLARE_WORKERS_SUBDOMAIN` bypasses the lookup
      // entirely when the operator already knows the value.
      const getAccountSubdomain = yield* cachedFunction((accountId: string) =>
        Effect.gen(function* () {
          const configured = yield* CLOUDFLARE_WORKERS_SUBDOMAIN;
          if (Option.isSome(configured) && configured.value !== "") {
            if (!WORKERS_SUBDOMAIN_PATTERN.test(configured.value)) {
              return yield* Effect.die(
                new Error(
                  `Invalid CLOUDFLARE_WORKERS_SUBDOMAIN "${configured.value}": ` +
                    "expected a workers.dev subdomain label (lowercase letters, digits, hyphens)",
                ),
              );
            }
            return configured.value;
          }
          const result = yield* workers.getSubdomain({ accountId });
          return result.subdomain;
        }),
      );

      // Converge the script's workers.dev settings via `POST /subdomain`.
      // The two toggles are independent on the Cloudflare API: `enabled`
      // drives the stable `<name>.<account>.workers.dev` URL and
      // `previews_enabled` the per-version preview URLs.
      const setWorkerSubdomain = Effect.fn(function* (name: string, desired: ResolvedWorkersDev) {
        const { accountId } = yield* yield* CloudflareEnvironment;
        return yield* workers.createScriptSubdomain({
          accountId,
          scriptName: name,
          enabled: desired.enabled,
          previewsEnabled: desired.previewsEnabled,
        });
      });

      const normalizeCrons = (crons: string[] | undefined): string[] =>
        Array.from(new Set(crons ?? []));

      const hasSelfUrlBinding = (bindings: readonly ResourceBinding<Worker["Binding"]>[]) =>
        bindings.some((b) => (b.data.bindings ?? []).some((item) => item.type === "self_url"));

      // Resolve the URL this Worker will be served at — the same formula that
      // produces the `url` attribute (first custom domain in user order, else
      // the workers.dev URL) — usable BEFORE the script upload, so `Worker.URL`
      // bindings can be lowered into plain_text bindings and VITE_*-prefixed
      // env entries can be inlined into the client bundle at build time.
      const resolveSelfUrl = Effect.fn(function* (
        name: string,
        props: WorkerProps,
        accountId: string,
      ) {
        const domain = yield* resolveWorkerDomain(props.domain);
        if (domain) {
          return `https://${domain.name}`;
        }
        if (!resolveWorkersDev(props.workersDev).enabled) {
          return yield* Effect.die(
            `Worker "${name}" binds its own URL (Worker.URL) but has none: the stable workers.dev URL is disabled (workersDev) and no custom domain is configured.`,
          );
        }
        return `https://${name}.${yield* getAccountSubdomain(accountId)}.workers.dev`;
      });

      const getWorkerCrons = Effect.fn(function* (scriptName: string) {
        const { accountId } = yield* yield* CloudflareEnvironment;
        return yield* workers.getScriptSchedule({ accountId, scriptName }).pipe(
          Effect.map((response) =>
            normalizeCrons(response.schedules.map((schedule) => schedule.cron)),
          ),
          Effect.catchTag("WorkerNotFound", () => Effect.succeed([])),
        );
      });

      const reconcileCrons = (
        scriptName: string,
        desired: string[],
        previous: string[],
        session: ScopedPlanStatusSession,
      ) =>
        Effect.gen(function* () {
          const { accountId } = yield* yield* CloudflareEnvironment;
          const live = yield* getWorkerCrons(scriptName);
          const desiredSorted = [...desired].sort();
          const liveSorted = [...live].sort();
          const changed =
            desiredSorted.length !== liveSorted.length ||
            desiredSorted.some((cron, index) => cron !== liveSorted[index]);

          if (!changed) return live;

          if (desired.length > 0 || previous.length > 0 || live.length > 0) {
            yield* session.note(`Reconciling Cron Triggers (${desired.length}) ...`, {
              kind: "status",
            });
          }

          const result = yield* workers
            .putScriptSchedule({ accountId, scriptName, body: desired.map((cron) => ({ cron })) })
            .pipe(
              Effect.retry({
                while: (error) => error._tag === "WorkerNotFound",
                schedule: Schedule.max([Schedule.exponential(200), Schedule.recurs(15)]),
              }),
            );
          return normalizeCrons(result.schedules.map((schedule) => schedule.cron));
        });

      /**
       * Resolve a hostname to a Cloudflare zone id. An explicit pin
       * (`zoneId` / zone name / `{ zoneId }`) wins. Otherwise look the
       * hostname up with {@link resolveZoneId} (`GET /zones?name=` per
       * parent label) — never by listing the account's first page of zones.
       */
      const inferZoneIdForHostname = (
        hostname: string,
        zoneCache: Map<string, string>,
        zone?: ZoneReference,
      ) =>
        Effect.gen(function* () {
          const cacheKey =
            zone === undefined
              ? hostname
              : `${hostname}:${typeof zone === "string" ? zone : zone.zoneId}`;
          const cached = zoneCache.get(cacheKey);
          if (cached) return cached;
          const { accountId } = yield* yield* CloudflareEnvironment;
          const zoneId = yield* resolveZoneId({ accountId, zone, hostname });
          zoneCache.set(cacheKey, zoneId);
          return zoneId;
        });

      const reconcileDomains = (
        scriptName: string,
        desired: string[],
        zone?: ZoneReference,
        previewsEnabled?: boolean,
      ) =>
        Effect.gen(function* () {
          const { accountId } = yield* yield* CloudflareEnvironment;
          // Always query the live state of domains attached to *this*
          // Worker rather than trusting `_previous` from local state.
          // State may have been wiped, populated by another machine, or
          // simply be out of date. Without this we PUT domains that are
          // already registered to this same Worker and Cloudflare
          // returns a confusing "hostname already in use" error.
          const liveAll = yield* workers.listDomains({ accountId, service: scriptName }).pipe(
            Effect.map((r) =>
              (r.result ?? []).flatMap((d) =>
                d.id && d.hostname && d.zoneId
                  ? [
                      {
                        id: d.id,
                        hostname: d.hostname,
                        zoneId: d.zoneId,
                        service: d.service ?? undefined,
                        previewsEnabled: d.previewsEnabled === true,
                      },
                    ]
                  : [],
              ),
            ),
            Effect.orElseSucceed(() => []),
          );

          const desiredSet = new Set(desired);
          const liveByHostname = new Map(liveAll.map((d) => [d.hostname, d]));

          // Detach what's no longer wanted. Use the live list so we
          // don't try to delete domains we no longer track.
          const toRemove = liveAll.filter((d) => !desiredSet.has(d.hostname));
          yield* Effect.forEach(
            toRemove,
            (d) =>
              workers
                .deleteDomain({ accountId, domainId: d.id })
                .pipe(Effect.catchTag("DomainNotFound", () => Effect.void)),
            { concurrency: "unbounded" },
          );

          if (desired.length === 0) return [];

          const zoneCache = new Map<string, string>();

          // Attach `hostname` to this Worker. Skip the PUT entirely if
          // the hostname is already attached to *this* Worker — that's a
          // no-op for Cloudflare and avoids the "already in use" 409.
          // If it's attached to a *different* Worker, refuse with a
          // clear message rather than silently re-routing traffic.
          const attachDomain = Effect.fn(function* (hostname: string) {
            const live = liveByHostname.get(hostname);
            const desiredZoneId =
              zone === undefined
                ? undefined
                : yield* inferZoneIdForHostname(hostname, zoneCache, zone);
            if (
              live &&
              !shouldRecreateWorkerDomainAttachment(live.zoneId, desiredZoneId) &&
              live.previewsEnabled === (previewsEnabled === true)
            ) {
              return { hostname: live.hostname, id: live.id, zoneId: live.zoneId };
            }

            if (live) {
              // Cloudflare cannot change the zone of an existing custom
              // domain in place. Delete only this still-desired attachment,
              // then recreate it below with the explicitly requested zone.
              yield* workers
                .deleteDomain({ accountId, domainId: live.id })
                .pipe(Effect.catchTag("DomainNotFound", () => Effect.void));
            }

            // Not attached to this Worker — but it could still belong
            // to another Worker. Check before we try to PUT so we can
            // emit a helpful error instead of the raw 409.
            const otherOwner = yield* workers.listDomains({ accountId, hostname }).pipe(
              Effect.map((r) =>
                (r.result ?? []).find((d) => d.hostname === hostname && d.service !== scriptName),
              ),
              Effect.orElseSucceed(() => undefined),
            );
            if (otherOwner?.id) {
              return yield* Effect.die(
                new Error(
                  `Cannot attach hostname '${hostname}' to Worker '${scriptName}': ` +
                    `it is already attached to Worker '${otherOwner.service ?? "<unknown>"}'. ` +
                    `Detach it from that Worker first, or pick a different hostname.`,
                ),
              );
            }

            const zoneId = desiredZoneId ?? (yield* inferZoneIdForHostname(hostname, zoneCache));
            // Same eventual-consistency window as `setWorkerSubdomain`:
            // PUT /accounts/.../workers/domains right after `putScript`
            // can return `WorkerNotFound` until Cloudflare's script
            // registry has propagated. Retry on that specific tag.
            const res = yield* workers
              .putDomain({
                accountId,
                hostname,
                service: scriptName,
                zoneId,
                // Private-beta field — only send it when the user opted
                // into custom-domain Previews. Omitting it keeps the
                // public PUT /workers/domains body unchanged for everyone
                // else.
                ...(previewsEnabled === true ? { previewsEnabled: true } : {}),
              })
              .pipe(
                Effect.retry({
                  while: (error) => error._tag === "WorkerNotFound",
                  schedule: Schedule.max([Schedule.exponential(200), Schedule.recurs(15)]),
                }),
                Effect.retry({
                  while: (error) => error._tag === "HostnameAlreadyInUse",
                  schedule: workerDomainConflictSchedule,
                }),
              );
            return { hostname, id: res.id ?? "", zoneId: res.zoneId ?? zoneId };
          });

          const applied = yield* Effect.forEach(desired, attachDomain, {
            concurrency: "unbounded",
          });
          return applied;
        });

      // The preview URL of the Worker's *current* version:
      // `https://<version-prefix>-<name>.<subdomain>.workers.dev`, where the
      // prefix is the first 8 characters of the version id (read from the
      // latest deployment's majority version). Resolves to `undefined` when
      // no deployment is visible yet — callers treat the preview URL as
      // best-effort. Only consulted in previews-only mode
      // (`workersDev: { enabled: false, previewsEnabled: true }`), where it
      // is the Worker's only workers.dev surface.
      const getPreviewUrl = Effect.fn(function* (scriptName: string, accountSubdomain: string) {
        const { accountId } = yield* yield* CloudflareEnvironment;
        const deployments = yield* workers.listScriptDeployments({ accountId, scriptName }).pipe(
          Effect.map((response) => response.deployments ?? []),
          Effect.orElseSucceed(() => []),
        );
        const latest = [...deployments].sort((a, b) => b.createdOn.localeCompare(a.createdOn))[0];
        const version = latest?.versions?.reduce(
          (max, candidate) =>
            max === undefined || candidate.percentage > max.percentage ? candidate : max,
          undefined as { percentage: number; versionId: string } | undefined,
        );
        if (!version?.versionId) return undefined;
        return `https://${version.versionId.slice(0, 8)}-${scriptName}.${accountSubdomain}.workers.dev`;
      });

      const computeStableWorkerUrls = Effect.fn(function* (params: {
        scriptName: string;
        workersDev: ResolvedWorkersDev;
        domain: ResolvedWorkerDomain | undefined;
      }) {
        const { workersDev, domain, scriptName } = params;
        const urls: string[] = [];
        if (domain) {
          urls.push(
            `https://${domain.name}`,
            ...domain.aliases.map((hostname) => `https://${hostname}`),
          );
        }
        if (workersDev.enabled) {
          const { accountId } = yield* yield* CloudflareEnvironment;
          const accountSubdomain = yield* getAccountSubdomain(accountId);
          urls.push(`https://${scriptName}.${accountSubdomain}.workers.dev`);
        }
        return urls;
      });

      /**
       * Assemble every URL a deployed, script-owning Worker serves at, most
       * significant first — the first entry becomes the `url` attribute:
       *
       * 1. `https://<domain.name>` — the canonical custom domain
       * 2. aliases, in declared order
       * 3. the stable workers.dev URL (`workersDev.enabled`)
       * 4. preview URLs of the version this deploy uploaded (gradual
       *    rollouts), or — in previews-only mode — the current version's
       *    preview URL, which is then the only workers.dev surface
       *
       * Redirect hostnames never appear: they don't serve the Worker.
       * (Version workers don't use this — their `urls` are their preview
       * URLs, assembled in `putWorkerVersion`.)
       */
      const computeWorkerUrls = Effect.fn(function* (params: {
        scriptName: string;
        workersDev: ResolvedWorkersDev;
        domain: ResolvedWorkerDomain | undefined;
        /** the version uploaded by this deploy (self-rollout), if any */
        uploadedVersionId?: string;
        /** user-provided `version.alias` attached to the uploaded version */
        uploadedVersionAlias?: string;
      }) {
        const urls = yield* computeStableWorkerUrls(params);
        return [...urls, ...(yield* computePreviewUrls(params))];
      });

      /**
       * The preview URLs a Worker serves at (step 4 of
       * {@link computeWorkerUrls}). `read` uses it too, so a deploy's `urls`
       * read back unchanged and don't report drift.
       */
      const computePreviewUrls = Effect.fn(function* (params: {
        scriptName: string;
        workersDev: Pick<ResolvedWorkersDev, "enabled" | "previewsEnabled">;
        uploadedVersionId?: string;
        uploadedVersionAlias?: string;
      }) {
        const { workersDev, scriptName } = params;
        if (!workersDev.previewsEnabled) return [];
        const { accountId } = yield* yield* CloudflareEnvironment;
        const accountSubdomain = yield* getAccountSubdomain(accountId);
        const urls: string[] = [];
        if (params.uploadedVersionId !== undefined) {
          if (params.uploadedVersionAlias !== undefined) {
            urls.push(
              `https://${params.uploadedVersionAlias}-${scriptName}.${accountSubdomain}.workers.dev`,
            );
          }
          urls.push(
            `https://${params.uploadedVersionId.split("-")[0]}-${scriptName}.${accountSubdomain}.workers.dev`,
          );
        } else if (!workersDev.enabled) {
          const previewUrl = yield* getPreviewUrl(scriptName, accountSubdomain);
          if (previewUrl) urls.push(previewUrl);
        }
        return urls;
      });

      /**
       * Converge the rules a Worker owns (descriptions starting with
       * `prefix`) in a zone's shared phase entrypoint, one rule at a time:
       * create each desired rule that's missing and delete each owned rule
       * nothing desires, by rule id. Every other rule in the entrypoint is
       * never written. Replacing the whole phase instead loses updates when
       * two Workers converge the same zone at once: each writes back the
       * other's rules as it last read them, so a rule one of them just
       * removed comes back.
       */
      const syncOwnedPhaseRules = Effect.fn(function* <
        Rule extends { readonly description: string; readonly expression: string },
      >(params: {
        zoneId: string;
        phase: "http_request_dynamic_redirect" | "http_request_late_transform";
        prefix: string;
        desired: ReadonlyArray<Rule>;
        /** Whether an owned rule with the same description and expression is `rule`. */
        matches: (existing: PhaseRule, rule: Rule) => boolean;
      }) {
        const { zoneId, phase } = params;
        const entrypoint = yield* (
          rulesets
            .getPhasForZone({ zoneId, rulesetPhase: phase })
            // Only a missing entrypoint means no rules yet. Any other failure
            // stops here rather than treating the phase as empty.
            .pipe(Effect.catchTag("RulesetNotFound", () => Effect.undefined))
        );
        if (entrypoint === undefined) {
          if (params.desired.length === 0) return;
          yield* rulesets.putPhasForZone({
            zoneId,
            rulesetPhase: phase,
            rules: [...params.desired] as unknown as PutZoneRedirectRules,
          });
          return;
        }
        const owned = (entrypoint.rules ?? []).filter((rule) =>
          (rule.description ?? "").startsWith(params.prefix),
        );
        const kept = new Set<string>();
        const missing: Rule[] = [];
        for (const rule of params.desired) {
          const match = owned.find(
            (existing) =>
              !kept.has(existing.id ?? "") &&
              existing.description === rule.description &&
              existing.expression === rule.expression &&
              params.matches(existing, rule),
          );
          if (match?.id) kept.add(match.id);
          else missing.push(rule);
        }
        for (const rule of missing) {
          yield* rulesets.createRuleForZone({
            zoneId,
            rulesetId: entrypoint.id,
            body: rule as unknown as rulesets.CreateRuleForZoneRequest["body"],
          });
        }
        for (const existing of owned) {
          if (existing.id === undefined || existing.id === null || kept.has(existing.id)) continue;
          yield* rulesets
            .deleteRuleForZone({ zoneId, rulesetId: entrypoint.id, ruleId: existing.id })
            .pipe(Effect.catchTag("RulesetRuleNotFound", () => Effect.void));
        }
      });

      /**
       * Converge the redirect rules for a Worker's `domain.redirects` in
       * each affected zone's `http_request_dynamic_redirect` phase
       * entrypoint. Rules are identified by a
       * `alchemy:worker:<script>:redirect:<host>` description; only our own
       * rules are added/removed — every other rule in the shared entrypoint
       * ruleset passes through untouched. Zones that previously held our
       * rules but no longer should (removed redirects, removed domain) are
       * cleaned the same way.
       */
      const reconcileRedirectRules = Effect.fn(function* (params: {
        scriptName: string;
        domain: ResolvedWorkerDomain | undefined;
        /** hostname → zoneId for every currently-attached custom domain */
        zoneIdByHostname: ReadonlyMap<string, string>;
        /** redirect hostnames from previous state (for zone cleanup) */
        previousRedirects: readonly string[];
      }) {
        const prefix = `alchemy:worker:${params.scriptName}:redirect:`;
        const desired = params.domain?.redirects ?? [];
        const targetName = params.domain?.name;
        // Zones to touch: every zone hosting a desired redirect, plus every
        // zone that hosted one before (so removals converge). A hostname
        // missing from the attached-domain map — the domain list lags a
        // fresh attach, or the domain is already detached — is looked up by
        // name, so its rule is still removed. Hostnames whose zone can't be
        // resolved at all are skipped: dead config at worst, never a failed
        // destroy.
        const zoneIds = new Set<string>();
        const zoneCache = new Map<string, string>();
        for (const hostname of [...desired, ...params.previousRedirects]) {
          const zoneId =
            params.zoneIdByHostname.get(hostname) ??
            (yield* inferZoneIdForHostname(hostname, zoneCache, params.domain?.zone).pipe(
              Effect.orElseSucceed(() => undefined),
            ));
          if (zoneId) zoneIds.add(zoneId);
        }
        if (zoneIds.size === 0) return;
        for (const zoneId of zoneIds) {
          const ourDesired = desired
            .filter((hostname) => params.zoneIdByHostname.get(hostname) === zoneId)
            .map((hostname) => ({
              action: "redirect" as const,
              expression: `http.host eq "${hostname}"`,
              description: `${prefix}${hostname}`,
              enabled: true,
              actionParameters: {
                fromValue: {
                  statusCode: 301,
                  preserveQueryString: true,
                  targetUrl: {
                    expression: `concat("https://${targetName}", http.request.uri.path)`,
                  },
                },
              },
            }));
          // Compare the redirect target too: a changed canonical `name`
          // keeps each rule's description and match expression. Fields are
          // compared one by one because the read fills unset fields with
          // `null`.
          yield* syncOwnedPhaseRules({
            zoneId,
            phase: "http_request_dynamic_redirect",
            prefix,
            desired: ourDesired,
            matches: (existing, rule) => {
              const fromValue =
                existing.action === "redirect"
                  ? (
                      existing as {
                        actionParameters?: {
                          fromValue?: {
                            statusCode?: number | null;
                            preserveQueryString?: boolean | null;
                            targetUrl?: { expression?: string | null } | null;
                          } | null;
                        } | null;
                      }
                    ).actionParameters?.fromValue
                  : undefined;
              const want = rule.actionParameters.fromValue;
              return (
                fromValue?.targetUrl?.expression === want.targetUrl.expression &&
                fromValue?.statusCode === want.statusCode &&
                fromValue?.preserveQueryString === want.preserveQueryString
              );
            },
          });
        }
      });

      /**
       * Converge the version-affinity transform rules (`version.affinity`)
       * in each serving zone's `http_request_late_transform` phase
       * entrypoint: `rewrite` rules that fill the
       * `Cloudflare-Workers-Version-Key` header from the configured source,
       * scoped to the Worker's hostnames in that zone. Rules are identified
       * by an `alchemy:worker:<script>:affinity` description prefix; only
       * our own rules are added/updated/removed — every other rule in the
       * shared entrypoint passes through untouched. Zones that previously
       * held our rules but no longer should (affinity removed, zone no
       * longer served) are cleaned the same way. Returns the zone ids now
       * holding rules, for persistence in `affinityZoneIds`.
       */
      const reconcileAffinityRules = Effect.fn(function* (params: {
        scriptName: string;
        /** `undefined` removes every rule (affinity removed / delete). */
        desired:
          | {
              affinity: ResolvedVersionAffinity;
              hostsByZone: ReadonlyMap<string, AffinityZoneHost[]>;
            }
          | undefined;
        /** zone ids holding rules per previous state (for cleanup). */
        previousZoneIds: readonly string[];
      }) {
        const prefix = affinityRulePrefix(params.scriptName);
        const zoneIds = new Set([
          ...(params.desired?.hostsByZone.keys() ?? []),
          ...params.previousZoneIds,
        ]);
        for (const zoneId of zoneIds) {
          const hosts = params.desired?.hostsByZone.get(zoneId);
          const ourDesired =
            params.desired !== undefined && hosts !== undefined
              ? buildAffinityZoneRules(params.scriptName, params.desired.affinity, hosts)
              : [];
          yield* syncOwnedPhaseRules({
            zoneId,
            phase: "http_request_late_transform",
            prefix,
            desired: ourDesired.map((rule) => ({
              action: "rewrite" as const,
              description: rule.description,
              enabled: true,
              expression: rule.expression,
              actionParameters: {
                headers: { [AFFINITY_HEADER]: { operation: "set", expression: rule.value } },
              },
            })),
            // The header-value expression of an existing rewrite rule.
            // `headers` is an untyped wire record:
            // `{ "<Header-Name>": { operation, expression | value } }`.
            matches: (existing, rule) => {
              const headers = (
                existing as {
                  actionParameters?: { headers?: Record<string, unknown> | null } | null;
                }
              ).actionParameters?.headers;
              const header = headers?.[AFFINITY_HEADER] as { expression?: unknown } | undefined;
              return (
                header?.expression === rule.actionParameters.headers[AFFINITY_HEADER].expression
              );
            },
          });
        }
        return [...(params.desired?.hostsByZone.keys() ?? [])].sort();
      });

      type NormalizedWorkerRoute = { pattern: string; zoneId: string };

      // Derive a concrete hostname inside the zone from a route pattern so
      // zone inference can walk the DNS label hierarchy. A wildcard label
      // (`*.example.com/*`) is replaced with a stand-in label — only the
      // parent labels matter for finding the zone.
      const hostnameFromPattern = (pattern: string): string => {
        const hostPart = pattern.split("/")[0] ?? pattern;
        return hostPart.startsWith("*.") ? `routes.${hostPart.slice(2)}` : hostPart;
      };

      // Resolve each route's zone to a concrete zone id: an explicit
      // `zoneId` wins, then `zone` / `zoneName` via `resolveZoneId`, and
      // finally inference from the pattern's hostname. Duplicate
      // `(zoneId, pattern)` pairs are dropped — Cloudflare enforces one
      // route per pattern per zone.
      const normalizeRoutes = (routes: WorkerRouteConfig[] | undefined) =>
        Effect.gen(function* () {
          if (!routes?.length) return [] as NormalizedWorkerRoute[];
          const { accountId } = yield* yield* CloudflareEnvironment;
          const zoneCache = new Map<string, string>();
          const normalized: NormalizedWorkerRoute[] = [];
          const seen = new Set<string>();
          for (const route of routes) {
            const pattern = route.pattern.trim();
            const zoneId = route.zoneId
              ? route.zoneId
              : route.zone || route.zoneName
                ? yield* resolveZoneId({
                    accountId,
                    zone: route.zone ?? route.zoneName!,
                    hostname: hostnameFromPattern(pattern),
                  })
                : yield* inferZoneIdForHostname(hostnameFromPattern(pattern), zoneCache);
            const key = routeKey({ pattern, zoneId });
            if (seen.has(key)) continue;
            seen.add(key);
            normalized.push({ pattern, zoneId });
          }
          return normalized;
        });

      // List the routes attached to `scriptName` across the given zones.
      // Routes without an id/pattern or owned by another script are
      // ignored. Zones the token can't read are skipped rather than
      // failing the whole listing.
      const listWorkerRoutesInZones = (scriptName: string, zoneIds: readonly string[]) => {
        const uniqueZoneIds = Array.from(new Set(zoneIds));
        if (uniqueZoneIds.length === 0) {
          return Effect.succeed([] as Worker["Attributes"]["routes"]);
        }

        const routesByZone = Effect.forEach(
          uniqueZoneIds,
          (zoneId) =>
            workers.listRoutes({ zoneId }).pipe(
              Effect.map((response): Worker["Attributes"]["routes"] =>
                (response.result ?? []).flatMap((route) =>
                  route.id && route.pattern && route.script === scriptName
                    ? [
                        {
                          id: route.id,
                          pattern: route.pattern,
                          zoneId,
                          url: routePatternUrl(route.pattern),
                        },
                      ]
                    : [],
                ),
              ),
              Effect.orElseSucceed(() => []),
            ),
          // Bounded: this issues one request per zone, so a Worker with routes
          // spread across many zones would otherwise burst the account's whole
          // API budget in a single tick (#926).
          { concurrency: WORKER_ROUTE_LIST_CONCURRENCY },
        );

        return Effect.map(routesByZone, (routes) => routes.flat());
      };

      // Observe the routes attached to `scriptName` in the zones Alchemy
      // already associates with this Worker.
      //
      // This used to enumerate every zone on the account and then list routes
      // in each one. Routes are zone-scoped with no account-level enumeration
      // API, so that costs O(zones) requests on *every* Worker read — on an
      // account with a few hundred zones a couple of plan/deploy cycles
      // exhausts Cloudflare's per-user API budget and unrelated calls start
      // coming back 429 / code 971 (#926).
      //
      // `reconcileRoutes` already scopes itself to the zones implied by
      // `desired ∪ previous` rather than sweeping the account, so `read` now
      // uses the same bounded zone set: the zones of the routes already
      // recorded in state. The blind spot this introduces — a route added out
      // of band in a zone this Worker has never had a route in — is the one
      // `reconcileRoutes` already has.
      const readWorkerRoutes = (
        scriptName: string,
        knownRoutes: Worker["Attributes"]["routes"] | undefined,
      ) =>
        listWorkerRoutesInZones(
          scriptName,
          (knownRoutes ?? []).map((route) => route.zoneId),
        ).pipe(Effect.map((routes) => orderObservedWorkerRoutes(routes, knownRoutes)));

      // Converge the zone routes attached to `scriptName` to `desired`.
      // Observed cloud state (not `previous`) is the diff baseline —
      // `previous` only contributes zone ids so routes moved out of a zone
      // are still cleaned up after state loss or an interrupted apply.
      const reconcileRoutes = (
        scriptName: string,
        desired: NormalizedWorkerRoute[],
        previous: Worker["Attributes"]["routes"],
      ) =>
        Effect.gen(function* () {
          const zoneIds = Array.from(
            new Set([
              ...desired.map((route) => route.zoneId),
              ...previous.map((route) => route.zoneId),
            ]),
          );
          const liveAll = yield* listWorkerRoutesInZones(scriptName, zoneIds);
          const desiredKeys = new Set(desired.map(routeKey));
          const liveByKey = new Map(liveAll.map((route) => [routeKey(route), route]));

          const toRemove = liveAll.filter((route) => !desiredKeys.has(routeKey(route)));
          yield* Effect.forEach(
            toRemove,
            (route) =>
              workers
                .deleteRoute({ zoneId: route.zoneId, routeId: route.id })
                .pipe(Effect.catchTag("RouteNotFound", () => Effect.void)),
            { concurrency: "unbounded" },
          );

          if (desired.length === 0) return [];

          const attachRoute = Effect.fn(function* (route: NormalizedWorkerRoute) {
            const existing = liveByKey.get(routeKey(route));
            if (existing) return existing;

            const zoneRoutes = yield* workers.listRoutes({ zoneId: route.zoneId }).pipe(
              Effect.map((response) => response.result ?? []),
              Effect.orElseSucceed(() => []),
            );
            const otherOwner = zoneRoutes.find(
              (candidate) =>
                candidate.pattern === route.pattern &&
                candidate.script &&
                candidate.script !== scriptName,
            );
            if (otherOwner) {
              return yield* Effect.die(
                new Error(
                  `Cannot attach route '${route.pattern}' to Worker '${scriptName}': ` +
                    `it is already attached to Worker '${otherOwner.script}'. ` +
                    `Remove it from that Worker first, or pick a different pattern.`,
                ),
              );
            }

            // A duplicate-pattern failure means another actor (or a crashed
            // previous reconcile) created the route between our observation
            // and now — re-list and converge if it points at this script.
            const created = yield* workers
              .createRoute({ zoneId: route.zoneId, pattern: route.pattern, script: scriptName })
              .pipe(
                // Same eventual-consistency window as `putDomain`: creating
                // a route right after `putScript` can race Cloudflare's
                // script registry, which rejects with code 10019 ("Cannot
                // configure a route for a Worker which does not exist") —
                // typed as `RouteScriptNotFound` via the createRoute patch.
                Effect.retry({
                  while: (error) => error._tag === "RouteScriptNotFound",
                  schedule: Schedule.max([Schedule.exponential(200), Schedule.recurs(15)]),
                }),
                Effect.catchTag("InvalidRoute", (originalError) =>
                  Effect.gen(function* () {
                    const match = yield* workers.listRoutes({ zoneId: route.zoneId }).pipe(
                      Effect.map((response) =>
                        (response.result ?? []).find(
                          (candidate) =>
                            candidate.pattern === route.pattern && candidate.script === scriptName,
                        ),
                      ),
                      Effect.orElseSucceed(() => undefined),
                    );
                    if (!match?.id) {
                      return yield* originalError;
                    }
                    return { id: match.id, pattern: match.pattern };
                  }),
                ),
              );
            return {
              id: created.id,
              pattern: created.pattern,
              zoneId: route.zoneId,
              url: routePatternUrl(created.pattern),
            };
          });

          return yield* Effect.forEach(desired, attachRoute, { concurrency: "unbounded" });
        });

      const createAlchemyWorkerTags = (id: string) => [
        `alchemy:stack:${stack.name}`,
        `alchemy:stage:${stack.stage}`,
        `alchemy:id:${id}`,
      ];

      const hasAlchemyWorkerTags = (id: string, tags: readonly string[] | undefined) => {
        const actualTags = new Set(tags ?? []);
        return createAlchemyWorkerTags(id).every((tag) => actualTags.has(tag));
      };

      /**
       * Resolve the source script of a declared Durable Object transfer for
       * a class that is new to `selfScriptName`. `sources` is the
       * `transferredFrom` host history: each entry names a former host either
       * by *physical script name* or by *Worker logical id* in this stack +
       * stage (matched via the `alchemy:id:`/stack/stage ownership tags).
       * The namespace is transferred from whichever listed host currently
       * holds a same-class namespace; when none does (fresh stage, or every
       * transfer already completed) this returns `undefined` and the caller
       * creates the class fresh — the declaration is inert and safe to keep.
       * More than one match (e.g. an orphaned script from a `name` change)
       * fails with {@link AmbiguousDurableObjectTransfer} rather than
       * guessing whose data to move.
       */
      const resolveTransferSource = Effect.fn(function* (params: {
        accountId: string;
        selfScriptName: string;
        logicalId: string;
        className: string;
        sources: readonly string[];
        observedNamespaces: readonly ObservedDurableObjectNamespace[];
      }) {
        if (params.sources.length === 0) {
          return undefined;
        }
        // The class already lives here — e.g. a transfer committed by an
        // earlier deploy that stopped before its final upload. Nothing to
        // move.
        if (
          params.observedNamespaces.some(
            (ns) => ns.script === params.selfScriptName && ns.class === params.className,
          )
        ) {
          return undefined;
        }
        const observedScripts = yield* workers.listScripts
          .items({ accountId: params.accountId })
          .pipe(Stream.runCollect);
        const logicalSources = new Set(
          observedScripts.flatMap((script) =>
            script.id != null &&
            params.sources.some((source) => hasAlchemyWorkerTags(source, script.tags ?? []))
              ? [script.id]
              : [],
          ),
        );
        // Direct names remain candidates even when both listings omit the script.
        const candidates = new Set([
          ...params.sources,
          ...logicalSources,
          ...params.observedNamespaces.flatMap((ns) =>
            ns.class === params.className ? [ns.script] : [],
          ),
        ]);
        const matched: string[] = [];
        for (const script of candidates) {
          if (script === params.selfScriptName) continue;
          // A same-class namespace alone does not identify a declared source.
          const knownSource =
            logicalSources.has(script) ||
            (params.sources.includes(script) &&
              (observedScripts.some((observed) => observed.id === script) ||
                params.observedNamespaces.some((ns) => ns.script === script)));
          const settings = yield* getScriptSettings(params.accountId, script, undefined).pipe(
            Effect.catchTags({
              WorkerNotFound: (error) => (knownSource ? Effect.fail(error) : Effect.undefined),
              WorkerHasNoVersions: (error) =>
                knownSource || params.sources.includes(script)
                  ? Effect.fail(error)
                  : Effect.undefined,
            }),
          );
          if (
            settings === undefined ||
            (!params.sources.includes(script) &&
              !logicalSources.has(script) &&
              !params.sources.some((source) => hasAlchemyWorkerTags(source, settings.tags ?? [])))
          ) {
            continue;
          }
          const localBinding = settings.bindings?.find(
            (binding) =>
              binding.type === "durable_object_namespace" &&
              binding.className === params.className &&
              (binding.scriptName == null || binding.scriptName === script),
          );
          const namespaceId =
            localBinding?.type === "durable_object_namespace"
              ? (localBinding.namespaceId ?? undefined)
              : undefined;
          const findNamespace = (namespaces: typeof params.observedNamespaces) =>
            namespaces.find((ns) =>
              namespaceId === undefined
                ? ns.script === script && ns.class === params.className
                : ns.id === namespaceId,
            );
          let namespace = findNamespace(params.observedNamespaces);
          if (
            namespace === undefined &&
            (localBinding !== undefined ||
              Object.values(getDurableObjectTagMap(settings.tags ?? [])).includes(params.className))
          ) {
            // A known source namespace must be located, not replaced with a fresh one.
            namespace = yield* listDurableObjectNamespaces(params.accountId).pipe(
              Effect.flatMap((namespaces) => {
                const namespace = findNamespace(namespaces);
                return namespace
                  ? Effect.succeed(namespace)
                  : Effect.fail(
                      new MissingDurableObjects({
                        scriptName: script,
                        expected: [params.className],
                      }),
                    );
              }),
              Effect.retry({
                while: (error) => error._tag === "MissingDurableObjects",
                schedule: Schedule.spaced("2 seconds"),
                times: 5,
              }),
              // The `alchemy:dos:` tag alone is stale on a *former* host: after
              // a `transferred_classes` migration Cloudflare rewrites the old
              // host's local binding to a className-less reference to the moved
              // namespace (left dangling once the new host is deleted), but the
              // former host's tags are only rewritten on its next deploy. Such a
              // script no longer hosts the class — it is not a transfer source.
              // Under `exports` the binding keeps its class name and is
              // repointed at the new host instead.
              Effect.catchTag("MissingDurableObjects", (error) =>
                localBinding === undefined &&
                settings.bindings?.some(
                  (binding) =>
                    binding.type === "durable_object_namespace" &&
                    ((!binding.className &&
                      (binding.scriptName == null || binding.scriptName === script)) ||
                      (binding.className === params.className &&
                        binding.scriptName != null &&
                        binding.scriptName !== script)),
                )
                  ? Effect.undefined
                  : Effect.fail(error),
              ),
            );
          }
          if (namespace?.script === script && namespace.class === params.className) {
            matched.push(script);
          }
        }
        if (matched.length > 1) {
          return yield* new AmbiguousDurableObjectTransfer({
            scriptName: params.selfScriptName,
            logicalId: params.logicalId,
            className: params.className,
            sources: matched,
          });
        }
        return matched[0];
      });

      const getDurableObjects = (bindings: readonly WorkerSettingsBinding[] | null | undefined) => {
        const namespaces = Object.fromEntries(
          (bindings ?? []).flatMap((binding) =>
            binding.type === "durable_object_namespace" && binding.className && binding.namespaceId
              ? [[binding.className, binding.namespaceId]]
              : [],
          ),
        );
        return namespaces;
      };

      const isSecretBinding = (binding: { type: string }) =>
        binding.type === "secret_text" || binding.type === "secret_key";

      const getSecretNames = (
        bindings: readonly { type: string; name: string }[] | null | undefined,
      ) =>
        (bindings ?? [])
          .filter(isSecretBinding)
          .map((binding) => binding.name)
          .sort();

      const getExpectedDurableObjectClassNames = (
        bindings: readonly WorkerBinding[] | undefined,
        workerName: string,
      ) =>
        Array.from(
          new Set(
            bindings?.flatMap((binding) =>
              binding.type === "durable_object_namespace" &&
              binding.className &&
              (binding.scriptName === undefined || binding.scriptName === workerName)
                ? [binding.className]
                : [],
            ) ?? [],
          ),
        );

      const getWorkerSettingsWithDurableObjects = Effect.fn(function* (
        scriptName: string,
        expectedClassNames: readonly string[],
        dispatchNamespace?: string,
      ) {
        const { accountId } = yield* yield* CloudflareEnvironment;
        return yield* getScriptSettings(accountId, scriptName, dispatchNamespace).pipe(
          Effect.flatMap((settings) => {
            const namespaces = getDurableObjects(settings.bindings);
            const missing = expectedClassNames.filter((className) => !namespaces[className]);
            if (missing.length > 0) {
              return Effect.fail(new MissingDurableObjects({ scriptName, expected: missing }));
            }
            return Effect.succeed({ settings, durableObjectNamespaces: namespaces });
          }),
          Effect.retry({
            // `MissingDurableObjects`: the DO bindings haven't
            // surfaced in the version settings yet. `WorkerHasNoVersions` /
            // `WorkerNotFound`: right after the first `putScript`, the
            // version-settings read can race the script registry — under a
            // busy account this read can briefly 404 with "has no versions"
            // (or the worker itself as not-yet-found) before the upload
            // propagates. All three are eventual-consistency blips.
            while: (error) =>
              error._tag === "MissingDurableObjects" ||
              error._tag === "WorkerHasNoVersions" ||
              error._tag === "WorkerNotFound" ||
              error._tag === "DispatchNamespaceScriptNotFound" ||
              error._tag === "DispatchNamespaceNotFound",
            // Capped at 2s between attempts (~35s in all): an uncapped
            // exponential over 20 attempts waits ~29 hours on the last one.
            schedule: Schedule.min([Schedule.exponential(100), Schedule.spaced("2 seconds")]),
            times: 20,
          }),
        );
      });

      const prepareAssets = Effect.fn(function* (assets: WorkerProps["assets"]) {
        if (!assets) {
          return undefined;
        }

        if (typeof assets === "object" && "hash" in assets) {
          const { hash: _, ...config } = assets;
          return yield* readAssets(config);
        }

        // Framework sources supply the directory; routing-only config has no files to read.
        if (typeof assets === "object" && assets.directory === undefined) {
          return undefined;
        }

        // Handle string path or AssetsProps
        return yield* readAssets(typeof assets === "string" ? { directory: assets } : assets);
      });

      const prepareAssetsAndBundle = (
        id: string,
        fqn: string,
        workerName: string,
        props: WorkerProps,
        opts: { skipAssetsRead?: boolean; selfUrl?: string } = {},
      ) =>
        Effect.gen(function* () {
          // Assets-only Worker: no entry module at all. The script PUT goes
          // out with no modules and no main_module — Cloudflare's asset
          // layer serves every request and applies `notFoundHandling`
          // (including SPA fallback) itself, exactly like Wrangler's
          // assets-only deploys.
          if (isAssetsOnly(props)) {
            if (!props.assets) {
              return yield* Effect.die(
                new Error(
                  `Worker "${id}" has no main, script, or assets. Provide an entry module (main / script) or an assets directory to deploy an assets-only Worker.`,
                ),
              );
            }
            return {
              assets: opts.skipAssetsRead ? undefined : yield* prepareAssets(props.assets),
              bundle: undefined,
              input: undefined,
              additionalWorkspaces: undefined,
            };
          }
          // Every other Worker builds through its source provider (see
          // `resolveSource`): it supplies the bundle, optionally its own
          // assets (framework and vite builds), and the hash slots it owns.
          // The props-level `assets` directory is read here for sources
          // that don't own assets.
          const source = yield* resolveSource(props);
          const ctx = makeSourceContext({
            dotAlchemy,
            id,
            fqn,
            workerName,
            // Literals replace `Worker.URL` and env-bound Effects; bindings
            // stay, so a source can still read them (Vinext's KV cache).
            props: {
              ...props,
              env: { ...props.env, ...(yield* resolveBuildEnv(props.env, opts.selfUrl)) },
            },
            compatibility: getCompatibility(props),
            stack: { name: stack.name, stage: stack.stage },
            selfUrl: opts.selfUrl,
          });
          const [output, propsAssets] = yield* Effect.all(
            [
              source.build(ctx),
              source.ownsAssets || opts.skipAssetsRead
                ? Effect.undefined
                : prepareAssets(props.assets),
            ],
            { concurrency: "unbounded" },
          );
          return {
            assets: output.assets ?? propsAssets,
            bundle: output.bundle,
            input: output.hash.input,
            additionalWorkspaces: output.hash.additionalWorkspaces,
          };
        }).pipe(
          Effect.map(({ assets, bundle, input, additionalWorkspaces }) => ({
            assets,
            bundle: {
              main: bundle?.files[0].path,
              files: bundle?.files.map(
                (file) =>
                  new File([file.content as BlobPart], file.path, {
                    type: contentTypeForModule(file.path, file.type),
                  }),
              ),
            },
            hash: {
              assets: assets?.hash,
              bundle: bundle?.hash,
              input,
              additionalWorkspaces,
            } satisfies Worker["Attributes"]["hash"],
          })),
        );

      const normalizePrebuiltAssets = (
        assets: WorkerProps["assets"],
        output: Worker["Attributes"] | undefined,
      ) => {
        // An explicitly-undefined `hash` (`{ directory, hash: maybe }`) is
        // the hash-less shape, not a supplied hash — the same rule
        // `assetsChanged` applies during diff. Without the `undefined` check
        // a greenfield create (`output === undefined`) compares `undefined
        // === undefined`, sets `skip`, and uploads a Worker with no assets.
        if (!Predicate.hasProperty(assets, "hash") || assets.hash === undefined) {
          return undefined;
        }
        // `base` shapes the uploaded manifest paths (see `readAssets`); it
        // is alchemy-only and must not leak into the API's asset config.
        const { directory, hash, base, ...config } = assets;
        // `base` re-keys the manifest without changing the build output, so
        // a caller-supplied hash alone would let the skip path carry a
        // stale root-keyed manifest forward across a `base` change. Salt
        // the stored/compared hash with the prefix; unprefixed deploys keep
        // their existing hashes.
        const pathPrefix = getAssetsPathPrefix(base);
        const effectiveHash = pathPrefix ? `${hash}#base=${pathPrefix}` : hash;
        return {
          directory,
          config,
          hash: effectiveHash,
          skip: effectiveHash === output?.hash?.assets,
        };
      };

      /**
       * Merge `Worker["Binding"].env` from active bindings into `news.env`.
       * Stack-level `worker.bind({ env })` is how a later resource (webhook
       * secret, etc.) attaches env without the Worker init depending on it.
       */
      const secretTextFromEnvValue = (value: unknown): string | undefined => {
        if (Redacted.isRedacted(value)) {
          const inner = Redacted.value(value);
          return typeof inner === "string" ? inner : undefined;
        }
        if (isRedactedMarker(value) && typeof value.value === "string") {
          return value.value;
        }
        return undefined;
      };

      const newsWithBoundEnv = (
        news: WorkerProps,
        bindings: readonly ResourceBinding<Worker["Binding"]>[],
      ): { news: WorkerProps; boundKeys: string[] } => {
        const bound: Record<string, any> = {};
        for (const binding of bindings) {
          if ((binding as { action?: string }).action === "delete") continue;
          if (binding.data?.env) Object.assign(bound, binding.data.env);
        }
        const boundKeys = Object.keys(bound);
        if (boundKeys.length === 0) return { news, boundKeys };
        return { news: { ...news, env: { ...news.env, ...bound } }, boundKeys };
      };

      /**
       * Append the standard Alchemy runtime bindings plus the user's `env`
       * entries (routed by shape: `Redacted` → secret_text, string →
       * plain_text, everything else → json) to a metadata binding list.
       * Shared between the full script upload and the version upload.
       */
      const appendAlchemyAndEnvBindings = (
        metadataBindings: WorkerBinding[],
        news: WorkerProps,
        accountId: string,
        workerName: string,
      ) => {
        metadataBindings.push(
          { type: "plain_text", name: "ALCHEMY_PHASE", text: "runtime" },
          { type: "plain_text", name: "ALCHEMY_WORKER_NAME", text: workerName },
          { type: "plain_text", name: "ALCHEMY_STACK_NAME", text: stack.name },
          { type: "plain_text", name: "ALCHEMY_STAGE", text: stack.stage },
          { type: "plain_text", name: "ALCHEMY_CLOUDFLARE_ACCOUNT_ID", text: accountId },
        );
        // Add environment variables as metadata bindings
        if (news.env) {
          for (const [key, value] of Object.entries(news.env)) {
            if (value === undefined) continue;
            if (metadataBindings.some((b) => b.name === key)) continue;
            const secretText = secretTextFromEnvValue(value);
            if (secretText !== undefined) {
              metadataBindings.push({ type: "secret_text", name: key, text: secretText });
            } else if (typeof value === "string") {
              metadataBindings.push({ type: "plain_text", name: key, text: value });
            } else {
              metadataBindings.push({ type: "json", name: key, json: value });
            }
          }
        }
      };

      /**
       * Create a deployment routing `traffic`% to `versionId`, with the
       * remainder staying on the currently-live version (the
       * highest-percentage version of the script's latest deployment).
       * `traffic >= 100` — or a script with no other live version to split
       * against — deploys the new version at 100%.
       */
      const deployVersionTraffic = Effect.fn(function* (params: {
        accountId: string;
        scriptName: string;
        versionId: string;
        traffic: number;
        message: string | undefined;
        codeUpdateStrategy: workers.CodeUpdateStrategy | undefined;
      }) {
        const { accountId, scriptName, versionId, traffic } = params;
        const resolveSplit = Effect.gen(function* () {
          if (traffic >= 100) {
            return [{ versionId, percentage: 100 }];
          }
          const { deployments } = yield* workers.listScriptDeployments({ accountId, scriptName });
          // Deployments are returned newest-first; the live version is the
          // highest-percentage version of the most recent deployment.
          const stable = deployments[0]?.versions
            .filter((v) => v.versionId !== versionId)
            .sort((a, b) => b.percentage - a.percentage)[0];
          if (!stable) {
            // Nothing to split against (first deployment of this script).
            return [{ versionId, percentage: 100 }];
          }
          return [
            { versionId, percentage: traffic },
            { versionId: stable.versionId, percentage: 100 - traffic },
          ];
        });
        const split = yield* resolveSplit;
        const deployment = yield* workers.createScriptDeployment({
          accountId,
          scriptName,
          strategy: "percentage",
          versions: split,
          annotations: params.message ? { workersMessage: params.message } : undefined,
          codeUpdateStrategy: params.codeUpdateStrategy,
        });
        return deployment.id;
      });

      /**
       * Resolve the preview-URL alias for a version worker: the
       * user-provided `version.alias` (validated against Cloudflare's
       * naming rules), or an alias derived from the stack, stage, and
       * logical id — stable across deploys, so the aliased preview URL
       * (`<alias>-<script>.<subdomain>.workers.dev`) is a durable link
       * that always points at the latest uploaded version. Returns
       * `undefined` when the parent's script name leaves no room in the
       * 63-character DNS label and no explicit alias was given.
       */
      const resolveVersionAlias = Effect.fn(function* (
        id: string,
        news: WorkerProps,
        parentName: string,
      ) {
        // `<alias>-<script name>` is a single DNS label (≤ 63 chars).
        const budget = 63 - parentName.length - 1;
        const userAlias = news.version?.alias;
        if (userAlias !== undefined) {
          if (!/^[a-z][a-z0-9-]*$/.test(userAlias)) {
            return yield* new WorkerVersionConfigError({
              message: `version.alias '${userAlias}' is invalid: aliases must start with a lowercase letter and contain only lowercase letters, digits, and dashes.`,
            });
          }
          if (userAlias.length > budget) {
            return yield* new WorkerVersionConfigError({
              message: `version.alias '${userAlias}' is too long: '<alias>-${parentName}' must fit in a 63-character DNS label, leaving ${Math.max(budget, 0)} characters for the alias.`,
            });
          }
          return userAlias;
        }
        if (budget < 4) {
          return undefined;
        }
        // Deterministic per (stack, stage, id) — survives updates AND
        // replacements so the aliased preview URL never moves. A short
        // hash disambiguates different stacks/stages whose readable
        // prefixes collide after truncation.
        const hash = yield* Effect.sync(() =>
          crypto
            .createHash("sha256")
            .update(`${stack.name}/${stack.stage}/${id}`)
            .digest("hex")
            .slice(0, 6),
        );
        const readable = `${stack.stage}-${id}`
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        const alias = [readable, hash]
          .filter((part) => part.length > 0)
          .join("-")
          .slice(0, budget)
          .replace(/-+$/, "");
        return /^[a-z]/.test(alias) ? alias : `v${alias}`.slice(0, budget);
      });

      /**
       * The parent's workers.dev preview settings + account subdomain,
       * fetched once per version reconcile. Preview URLs (aliased and
       * versioned) only serve when the parent has previews enabled.
       */
      const resolveVersionPreviewContext = Effect.fn(function* (
        accountId: string,
        scriptName: string,
      ) {
        const subdomain = yield* workers.getScriptSubdomain({ accountId, scriptName }).pipe(
          Effect.orElseSucceed((): workers.GetScriptSubdomainResponse => ({
            enabled: false,
            previewsEnabled: false,
          })),
        );
        const accountSubdomain = yield* getAccountSubdomain(accountId);
        return { previewsEnabled: subdomain.previewsEnabled === true, accountSubdomain };
      });

      /**
       * Reject props that can't ride along on a *version worker*
       * (`version.parent` set). A version carries only code, bindings, and
       * compatibility settings; everything script-level belongs to the
       * parent and must not be mutated from a version resource. Locally
       * hosted Durable Object / Workflow classes are rejected because their
       * migrations would apply to the parent script when the version
       * deploys.
       */
      const validateVersionWorkerProps = Effect.fn(function* (
        news: WorkerProps,
        bindings: ResourceBinding<Worker["Binding"]>[],
        parentName: string,
      ) {
        const forbidden = (
          [
            ["name", news.name],
            ["namespace", news.namespace],
            ["crons", news.crons],
            ["tailConsumers", news.tailConsumers],
            ["streamingTailConsumers", news.streamingTailConsumers],
            ["domain", news.domain],
            ["routes", news.routes],
            ["tags", news.tags],
            ["logpush", news.logpush],
            ["observability", news.observability],
            ["placement", news.placement],
            ["limits", news.limits],
            ["workersDev", news.workersDev],
            ["access", news.access],
            ["vite", news.vite],
          ] as const
        ).flatMap(([key, value]) => (value !== undefined ? [key] : []));
        if (forbidden.length > 0) {
          return yield* new WorkerVersionConfigError({
            message:
              `version.parent uploads a version of '${parentName}' — script-level settings belong to the parent Worker and cannot be set here: ${forbidden.join(", ")}. ` +
              `Remove ${forbidden.length === 1 ? "this prop" : "these props"} or configure ${forbidden.length === 1 ? "it" : "them"} on the parent.`,
          });
        }
        yield* validateTraffic(news.version?.traffic);
        const cronBindings = getCronBindings(bindings);
        if (cronBindings.length > 0) {
          return yield* new WorkerVersionConfigError({
            message: `Cron Triggers are script-level settings and cannot be registered from a version of '${parentName}'. Configure crons on the parent Worker.`,
          });
        }
        // Any locally-hosted DO class (a durable_object_namespace binding
        // without a foreign scriptName) or DO/Workflow export would require
        // migrations, which the versions API can't carry — and which would
        // mutate the parent's namespaces.
        const hostedClasses = getDurableObjectBindings(bindings, parentName);
        const exportedClasses = Object.keys(news.exports ?? {});
        if (hostedClasses.length > 0 || exportedClasses.length > 0) {
          return yield* new WorkerVersionConfigError({
            message: `A version of '${parentName}' cannot host Durable Object or Workflow classes (${[
              ...new Set([...hostedClasses.map((c) => c.className), ...exportedClasses]),
            ].join(
              ", ",
            )}): Durable Object and Workflow classes belong to the parent script. Host the classes on the parent Worker and reference them cross-script instead.`,
          });
        }
      });

      /**
       * Reconcile a *version worker*: upload this Worker's code + bindings
       * as an immutable version of the parent's script (no script of its
       * own), then optionally shift `version.traffic`% of the parent's
       * traffic to it. Idempotent in the reconciler sense: every run
       * converges cloud state to "the parent's script has a version with
       * exactly this content, receiving exactly this traffic" — re-running
       * with changed content simply uploads the next immutable version.
       */
      const putWorkerVersion = Effect.fn(function* (
        id: string,
        fqn: string,
        news: WorkerProps,
        bindings: ResourceBinding<Worker["Binding"]>[],
        session: ScopedPlanStatusSession,
        output: Worker["Attributes"] | undefined,
      ) {
        ({ news } = newsWithBoundEnv(news, bindings));
        const { accountId } = yield* yield* CloudflareEnvironment;
        const version = news.version!;
        const parentName = resolveVersionParentName(version);
        if (parentName === undefined) {
          return yield* new WorkerVersionConfigError({
            message: `version.parent did not resolve to a Worker script name. Pass a Worker (e.g. \`yield* Cloudflare.Worker.ref(id, { stage })\`) or a literal script name.`,
          });
        }
        yield* validateVersionWorkerProps(news, bindings, parentName);
        const traffic = version.traffic ?? 0;
        // Resolve the alias and preview context BEFORE the upload: the
        // aliased preview URL (`<alias>-<script>.<subdomain>.workers.dev`)
        // is deterministic ahead of time — unlike the versioned URL, whose
        // prefix comes from the server-assigned version id — which is what
        // lets a `Worker.URL` (self_url) binding be baked into the
        // version's own bindings.
        const alias = yield* resolveVersionAlias(id, news, parentName);
        const { previewsEnabled, accountSubdomain } = yield* resolveVersionPreviewContext(
          accountId,
          parentName,
        );
        const aliasedUrl =
          alias !== undefined && previewsEnabled
            ? `https://${alias}-${parentName}.${accountSubdomain}.workers.dev`
            : undefined;
        const selfUrl = hasSelfUrlBinding(bindings) ? aliasedUrl : undefined;
        if (hasSelfUrlBinding(bindings) && selfUrl === undefined) {
          return yield* new WorkerVersionConfigError({
            message: previewsEnabled
              ? `A version of '${parentName}' binds its own URL (Worker.URL), but no preview alias fits: '<alias>-${parentName}' must stay within a 63-character DNS label. Set a short version.alias or shorten the parent's name.`
              : `A version of '${parentName}' binds its own URL (Worker.URL), but the parent's workers.dev previews are disabled — a version's URL is its aliased preview URL. Enable the parent's workers.dev subdomain (url: true, the default).`,
          });
        }
        yield* Effect.logInfo(
          `Cloudflare Worker version: preparing bundle for ${parentName} (from ${id})`,
        );
        const {
          assets,
          bundle,
          hash: preparedHash,
        } = yield* prepareAssetsAndBundle(id, fqn, parentName, news, { skipAssetsRead: false });
        const metadataHash = yield* resolveWorkerMetadataHash({
          props: news,
          bindings,
          accountId,
          stack: { name: stack.name, stage: stack.stage },
          selfUrl,
        });
        const hash = {
          ...preparedHash,
          metadata: metadataHash,
        } satisfies Worker["Attributes"]["hash"];
        // Lower the `Worker.URL` sentinel into the aliased preview URL —
        // same lowering `putWorker` performs, with the alias standing in
        // for the script's own URL. `Worker.Self` lowers to a
        // service binding on the parent script (versions have no name of
        // their own).
        const metadataBindings = bindings.flatMap((b) =>
          withoutDevOnlyBindings(b.data.bindings ?? []).map((item) =>
            item.type === "self_url"
              ? { type: "plain_text" as const, name: item.name, text: selfUrl! }
              : item.type === "self_service"
                ? {
                    type: "service" as const,
                    name: item.name,
                    service: parentName,
                    ...(item.entrypoint !== undefined && { entrypoint: item.entrypoint }),
                    ...(item.props !== undefined && { props: item.props }),
                  }
                : item,
          ),
        );
        let metadataAssets: workers.CreateScriptVersionRequest["metadata"]["assets"] | undefined;
        if (assets) {
          yield* Effect.logInfo(`Cloudflare Worker version: uploading assets for ${parentName}`);
          const { jwt } = yield* uploadAssets(accountId, parentName, assets, session);
          metadataAssets = { jwt, config: mergeAssetsConfigFiles(assets.config, assets) };
          metadataBindings.push({ type: "assets", name: "ASSETS" });
        }
        appendAlchemyAndEnvBindings(metadataBindings, news, accountId, parentName);
        const compatibility = getCompatibility(news);
        // A version of a parent that hosts Durable Objects must re-declare
        // the parent's live `exports`: Cloudflare reconciles a deployed
        // version against its own map and rejects splitting traffic between
        // versions whose maps differ.
        const parentExports = yield* getLiveDurableObjectExports(accountId, parentName);
        yield* session.note(`Uploading version of ${parentName} ...`, { kind: "status" });
        const created = yield* workers
          .createScriptVersion({
            accountId,
            scriptName: parentName,
            metadata: {
              mainModule: bundle.main!,
              assets: metadataAssets,
              bindings: metadataBindings,
              compatibilityDate: compatibility.date,
              compatibilityFlags: compatibility.flags,
              cacheOptions: news.cache ?? getCacheBinding(bindings),
              exports: nonEmptyExports({
                ...parentExports,
                ...(yield* workerEntrypointExports(
                  parentName,
                  news.entrypoints,
                  Object.keys(parentExports ?? {}),
                )),
              }),
              annotations:
                alias !== undefined || version.message !== undefined || version.tag !== undefined
                  ? {
                      workersAlias: alias,
                      workersMessage: version.message,
                      workersTag: version.tag,
                    }
                  : undefined,
            },
            files: bundle.files,
          })
          .pipe(
            Effect.retry({
              while: isBindingTargetNotFound,
              schedule: bindingTargetNotFoundRetrySchedule(),
            }),
            Effect.catchTag("WorkerNotFound", () =>
              Effect.fail(
                new WorkerVersionConfigError({
                  message: `version.parent script '${parentName}' does not exist. Deploy the parent Worker first (or check the referenced stage/stack).`,
                }),
              ),
            ),
          );
        const versionId = created.id ?? undefined;
        if (versionId === undefined) {
          return yield* new WorkerVersionConfigError({
            message: `Cloudflare did not return a version id for the uploaded version of '${parentName}'.`,
          });
        }
        let deploymentId: string | undefined;
        if (traffic > 0) {
          yield* session.note(`Deploying version at ${traffic}% of ${parentName}'s traffic ...`, {
            kind: "status",
          });
          deploymentId = yield* deployVersionTraffic({
            accountId,
            scriptName: parentName,
            versionId,
            traffic,
            message: version.message,
            codeUpdateStrategy: yield* resolveCodeUpdateStrategy(news.codeUpdateStrategy),
          });
        }
        // Version-affinity transform rules (`version.affinity`): a canary
        // rides the *parent's* zone traffic, so the rules land on the
        // parent's zones — observed custom-domain attachments plus, when
        // `parent` was passed as a Worker resource, its recorded routes.
        const previousAffinityZoneIds = output?.affinityZoneIds ?? [];
        let affinityZoneIds: string[] | undefined;
        if (version.affinity !== undefined || previousAffinityZoneIds.length) {
          const resolvedAffinity =
            version.affinity !== undefined
              ? yield* resolveVersionAffinity(version.affinity)
              : undefined;
          let hostsByZone: Map<string, AffinityZoneHost[]> | undefined;
          if (resolvedAffinity !== undefined) {
            hostsByZone = new Map();
            const addHost = (zoneId: string, host: AffinityZoneHost) => {
              const hosts = hostsByZone!.get(zoneId) ?? [];
              hosts.push(host);
              hostsByZone!.set(zoneId, hosts);
            };
            // A `version.parent` passed as a Worker resource resolves to
            // the parent's Attributes at reconcile time (see
            // resolveVersionParentName) — its recorded routes and domain
            // tell us the zones the parent serves on.
            const parentAttrs =
              typeof version.parent === "object" && version.parent !== null
                ? (version.parent as unknown as Partial<Worker["Attributes"]>)
                : undefined;
            const redirectHosts = new Set(parentAttrs?.domain?.redirects ?? []);
            const attached = yield* workers
              .listDomains({ accountId, service: parentName })
              .pipe(Effect.map((r) => r.result ?? []));
            for (const d of attached) {
              if (!d.hostname || !d.zoneId || redirectHosts.has(d.hostname)) {
                continue;
              }
              addHost(d.zoneId, { host: d.hostname, wildcard: false });
            }
            for (const route of parentAttrs?.routes ?? []) {
              const host = route.pattern.split("/")[0];
              if (!host || host.includes('"')) continue;
              addHost(route.zoneId, { host, wildcard: host.includes("*") });
            }
            if (hostsByZone.size === 0) {
              return yield* new WorkerVersionConfigError({
                message:
                  `version.affinity pins users via a zone Transform Rule setting the ${AFFINITY_HEADER} header, which only sees zone traffic — the parent '${parentName}' has no custom domains (or recorded zone routes) to place the rule on. ` +
                  `Give the parent a \`domain\` or zone \`routes\`, or pass the parent as a Worker resource so its routes are visible here.`,
              });
            }
            yield* session.note("Reconciling version-affinity rules ...", { kind: "status" });
          }
          const placed = yield* reconcileAffinityRules({
            scriptName: parentName,
            desired:
              resolvedAffinity !== undefined && hostsByZone !== undefined
                ? { affinity: resolvedAffinity, hostsByZone }
                : undefined,
            previousZoneIds: previousAffinityZoneIds,
          });
          affinityZoneIds = placed.length > 0 ? placed : undefined;
        }
        // The aliased URL is primary (`url`): it is stable across deploys,
        // re-pointing at each newly uploaded version. The per-version URL
        // (prefixed by the version id) rides along in `urls`.
        const versionedUrl = previewsEnabled
          ? `https://${versionId.split("-")[0]}-${parentName}.${accountSubdomain}.workers.dev`
          : undefined;
        const urls = [...(aliasedUrl ? [aliasedUrl] : []), ...(versionedUrl ? [versionedUrl] : [])];
        return {
          // A version worker never owns a script — carry the *parent*
          // script's immutable ID (its preview URLs are protected through
          // the parent).
          workerId:
            cachedWorkerId(output?.workerId, parentName) ??
            (yield* findWorkerId(accountId, parentName)),
          workerName: parentName,
          namespace: undefined,
          logpush: undefined,
          url: urls[0],
          urls,
          domain: undefined,
          tags: undefined,
          durableObjectNamespaces: {},
          accountId,
          routes: [],
          crons: [],
          versionOf: parentName,
          versionId,
          versionAlias: alias,
          deploymentId,
          affinityZoneIds,
          hash,
        } satisfies Worker["Attributes"];
      });

      /**
       * Reconcile a *Preview Worker*: create/update a first-class Preview of
       * the parent script and upload this Worker's code + bindings as a
       * Preview deployment. Isolated same-Worker Durable Object classes
       * get their own namespace per Preview, which the Preview reports in
       * `durableObjectNamespaces` so a class's container application
       * attaches to it.
       */
      const putWorkerPreview = Effect.fn(function* (
        id: string,
        fqn: string,
        news: WorkerProps,
        bindings: ResourceBinding<Worker["Binding"]>[],
        session: ScopedPlanStatusSession,
        output: Worker["Attributes"] | undefined,
        protectedFromDeletion = false,
      ) {
        const { accountId } = yield* yield* CloudflareEnvironment;
        const preview = news.preview!;
        const parentName = resolvePreviewParentName(preview);
        if (parentName === undefined) {
          return yield* new WorkerPreviewConfigError({
            message: `preview.of did not resolve to a Worker script name. Pass a Worker (e.g. \`yield* Cloudflare.Worker.ref(id, { stage })\`) or a literal script name.`,
          });
        }
        if (news.version !== undefined) {
          return yield* new WorkerPreviewConfigError({
            message: `preview and version cannot be set together. Use preview.of for branch/PR Previews; use version.parent / version.traffic for canaries and gradual rollouts.`,
          });
        }
        const forbidden = (
          [
            ["name", news.name],
            ["namespace", news.namespace],
            ["crons", news.crons],
            ["tailConsumers", news.tailConsumers],
            ["streamingTailConsumers", news.streamingTailConsumers],
            ["domain", news.domain],
            ["routes", news.routes],
            ["workersDev", news.workersDev],
            ["access", news.access],
          ] as const
        ).flatMap(([key, value]) => (value !== undefined ? [key] : []));
        if (forbidden.length > 0) {
          return yield* new WorkerPreviewConfigError({
            message:
              `preview.of creates a Preview of '${parentName}' — script-level settings belong to the parent Worker and cannot be set here: ${forbidden.join(", ")}. ` +
              `Remove ${forbidden.length === 1 ? "this prop" : "these props"} or configure ${forbidden.length === 1 ? "it" : "them"} on the parent.`,
          });
        }
        const cronBindings = getCronBindings(bindings);
        if (cronBindings.length > 0) {
          return yield* new WorkerPreviewConfigError({
            message: `Cron Triggers are script-level settings and cannot be registered from a Preview of '${parentName}'. Configure crons on the parent Worker.`,
          });
        }

        const budget = 63 - parentName.length - 1;
        const userName = preview.name;
        let previewName: string;
        if (userName !== undefined) {
          if (!/^[a-z][a-z0-9-]*$/.test(userName)) {
            return yield* new WorkerPreviewConfigError({
              message: `preview.name '${userName}' is invalid: names must start with a lowercase letter and contain only lowercase letters, digits, and dashes.`,
            });
          }
          if (userName.length > budget) {
            return yield* new WorkerPreviewConfigError({
              message: `preview.name '${userName}' is too long: '<name>-${parentName}' must fit in a 63-character DNS label, leaving ${Math.max(budget, 0)} characters for the name.`,
            });
          }
          previewName = userName;
        } else if (budget < 4) {
          return yield* new WorkerPreviewConfigError({
            message: `Cannot derive a Preview name: '<name>-${parentName}' must fit in a 63-character DNS label. Set preview.name to a short value or shorten the parent's name.`,
          });
        } else {
          const readable = stack.stage
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "");
          const derived = (readable.length > 0 ? readable : `p${id}`)
            .slice(0, budget)
            .replace(/-+$/, "");
          previewName = /^[a-z]/.test(derived) ? derived : `p${derived}`.slice(0, budget);
        }

        yield* Effect.logInfo(
          `Cloudflare Worker Preview: ${previewName} of ${parentName} (from ${id})`,
        );

        const existingPreview = yield* workers
          .getPreview({ accountId, workerId: parentName, previewId: previewName })
          .pipe(
            Effect.catchTags({
              PreviewNotFound: () => Effect.undefined,
              WorkerNotFound: () =>
                Effect.fail(
                  new WorkerPreviewConfigError({
                    message: `preview.of script '${parentName}' does not exist. Deploy the parent Worker first (or check the referenced stage/stack).`,
                  }),
                ),
            }),
          );

        // Cloudflare keeps observability per Preview, independent of the
        // parent, and a new Preview starts with it off. It must be on the
        // Preview before the deployment is created: a deployment created
        // first is not recorded, even after a later PATCH. An omitted
        // section is turned off explicitly, so removing traces or logs from
        // the props turns them off on an existing Preview.
        const resolvedObservability = yield* resolveObservability(news, bindings);
        // The Preview API takes no `null` sampling rate; omit it instead.
        const sampled = <T extends { headSamplingRate?: number | null }>(settings: T) => ({
          ...settings,
          headSamplingRate: settings.headSamplingRate ?? undefined,
        });
        const observability = {
          ...sampled(resolvedObservability),
          logs: resolvedObservability.logs
            ? sampled(resolvedObservability.logs)
            : { enabled: false },
          traces: resolvedObservability.traces
            ? sampled(resolvedObservability.traces)
            : { enabled: false },
        };

        const createdPreview =
          existingPreview ??
          (yield* workers
            .createPreview({
              accountId,
              workerId: parentName,
              name: previewName,
              ignoreBaseConfig: true,
              observability,
            })
            .pipe(
              Effect.catchTag("PreviewAlreadyExists", () =>
                workers
                  .getPreview({ accountId, workerId: parentName, previewId: previewName })
                  .pipe(
                    Effect.retry({
                      while: (error) => error._tag === "PreviewNotFound",
                      schedule: Schedule.spaced("500 millis"),
                      times: 8,
                    }),
                  ),
              ),
              Effect.catchTag("WorkerNotFound", () =>
                Effect.fail(
                  new WorkerPreviewConfigError({
                    message: `preview.of script '${parentName}' does not exist. Deploy the parent Worker first (or check the referenced stage/stack).`,
                  }),
                ),
              ),
            ));

        // Sync against the observed settings: an existing (or raced)
        // Preview may carry different or no observability.
        const previewResource = observabilityCovered(observability, createdPreview.observability)
          ? createdPreview
          : yield* workers.updatePreview({
              accountId,
              workerId: parentName,
              previewId: createdPreview.id,
              observability,
            });

        const accountSubdomain = yield* getAccountSubdomain(accountId);
        const parentAttrs =
          typeof preview.of === "object" && preview.of !== null
            ? (preview.of as unknown as Partial<Worker["Attributes"]>)
            : undefined;
        const parentDomainName = parentAttrs?.domain?.name;
        const parentDomainPreviews = parentAttrs?.domain?.previews === true;
        const constructedUrls = [
          ...(parentDomainPreviews && parentDomainName
            ? [`https://${previewResource.slug}.${parentDomainName}`]
            : []),
          `https://${previewResource.slug}-${parentName}.${accountSubdomain}.workers.dev`,
        ];
        const stableUrl = previewResource.urls?.[0] ?? constructedUrls[0];
        const selfUrl = hasSelfUrlBinding(bindings) ? stableUrl : undefined;

        yield* Effect.logInfo(
          `Cloudflare Worker Preview: preparing bundle for ${parentName} (preview ${previewName})`,
        );
        const {
          assets,
          bundle,
          hash: preparedHash,
        } = yield* prepareAssetsAndBundle(id, fqn, parentName, news, { skipAssetsRead: false });
        const metadataHash = yield* resolveWorkerMetadataHash({
          props: news,
          bindings,
          accountId,
          stack: { name: stack.name, stage: stack.stage },
          selfUrl,
        });
        const hash = {
          ...preparedHash,
          metadata: metadataHash,
        } satisfies Worker["Attributes"]["hash"];

        const metadataBindings = bindings.flatMap((b) =>
          withoutDevOnlyBindings(b.data.bindings ?? []).map((item) =>
            item.type === "self_url"
              ? { type: "plain_text" as const, name: item.name, text: selfUrl! }
              : item.type === "self_service"
                ? {
                    type: "service" as const,
                    name: item.name,
                    service: parentName,
                    ...(item.entrypoint !== undefined && { entrypoint: item.entrypoint }),
                    ...(item.props !== undefined && { props: item.props }),
                  }
                : item,
          ),
        );
        const hostedClasses = getDurableObjectBindings(bindings, parentName);
        const classNames = [...new Set(hostedClasses.map((c) => c.className))];
        let migrations: unknown = undefined;
        if (classNames.length > 0) {
          const latest = yield* workers
            .getPreviewDeployment({
              accountId,
              workerId: parentName,
              previewId: previewResource.id,
              deploymentId: "latest",
            })
            .pipe(
              Effect.catchTag(
                ["PreviewNotFound", "PreviewDeploymentNotFound"],
                () => Effect.undefined,
              ),
            );
          const oldTag = latest?.migrationTag ?? undefined;
          const previous = output?.previewDoClasses ?? [];
          if (oldTag === undefined) {
            migrations = { new_tag: "alchemy:v1", new_sqlite_classes: classNames };
          } else {
            const added = classNames.filter((c) => !previous.includes(c));
            const deleted = previous.filter((c) => !classNames.includes(c));
            // Classes are deleted only by the deployment below; refuse first.
            if (protectedFromDeletion && deleted.length > 0) {
              return yield* new ProtectedDurableObjectClassDeletion({
                scriptName: previewResource.name ?? parentName,
                classNames: [...deleted].sort(),
              });
            }
            if (added.length > 0 || deleted.length > 0) {
              migrations = {
                old_tag: oldTag,
                new_tag: bumpMigrationTagVersion(oldTag) ?? "alchemy:v1",
                ...(added.length > 0 ? { new_sqlite_classes: added } : {}),
                ...(deleted.length > 0 ? { deleted_classes: deleted } : {}),
              };
            }
          }
        }

        let metadataAssets: workers.CreatePreviewDeploymentMetadata["assets"] | undefined;
        if (assets) {
          yield* Effect.logInfo(`Cloudflare Worker Preview: uploading assets for ${parentName}`);
          const { jwt } = yield* uploadAssets(accountId, parentName, assets, session);
          metadataAssets = { jwt, config: mergeAssetsConfigFiles(assets.config, assets) };
          metadataBindings.push({ type: "assets", name: "ASSETS" });
        }
        appendAlchemyAndEnvBindings(metadataBindings, news, accountId, parentName);

        // A container-backed class carries its images as the parent's does,
        // without the parent's application name: the Preview's namespace gets
        // its own application, attached through `durableObjectNamespaces`.
        const containerRows = bindings.flatMap((b) => b.data.containers ?? []);
        yield* assertBindingContainersOnAsyncClasses(
          containerRows,
          effectNativeDurableObjectClasses(news.exports),
        );
        const containers = (yield* mergeWorkerContainers(containerRows)).map(
          ({ className, images }) => ({ className, images }),
        );

        const compatibility = getCompatibility(news);
        const annotations =
          preview.message !== undefined || preview.tag !== undefined
            ? {
                ...(preview.message !== undefined ? { "workers/message": preview.message } : {}),
                ...(preview.tag !== undefined ? { "workers/tag": preview.tag } : {}),
              }
            : undefined;

        yield* session.note(`Uploading Preview ${previewName} of ${parentName} ...`, {
          kind: "status",
        });
        const deployment = yield* workers.createPreviewDeployment({
          accountId,
          workerId: parentName,
          previewId: previewResource.id,
          metadata: {
            mainModule: bundle.main!,
            assets: metadataAssets,
            compatibilityDate: compatibility.date,
            compatibilityFlags: compatibility.flags,
            cacheOptions: news.cache ?? getCacheBinding(bindings),
            annotations,
            migrations,
            containers: containers.length > 0 ? containers : undefined,
            limits: news.limits,
            placement: news.placement,
            exports: nonEmptyExports(
              yield* workerEntrypointExports(parentName, news.entrypoints, classNames),
            ),
            env: bindingsToPreviewEnv(metadataBindings),
          },
          files: bundle.files,
        });

        const durableObjectNamespaces =
          classNames.length > 0
            ? yield* getPreviewDurableObjectNamespaces(
                accountId,
                parentName,
                deployment.previewId ?? previewResource.id,
                classNames,
              )
            : {};

        const refreshed = yield* workers
          .getPreview({ accountId, workerId: parentName, previewId: previewResource.id })
          .pipe(Effect.catchTag("PreviewNotFound", () => Effect.succeed(previewResource)));

        const urls = [
          ...new Set([...(refreshed.urls ?? []), ...constructedUrls, ...(deployment.urls ?? [])]),
        ];
        return {
          workerId:
            cachedWorkerId(output?.workerId, parentName) ??
            (yield* findWorkerId(accountId, parentName)),
          workerName: parentName,
          namespace: undefined,
          logpush: undefined,
          url: urls[0],
          urls,
          domain: undefined,
          tags: undefined,
          durableObjectNamespaces,
          accountId,
          routes: [],
          crons: [],
          previewOf: parentName,
          previewId: previewResource.id,
          previewName,
          previewSlug: previewResource.slug,
          previewDoClasses: classNames.length > 0 ? classNames : undefined,
          deploymentId: deployment.id,
          hash,
        } satisfies Worker["Attributes"];
      });

      const putWorker = Effect.fn(function* (
        id: string,
        fqn: string,
        news: WorkerProps,
        bindings: ResourceBinding<Worker["Binding"]>[],
        olds: WorkerProps | undefined,
        output: Worker["Attributes"] | undefined,
        session: ScopedPlanStatusSession,
        existingSettings?: workers.GetScriptScriptAndVersionSettingResponse,
        /**
         * Classes of this script an earlier upload deleted: the account's namespace
         * listing can still show them for a while, and they must not be kept as exports.
         */
        gone?: ReadonlySet<string>,
        /**
         * Set when the Worker is protected: deleting a class outside `except`
         * fails with `ProtectedDurableObjectClassDeletion`. `except` lists the
         * classes a retirement emptied first, so deleting them loses nothing.
         */
        protection?: { readonly except: ReadonlySet<string> },
        /**
         * The bindings as declared, when `bindings` is a version of them this
         * upload changed (retiring classes left out or bound). The stored
         * metadata hash covers these, as `diff` hashes what is declared: an
         * unchanged Worker then plans no update.
         */
        declared: ResourceBinding<Worker["Binding"]>[] = bindings,
      ) {
        news = newsWithBoundEnv(news, bindings).news;
        const { accountId } = yield* yield* CloudflareEnvironment;
        // Prefer the deployed name: regenerating would target a different
        // script if the generator's output for this id ever drifts.
        const name = output?.workerName ?? (yield* createWorkerName(id, news.name));
        // When set, this Worker is a Workers for Platforms "user worker"
        // uploaded into a dispatch namespace rather than a routable
        // account-level script. The put/settings calls switch endpoints and
        // the subdomain / custom-domain / cron reconciliation is skipped.
        const dispatchNamespace = resolveNamespaceName(news?.namespace);
        yield* validateTraffic(news.version?.traffic);
        if (news.version !== undefined && dispatchNamespace) {
          return yield* new WorkerVersionConfigError({
            message: `Workers for Platforms user workers do not support versions or gradual deployments — remove the version prop from '${name}'.`,
          });
        }
        // Resolve the Worker's own URL up front when a `Worker.URL` binding
        // is present: the value must exist before the bundle is built (Vite
        // inlines VITE_*-prefixed env into the client bundle) and before the
        // metadata bindings are assembled (the `self_url` sentinel lowers
        // into a plain_text binding below).
        const selfUrl = hasSelfUrlBinding(bindings)
          ? dispatchNamespace
            ? yield* Effect.die(
                `Worker "${name}" binds its own URL (Worker.URL), but a dispatch-namespace user worker is invoked via dynamic dispatch and has no URL of its own.`,
              )
            : yield* resolveSelfUrl(name, news, accountId)
          : undefined;
        yield* Effect.logInfo(
          `Cloudflare Worker ${olds ? "update" : "create"}: preparing bundle for ${name}`,
        );
        // If the caller handed us a precomputed asset hash that matches
        // what we previously stored, we can skip walking the directory
        // entirely and tell Cloudflare to keep the assets it already
        // has bound to this script. The disk read is the expensive
        // part; the script PUT happens either way.
        const prebuiltAssets = normalizePrebuiltAssets(news.assets, output);
        const {
          assets,
          bundle,
          hash: preparedHash,
        } = yield* prepareAssetsAndBundle(id, fqn, name, news, {
          skipAssetsRead: prebuiltAssets?.skip,
          selfUrl,
        });
        // When the caller supplied a precomputed hash (e.g. via
        // `Command.Build`), store *that* hash in output state so the
        // next diff can short-circuit by comparing it directly. The
        // hash that `readAssets` produces is the manifest-derived
        // hash, which is shaped differently from any upstream
        // build-input hash and will never match it on the next pass.
        const metadataHash = yield* resolveWorkerMetadataHash({
          props: news,
          bindings: declared,
          accountId,
          stack: { name: stack.name, stage: stack.stage },
          selfUrl,
        });
        const hash = {
          ...preparedHash,
          assets: prebuiltAssets?.hash ?? preparedHash.assets,
          metadata: metadataHash,
        } satisfies Worker["Attributes"]["hash"];
        // `transferredFrom` and `renamedFrom` are alchemy-only migration
        // metadata on durable_object_namespace bindings — they drive the
        // `transferred_classes` and `renamed_classes` migrations below and
        // must be stripped from the wire-shape binding before upload.
        const metadataBindings = bindings.flatMap((b) =>
          withoutDevOnlyBindings(b.data.bindings ?? []).map((item): WireWorkerBinding => {
            // Lower the `Worker.URL` sentinel into the resolved URL —
            // Cloudflare has no native binding for it.
            if (item.type === "self_url") {
              return { type: "plain_text", name: item.name, text: selfUrl! };
            }
            // Lower the `Worker.Self` sentinel into a service
            // binding targeting this Worker's own physical name.
            if (item.type === "self_service") {
              return {
                type: "service",
                name: item.name,
                service: name,
                ...(item.entrypoint !== undefined && { entrypoint: item.entrypoint }),
                ...(item.props !== undefined && { props: item.props }),
              };
            }
            if (
              item.type === "durable_object_namespace" &&
              (item.transferredFrom !== undefined ||
                item.renamedFrom !== undefined ||
                item.storage !== undefined ||
                "hostNamespace" in item)
            ) {
              const {
                transferredFrom: _,
                renamedFrom: ____,
                storage: __,
                hostNamespace: ___,
                ...rest
              } = item;
              return rest;
            }
            // `queueId` (mode discrimination) and `shim` (dev-mode remote
            // producer) are alchemy-only metadata on queue bindings — strip
            // them from the wire shape.
            if (item.type === "queue" && (item.queueId !== undefined || item.shim !== undefined)) {
              const { queueId: _, shim: __, ...rest } = item;
              return rest;
            }
            return item;
          }),
        );
        const expectedDurableObjectClassNames = getExpectedDurableObjectClassNames(
          metadataBindings,
          name,
        );
        // Read existing worker settings for migration tracking
        const oldSettings =
          existingSettings ??
          (yield* workers.getScriptScriptAndVersionSetting({ accountId, scriptName: name }).pipe(
            Effect.map((s) => s as typeof s | undefined),
            Effect.orElseSucceed(() => undefined),
          ));

        const oldTags = Array.from(new Set(oldSettings?.tags ?? []));
        const oldBindings = oldSettings?.bindings ?? [];

        // Parse the DO logical-id→class mapping from script tags (packed
        // `alchemy:dos:` and legacy per-DO `alchemy:do:` formats)
        const oldDoClassNameByLogicalId = getDurableObjectTagMap(oldTags);
        const currentDoBindings = getDurableObjectBindings(bindings, name);

        // `renamedFrom`: a class that takes over a class this script still
        // hosts under its old name. Map the old class to the new binding's
        // logical id, so the rename below carries its objects over instead of
        // deleting them. Inert when the script doesn't host the old class, or
        // already hosts the new one.
        const hostedBefore = new Set([
          ...Object.values(oldDoClassNameByLogicalId),
          ...oldBindings.flatMap((old) =>
            old.type === "durable_object_namespace" &&
            "className" in old &&
            old.className &&
            (!("scriptName" in old) || old.scriptName === undefined || old.scriptName === name)
              ? [old.className]
              : [],
          ),
        ]);
        const hostedNow = new Set(currentDoBindings.map((binding) => binding.className));
        const renamesFrom = new Map<string, Array<{ logicalId: string; className: string }>>();
        for (const binding of currentDoBindings) {
          const from = binding.renamedFrom;
          if (
            from === undefined ||
            from === binding.className ||
            !hostedBefore.has(from) ||
            hostedBefore.has(binding.className) ||
            hostedNow.has(from)
          )
            continue;
          renamesFrom.set(from, [
            ...(renamesFrom.get(from) ?? []),
            { logicalId: binding.logicalId, className: binding.className },
          ]);
        }
        for (const [from, claims] of renamesFrom) {
          const classNames = [...new Set(claims.map((claim) => claim.className))];
          if (classNames.length > 1) {
            return yield* new DurableObjectRenameConflict({
              scriptName: name,
              renamedFrom: from,
              classNames,
            });
          }
          for (const [logicalId, className] of Object.entries(oldDoClassNameByLogicalId)) {
            if (className === from) delete oldDoClassNameByLogicalId[logicalId];
          }
          for (const { logicalId } of claims) oldDoClassNameByLogicalId[logicalId] = from;
        }
        const currentDoClassNameByLogicalId = Object.fromEntries(
          currentDoBindings.map((binding) => [binding.logicalId, binding.className]),
        );

        // Compute delete-class candidates. Candidates are validated against
        // observed namespace ownership below — a class may already have been
        // transferred to another script by its new host's deploy.
        // Several bindings may name one class (e.g. two Containers sharing a
        // Durable Object class): a class stays while any binding hosts it.
        const currentDoClasses = new Set(currentDoBindings.map((binding) => binding.className));
        const deletedClassCandidates: string[] = [];
        for (const [logicalId, className] of Object.entries(oldDoClassNameByLogicalId)) {
          if (
            !currentDoClassNameByLogicalId[logicalId] &&
            !currentDoClasses.has(className) &&
            !deletedClassCandidates.includes(className)
          ) {
            deletedClassCandidates.push(className);
          }
        }

        // Backward compatibility for old workers that have DO bindings but no
        // alchemy:do tags yet. Cross-script bindings (`scriptName` set to
        // anything other than this worker) are NEVER candidates for
        // delete-class migrations — the class lives on the foreign script
        // and we don't own its lifecycle.
        if (Object.keys(oldDoClassNameByLogicalId).length === 0) {
          for (const oldBinding of oldBindings) {
            const ownedLocally = !("scriptName" in oldBinding) || oldBinding.scriptName === name;
            if (
              oldBinding.type === "durable_object_namespace" &&
              "className" in oldBinding &&
              oldBinding.className &&
              ownedLocally &&
              !currentDoBindings.some((binding) => binding.bindingName === oldBinding.name) &&
              !currentDoClasses.has(oldBinding.className) &&
              !deletedClassCandidates.includes(oldBinding.className)
            ) {
              deletedClassCandidates.push(oldBinding.className);
            }
          }
        }

        // Class names the current deploy references *cross-script* (mapped to
        // the foreign script). A class that both leaves the "hosted here" set
        // and shows up here has moved to another Worker — Cloudflare rejects
        // deleting a class while any binding in the upload references its
        // class name, and deleting would destroy the namespace's data.
        const crossScriptClassTargets = new Map<string, string>();
        for (const item of metadataBindings) {
          if (
            item.type === "durable_object_namespace" &&
            item.className &&
            typeof item.scriptName === "string" &&
            item.scriptName !== name
          ) {
            crossScriptClassTargets.set(item.className, item.scriptName);
          }
        }

        // One account-level namespace listing is the observed Durable Object
        // state for this deploy: the `exports` map declares every namespace
        // this script owns (with its storage backend), the destination of a
        // transfer checks the source still hosts the class, and the former
        // host checks whether a to-be-deleted class was already transferred
        // away. Dispatch-namespace user workers keep the legacy `migrations`
        // flow — their namespaces don't surface on the account-level list.
        const mayTransferIn = currentDoBindings.some(
          (binding) =>
            !oldDoClassNameByLogicalId[binding.logicalId] && binding.transferredFrom !== undefined,
        );
        const hostedDurableObjectsBefore = oldBindings.some(
          (binding) =>
            binding.type === "durable_object_namespace" &&
            (!("scriptName" in binding) ||
              binding.scriptName === undefined ||
              binding.scriptName === name),
        );
        const observedNamespaces = (
          deletedClassCandidates.length > 0 ||
          mayTransferIn ||
          currentDoBindings.length > 0 ||
          hostedDurableObjectsBefore
            ? yield* listDurableObjectNamespaces(accountId, dispatchNamespace)
            : []
        ).filter((ns) => !(ns.script === name && gone?.has(ns.class)));
        const hosts = (
          namespaces: readonly { script: string; class: string }[],
          scriptName: string,
          className: string,
        ) => namespaces.some((ns) => ns.script === scriptName && ns.class === className);
        const deletedClasses: string[] = [];
        for (const className of deletedClassCandidates) {
          if (dispatchNamespace) {
            deletedClasses.push(className);
            continue;
          }
          const targetScriptName = crossScriptClassTargets.get(className);
          const localNamespaceId = oldBindings.flatMap((binding) =>
            binding.type === "durable_object_namespace" &&
            "className" in binding &&
            binding.className === className &&
            (!("scriptName" in binding) ||
              binding.scriptName == null ||
              binding.scriptName === name) &&
            "namespaceId" in binding &&
            typeof binding.namespaceId === "string"
              ? [binding.namespaceId]
              : [],
          )[0];
          const namespaceId =
            localNamespaceId ??
            output?.durableObjectNamespaces?.[className] ??
            observedNamespaces.find((ns) => ns.script === name && ns.class === className)?.id;
          if (targetScriptName === undefined) {
            // The script's own live settings are the authority on what it
            // hosts. A transfer rewrites the former host's binding (dropping
            // its class name, or repointing it at the new host through
            // `scriptName`), so a local binding that still names the class
            // with a namespace id proves the class lives here. Delete it
            // without consulting the account-wide listing, whose pages
            // Cloudflare doesn't return in a stable order.
            if (localNamespaceId !== undefined) {
              deletedClasses.push(className);
              continue;
            }
            const findNamespace = (namespaces: typeof observedNamespaces) =>
              namespaces.find((ns) =>
                namespaceId === undefined
                  ? ns.script === name && ns.class === className
                  : ns.id === namespaceId,
              );
            // Absence from an account listing does not prove a transfer.
            const namespace =
              findNamespace(observedNamespaces) ??
              (yield* listDurableObjectNamespaces(accountId, dispatchNamespace).pipe(
                Effect.flatMap((namespaces) => {
                  const namespace = findNamespace(namespaces);
                  return namespace
                    ? Effect.succeed(namespace)
                    : Effect.fail(
                        new MissingDurableObjects({ scriptName: name, expected: [className] }),
                      );
                }),
                Effect.retry({
                  while: (error) => error._tag === "MissingDurableObjects",
                  schedule: Schedule.spaced("2 seconds"),
                  times: 5,
                }),
              ));
            if (namespace.script === name && namespace.class === className) {
              deletedClasses.push(className);
            }
            continue;
          }
          // A missing listing is inconclusive; the original namespace must appear on the new host.
          const transferred = (namespaces: typeof observedNamespaces) =>
            namespaceId !== undefined &&
            namespaces.some(
              (ns) =>
                ns.id === namespaceId && ns.script === targetScriptName && ns.class === className,
            );
          const namespaces = yield* listDurableObjectNamespaces(accountId, dispatchNamespace).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("2 seconds"),
              until: (observed) =>
                transferred(observed) ||
                (hosts(observed, name, className) && hosts(observed, targetScriptName, className)),
              times: 5,
            }),
          );
          if (transferred(namespaces)) {
            continue;
          }
          // local → cross-script transition without a transfer. Fail before
          // any upload: Cloudflare would reject the combined delete + binding
          // anyway, and silently deleting would destroy the namespace's
          // data. See the error's docs for the two ways out
          // (`transferredFrom` on the new host, or a two-phase removal).
          return yield* new DurableObjectTransferRequired({
            scriptName: name,
            className,
            targetScriptName,
          });
        }

        // A regular Worker update can destroy inline DO data through the
        // deleted_classes migration without deleting the Worker resource.
        // Check the *actual* deletions after renames and transfers have been
        // reconciled, before any upload or asset session is started.
        const refusedClasses = protection
          ? deletedClasses.filter((className) => !protection.except.has(className))
          : [];
        if (refusedClasses.length > 0) {
          return yield* new ProtectedDurableObjectClassDeletion({
            scriptName: name,
            classNames: refusedClasses.sort(),
          });
        }

        let metadataAssets: workers.PutScriptRequest["metadata"]["assets"] | undefined;
        let keepAssets = false;
        if (prebuiltAssets?.skip) {
          // Hash matched what's already on Cloudflare: keep the
          // existing asset manifest and skip the upload session.
          yield* Effect.logInfo(
            `Cloudflare Worker update: assets unchanged for ${name}, keeping existing`,
          );
          keepAssets = true;
          // `keepAssets` only preserves the uploaded files — the PUT
          // replaces the asset config wholesale. The skip path never
          // walked the directory, so read just `_headers`/`_redirects`
          // here or a no-op deploy would wipe their rules.
          metadataAssets = {
            config: mergeAssetsConfigFiles(
              prebuiltAssets.config,
              yield* readAssetsConfigFiles(prebuiltAssets.directory),
            ),
          };
          metadataBindings.push({ type: "assets", name: "ASSETS" });
        } else if (assets) {
          // We had to read the directory. Even after the read, the
          // computed hash may match what's already deployed (e.g.
          // legacy `string` / `AssetsProps` shapes that don't carry a
          // precomputed hash, or a precomputed hash that disagreed with
          // disk). In that case still keep the existing manifest and
          // skip the upload session — Cloudflare's content-addressed
          // session would no-op on every byte anyway.
          if (assets.hash === prebuiltAssets?.hash) {
            yield* Effect.logInfo(
              `Cloudflare Worker update: assets unchanged for ${name}, keeping existing`,
            );
            keepAssets = true;
            // Fold the build-emitted `_headers`/`_redirects` into the PUT
            // config: source providers (Astro/SvelteKit/Waku/Nuxt) hash the
            // files and carry them on the read result, but only `readAssets`
            // pre-merges them — without this, framework header/redirect
            // rules never reach Cloudflare. Idempotent for pre-merged
            // configs (explicit config wins).
            metadataAssets = { config: mergeAssetsConfigFiles(assets.config, assets) };
          } else {
            yield* Effect.logInfo(
              `Cloudflare Worker ${olds ? "update" : "create"}: uploading assets for ${name}`,
            );
            const { jwt } = yield* uploadAssets(
              accountId,
              name,
              assets,
              session,
              dispatchNamespace,
            );
            metadataAssets = {
              jwt,
              // Same `_headers`/`_redirects` fold as the keep path above.
              config: mergeAssetsConfigFiles(assets.config, assets),
            };
          }
          metadataBindings.push({ type: "assets", name: "ASSETS" });
        }
        appendAlchemyAndEnvBindings(metadataBindings, news, accountId, name);
        yield* Effect.logInfo(
          `Cloudflare Worker ${olds ? "update" : "create"}: uploading script for ${name}`,
        );
        const size =
          bundle.files
            ?.filter((file) => !file.name.endsWith(".map"))
            .reduce((acc, file) => acc + file.size, 0) ?? 0;
        const sizeKB = size / 1024;
        const sizeMB = sizeKB / 1024;
        const bundleSize = `${sizeKB > 1024 ? `${sizeMB.toFixed(2)} MB` : `${sizeKB.toFixed(2)} KB`}`;
        yield* session.note(`Uploading worker (${bundleSize}) ...`, { kind: "status" });

        // Collect container-backed classes so we can send container metadata.
        // A Durable Object-managed class merges the images of every bound
        // Container under one entry; `name` and `images` are only set for it.
        const containerRows = bindings.flatMap((b) => b.data.containers ?? []);
        yield* assertBindingContainersOnAsyncClasses(
          containerRows,
          effectNativeDurableObjectClasses(news.exports),
        );
        const containerClasses = (yield* mergeWorkerContainers(containerRows)).map(
          ({ className, name, images }) => ({ className, name, images }),
        );

        // Classes the deployed script hosts locally, by migration tag or by
        // an observed local Durable Object binding.
        const deployedDoClasses = new Set([
          ...Object.values(oldDoClassNameByLogicalId),
          ...oldBindings.flatMap((old) =>
            old.type === "durable_object_namespace" &&
            "className" in old &&
            old.className &&
            (!("scriptName" in old) || old.scriptName === undefined || old.scriptName === name)
              ? [old.className]
              : [],
          ),
        ]);

        // Compute new, renamed, and transferred classes
        const newClasses: string[] = [];
        const newSqliteClasses: string[] = [];
        const renamedClasses: { from: string; to: string }[] = [];
        const transferredClasses: { from: string; fromScript: string; to: string }[] = [];
        for (const binding of currentDoBindings) {
          let previousClassName: string | undefined = oldDoClassNameByLogicalId[binding.logicalId];
          if (!previousClassName) {
            // No DO metadata tag maps this logical id to a class — the
            // worker was created outside Alchemy (raw API / Wrangler) or
            // before these tags existed. Fall back to matching the observed
            // cloud binding by binding name so adoption reuses the existing
            // class instead of asking Cloudflare to create one that already
            // exists (which fails the migration). This is the "first deploy
            // must match the existing class name" path; once we write the
            // `alchemy:dos:` tag, subsequent renames are driven by logical id.
            const observed = oldBindings.find(
              (old) =>
                old.type === "durable_object_namespace" &&
                "className" in old &&
                old.className &&
                // Only a *locally-owned* binding proves the class exists on
                // this script. A cross-script binding under the same name —
                // e.g. this worker previously referenced another host's
                // class and now hosts its own — points at a foreign
                // namespace and must not suppress the create migration
                // (Cloudflare rejects a local binding for a class the
                // script isn't configured to implement).
                (!("scriptName" in old) ||
                  old.scriptName === undefined ||
                  old.scriptName === name) &&
                old.name === binding.bindingName,
            );
            if (observed && "className" in observed && observed.className) {
              previousClassName = observed.className;
            }
          }
          // Another binding already hosts this class on the deployed script
          // (several bindings may name one class): the class exists, so a
          // binding added for it creates nothing.
          if (
            (!previousClassName || previousClassName !== binding.className) &&
            deployedDoClasses.has(binding.className)
          ) {
            continue;
          }
          // A logical id that moved to another class while its old class is
          // still hosted by another binding is a new class, not a rename.
          if (
            previousClassName !== undefined &&
            previousClassName !== binding.className &&
            currentDoClasses.has(previousClassName)
          ) {
            previousClassName = undefined;
          }
          if (!previousClassName) {
            // A class new to this script is a host move when the declaration
            // says so: `transferredFrom` lists the former host(s) — moves
            // are always declared, never inferred, because a class deleted
            // on one worker and created on another is otherwise ambiguous
            // between "move the data" and "delete + fresh namespace". The
            // declared source must be observed to still host the namespace;
            // otherwise (fresh stage, transfer already completed) fall
            // through to a plain create.
            const fromScript = dispatchNamespace
              ? undefined
              : yield* resolveTransferSource({
                  accountId,
                  selfScriptName: name,
                  logicalId: binding.logicalId,
                  className: binding.className,
                  sources: normalizeTransferSources(binding.transferredFrom, name),
                  observedNamespaces,
                });
            if (fromScript !== undefined) {
              // Data-preserving move: ship Cloudflare's
              // `transferred_classes` migration instead of creating a
              // fresh class.
              transferredClasses.push({
                from: binding.className,
                fromScript,
                to: binding.className,
              });
              continue;
            }
            // Default all new Durable Object classes to SQLite. Cloudflare
            // recommends SQLite for new namespaces, and container-backed
            // Durable Objects require it. Several bindings may name one class
            // (e.g. two Containers sharing a class); create it once.
            if (!newSqliteClasses.includes(binding.className)) {
              newSqliteClasses.push(binding.className);
            }
          } else if (
            previousClassName !== binding.className &&
            !renamedClasses.some(
              (rename) => rename.from === previousClassName && rename.to === binding.className,
            )
          ) {
            renamedClasses.push({ from: previousClassName, to: binding.className });
          }
        }

        yield* Effect.logInfo(
          `Cloudflare Worker put: durable object reconciliation ${JSON.stringify({
            oldDoClassNameByLogicalId,
            currentDoClassNameByLogicalId,
            deletedClasses,
            renamedClasses,
            transferredClasses,
            newSqliteClasses,
          })}`,
        );

        // Pack every DO logical-id→class mapping into as few `alchemy:dos:`
        // tags as possible — one tag per DO blows Cloudflare's 10-tag limit
        // at 7+ bindings (#811).
        const alchemyDoTags = encodeDurableObjectTags(currentDoBindings);

        const alchemyTags = [...createAlchemyWorkerTags(id), ...alchemyDoTags];
        const metadataTags = Array.from(new Set([...alchemyTags, ...(news.tags ?? [])]));
        yield* validateWorkerTags(name, metadataTags, alchemyTags.length);

        // Cloudflare's declarative `exports` map: the complete Durable Object
        // lifecycle of this script. Every namespace Cloudflare reports for
        // this script stays declared with its observed storage backend
        // (adopted classes Alchemy never bound included — an undeclared
        // namespace is rejected, never silently deleted), then this deploy's
        // creates, renames, deletes and incoming transfers are applied on top.
        const exportsMap = buildDurableObjectExports({
          scriptName: name,
          observedNamespaces,
          hostedClasses: currentDoBindings.map((binding) => binding.className),
          declaredStorage: new Map(
            currentDoBindings.flatMap((binding) =>
              binding.storage === undefined ? [] : [[binding.className, binding.storage] as const],
            ),
          ),
          renamedClasses,
          deletedClasses,
          transferredClasses,
        });
        Object.assign(
          exportsMap,
          yield* workerEntrypointExports(name, news.entrypoints, Object.keys(exportsMap)),
        );
        // Cloudflare rejects the whole upload over the limit, so fail before
        // anything is uploaded (#2976).
        const exportCount = Object.keys(exportsMap).length;
        if (exportCount > MAX_SCRIPT_EXPORTS) {
          return yield* new TooManyWorkerExports({
            scriptName: name,
            count: exportCount,
            tombstones: renamedClasses.length + deletedClasses.length,
          });
        }
        const transferringIn = new Set(transferredClasses.map((transfer) => transfer.to));

        const metadataContainers = containerClasses;

        const compatibility = getCompatibility(news);
        const tailConsumers = resolveTailConsumers(news.tailConsumers);
        const streamingTailConsumers = resolveTailConsumers(news.streamingTailConsumers);
        const observability = yield* resolveObservability(news, bindings);
        const metadata: workers.PutScriptRequest["metadata"] = {
          annotations: news.version
            ? { workersMessage: news.version.message, workersTag: news.version.tag }
            : undefined,
          assets: metadataAssets,
          bindings: metadataBindings,
          bodyPart: undefined,
          cacheOptions: news.cache ?? getCacheBinding(bindings),
          compatibilityDate: compatibility.date,
          compatibilityFlags: compatibility.flags,
          containers: metadataContainers.length > 0 ? metadataContainers : undefined,
          keepAssets,
          keepBindings: undefined,
          limits: news.limits,
          logpush: news.logpush,
          mainModule: bundle.main,
          exports: nonEmptyExports(exportsMap),
          observability,
          placement: news.placement,
          tags: metadataTags,
          tailConsumers,
          streamingTailConsumers,
          usageModel: undefined,
          codeUpdateStrategy: yield* resolveCodeUpdateStrategy(news.codeUpdateStrategy),
        };
        const rolloutTraffic = getSelfRolloutTraffic(news);
        let versionId: string | undefined;
        let deploymentId: string | undefined;
        let worker: {
          id?: string | null;
          logpush?: boolean | null;
          /** The immutable script id (Cloudflare's script "tag"). */
          tag?: string | null;
        };
        // A gradual rollout (`version.traffic` < 100) deploys through the
        // versions API instead of the full-cutover script PUT. That's only
        // possible when the script already has a live deployment to split
        // traffic against (otherwise the first deploy takes 100%), and only
        // for changes a version can carry — code, bindings, compatibility
        // settings, cache. Script-level settings in the upload metadata
        // (tags, observability, limits, placement, logpush) keep their live
        // values until the next full deploy, matching
        // `wrangler versions upload` semantics.
        if (
          rolloutTraffic !== undefined &&
          existingSettings !== undefined &&
          output?.hash !== undefined &&
          !dispatchNamespace
        ) {
          const migratedClasses = [
            ...newClasses,
            ...newSqliteClasses,
            ...deletedClasses,
            ...renamedClasses.map((r) => r.to),
            ...transferredClasses.map((t) => t.to),
          ];
          if (migratedClasses.length > 0) {
            return yield* new WorkerVersionConfigError({
              message: `This deploy of '${name}' changes Durable Object classes (${migratedClasses.join(", ")}). Durable Object lifecycle changes cannot ride a gradual rollout. Deploy at 100% (remove version.traffic) first, then resume gradual rollouts.`,
            });
          }
          if (rolloutTraffic > 0) {
            // Cloudflare rejects a split between versions that declare
            // different `exports` — including the first deploy after a
            // Worker moves from `migrations` to `exports`.
            const liveExports = yield* getLiveDurableObjectExports(accountId, name);
            if (!sameDurableObjectExports(metadata.exports, liveExports)) {
              return yield* new WorkerVersionConfigError({
                message: `This deploy of '${name}' changes its Durable Object exports${liveExports === undefined ? " (its live version still uses migrations)" : ""}. A gradual rollout needs every version to declare the same exports. Deploy at 100% (remove version.traffic) first, then resume gradual rollouts.`,
              });
            }
          }
          yield* session.note(`Uploading version of ${name} (${bundleSize}) ...`, {
            kind: "status",
          });
          const created = yield* workers
            .createScriptVersion({
              accountId,
              scriptName: name,
              metadata: {
                mainModule: metadata.mainModule!,
                assets: metadata.assets,
                bindings: metadata.bindings,
                keepAssets: metadata.keepAssets,
                compatibilityDate: metadata.compatibilityDate,
                compatibilityFlags: metadata.compatibilityFlags,
                cacheOptions: metadata.cacheOptions,
                // No lifecycle changes reach this path (checked above): the
                // map only re-declares the live classes, as Cloudflare
                // requires once a Worker uses `exports`.
                exports: metadata.exports,
                annotations:
                  news.version?.alias !== undefined ||
                  news.version?.message !== undefined ||
                  news.version?.tag !== undefined
                    ? {
                        workersAlias: news.version?.alias,
                        workersMessage: news.version?.message,
                        workersTag: news.version?.tag,
                      }
                    : undefined,
              },
              files: bundle.files,
            })
            .pipe(
              Effect.retry({
                while: isBindingTargetNotFound,
                schedule: bindingTargetNotFoundRetrySchedule(),
              }),
            );
          versionId = created.id ?? undefined;
          if (versionId === undefined) {
            return yield* new WorkerVersionConfigError({
              message: `Cloudflare did not return a version id for the uploaded version of '${name}'.`,
            });
          }
          if (rolloutTraffic > 0) {
            yield* session.note(`Deploying version at ${rolloutTraffic}% of traffic ...`, {
              kind: "status",
            });
            deploymentId = yield* deployVersionTraffic({
              accountId,
              scriptName: name,
              versionId,
              traffic: rolloutTraffic,
              message: news.version?.message,
              codeUpdateStrategy: metadata.codeUpdateStrategy,
            });
          }
          worker = { id: name, logpush: existingSettings.logpush };
        } else {
          if (rolloutTraffic !== undefined) {
            // First deploy of this script (or a pre-create placeholder is
            // the only thing live) — there is no previous version worth
            // splitting traffic with, so this deploy takes 100%.
            yield* Effect.logInfo(
              `Cloudflare Worker ${name}: no previous live version to split traffic with; deploying at 100%`,
            );
          }
          if (transferringIn.size > 0) {
            // A transfer is two-phase under `exports`: this Worker first
            // declares the class `expecting-transfer` (Cloudflare rejects a
            // binding to it until the namespace arrives, so that binding is
            // held back, and its `alchemy:dos` tag too — a crash before the
            // commit then re-plans the transfer instead of creating a fresh
            // namespace), then the former host commits with a `transferred`
            // tombstone, then the full upload below binds the moved class.
            const stagedTags = Array.from(
              new Set([
                ...createAlchemyWorkerTags(id),
                ...encodeDurableObjectTags(
                  currentDoBindings.filter((binding) => !transferringIn.has(binding.className)),
                ),
                ...(news.tags ?? []),
              ]),
            );
            yield* putWorkerScript({
              accountId,
              scriptName: name,
              dispatchNamespace,
              metadata: {
                ...metadata,
                tags: stagedTags,
                bindings: metadata.bindings?.filter(
                  (binding) =>
                    !(
                      binding.type === "durable_object_namespace" &&
                      transferringIn.has(binding.className) &&
                      (binding.scriptName === undefined || binding.scriptName === name)
                    ),
                ),
              },
              files: bundle.files,
            });
            for (const fromScript of new Set(transferredClasses.map((t) => t.fromScript))) {
              yield* commitDurableObjectTransfer({
                accountId,
                fromScript,
                toScript: name,
                classNames: transferredClasses
                  .filter((transfer) => transfer.fromScript === fromScript)
                  .map((transfer) => transfer.from),
                observedNamespaces,
              });
            }
          }
          worker = yield* putWorkerScript({
            accountId,
            scriptName: name,
            dispatchNamespace,
            metadata: {
              ...metadata,
              exports: metadata.exports && settleTransfers(metadata.exports),
            },
            files: bundle.files,
          });
        }

        const { settings, durableObjectNamespaces } = yield* getWorkerSettingsWithDurableObjects(
          name,
          expectedDurableObjectClassNames,
          dispatchNamespace,
        );
        // Workers for Platforms user workers are invoked via dynamic dispatch,
        // never routed directly — they have no workers.dev subdomain, custom
        // domains, zone routes, or cron triggers. Skip all of that
        // reconciliation.
        if (dispatchNamespace) {
          return {
            workerId:
              worker.tag ??
              cachedWorkerId(output?.workerId, name) ??
              (yield* new WorkerIdNotFound({
                scriptName: name,
                message: `Cloudflare Worker: the dispatch-namespace upload for '${name}' did not return the script's immutable ID`,
              })),
            workerName: name,
            namespace: dispatchNamespace,
            logpush: worker.logpush ?? undefined,
            url: undefined,
            tags: settings.tags ?? metadata.tags,
            durableObjectNamespaces,
            accountId,
            urls: [],
            domain: undefined,
            routes: [],
            crons: [],
            tailConsumers:
              settings.tailConsumers?.map((c) => ({ service: c.service })) ?? tailConsumers,
            // The settings read endpoint doesn't expose
            // `streaming_tail_consumers`; record what this deploy uploaded.
            streamingTailConsumers,
            hash,
          } satisfies Worker["Attributes"];
        }
        // Cloudflare keeps a secret binding that a script upload omits, even
        // with an empty `keep_bindings`, so a secret dropped from `env` would
        // stay bound. Delete the secrets an earlier deploy uploaded and this
        // one did not; secrets set outside Alchemy (`wrangler secret put`,
        // the dashboard) are left alone. State written before `secretNames`
        // existed falls back to the previous `env`. Deletes run only after a
        // full upload: each one deploys a new version at 100%, which would
        // end a gradual rollout, so a rollout keeps owning the removed names.
        const uploadedSecretNames = getSecretNames(metadata.bindings);
        const previousSecretNames =
          output?.secretNames ??
          Object.entries(olds?.env ?? {}).flatMap(([key, value]) =>
            secretTextFromEnvValue(value) === undefined ? [] : [key],
          );
        const removedSecretNames = previousSecretNames.filter(
          (secretName) => !uploadedSecretNames.includes(secretName),
        );
        if (versionId === undefined) {
          const liveSecretNames = getSecretNames(settings.bindings);
          for (const secretName of removedSecretNames) {
            if (!liveSecretNames.includes(secretName)) continue;
            yield* session.note(`Deleting removed secret ${secretName} ...`, { kind: "status" });
            yield* workers
              .deleteScriptSecret({ accountId, scriptName: name, secretName })
              .pipe(Effect.catchTag("SecretNotFound", () => Effect.void));
          }
        }
        const secretNames =
          versionId === undefined
            ? uploadedSecretNames
            : [...new Set([...uploadedSecretNames, ...removedSecretNames])].sort();
        const issuesEnabled = observability.issues?.enabled ?? false;
        if (
          versionId === undefined &&
          (settings.observability?.issues?.enabled ?? false) !== issuesEnabled
        ) {
          // PATCH replaces observability; preserve the full observed configuration.
          const observed = settings.observability;
          yield* workers
            .patchScriptSetting({
              accountId,
              scriptName: name,
              observability: {
                ...observed,
                agents: observed?.agents
                  ? {
                      enabled: observed.agents.enabled ?? undefined,
                      headSamplingRate: observed.agents.headSamplingRate ?? undefined,
                      persist: observed.agents.persist ?? undefined,
                    }
                  : undefined,
                headSamplingRate: observed?.headSamplingRate ?? undefined,
                redactQueryString: observed?.redactQueryString ?? undefined,
                logs: observed?.logs
                  ? {
                      ...observed.logs,
                      destinations: observed.logs.destinations ?? undefined,
                      headSamplingRate: observed.logs.headSamplingRate ?? undefined,
                      persist: observed.logs.persist ?? undefined,
                    }
                  : undefined,
                traces: observed?.traces
                  ? {
                      ...observed.traces,
                      destinations: observed.traces.destinations ?? undefined,
                      enabled: observed.traces.enabled ?? undefined,
                      headSamplingRate: observed.traces.headSamplingRate ?? undefined,
                      persist: observed.traces.persist ?? undefined,
                      propagationPolicy: observed.traces.propagationPolicy ?? undefined,
                    }
                  : undefined,
                issues: { enabled: issuesEnabled },
              },
            })
            .pipe(
              Effect.retry({
                while: (error) => error._tag === "WorkerNotFound",
                schedule: Schedule.exponential("100 millis"),
                times: 6,
              }),
            );
        }
        // Reconcile the workers.dev settings against observed cloud state.
        // We can't diff `news.workersDev` against `olds.workersDev` here
        // because both default to `undefined` (meaning "enable") — that
        // comparison would skip the API call on every deploy where the user
        // never set the prop, leaving the subdomain in whatever state
        // Cloudflare currently has it (disabled by default, or whatever
        // a previous failed/external action left it as).
        const workersDev = resolveWorkersDev(news.workersDev);
        const observedSubdomain = yield* workers
          .getScriptSubdomain({ accountId, scriptName: name })
          .pipe(
            Effect.orElseSucceed((): workers.GetScriptSubdomainResponse => ({
              enabled: false,
              previewsEnabled: false,
            })),
          );
        if (
          workersDev.enabled !== observedSubdomain.enabled ||
          workersDev.previewsEnabled !== observedSubdomain.previewsEnabled
        ) {
          yield* session.note(
            `${workersDev.enabled || workersDev.previewsEnabled ? "Enabling" : "Disabling"} workers.dev subdomain...`,
            { kind: "status" },
          );
          // Cloudflare's script registry is eventually consistent — for the
          // first few hundred ms after `putScript` returns, POST /subdomain
          // can still get back `WorkerNotFound` (a generic "unknown error"
          // body), or a bare 500 surfaced as `InternalServerError` /
          // `UnknownCloudflareError` (code 10013). Bigger uploads race harder.
          // Retry the subdomain toggle on those transient tags with a short
          // exponential backoff; same pattern we use elsewhere in this
          // provider for DO-namespace propagation and for `putScript` itself.
          yield* setWorkerSubdomain(name, workersDev).pipe(
            Effect.retry({
              while: (error) =>
                error._tag === "WorkerNotFound" ||
                error._tag === "InternalServerError" ||
                error._tag === "UnknownCloudflareError",
              schedule: Schedule.max([Schedule.exponential(200), Schedule.recurs(15)]),
            }),
          );
        }
        // Custom domains are managed only when `domain` is declared on props
        // (#942): an omitted `domain` leaves live attachments alone — and
        // spares a plain workers.dev Worker the listDomains call on every
        // deploy (#926) — while `domain: null` explicitly detaches
        // everything. When managed, the canonical name + aliases + redirect
        // hostnames are all attached (DNS + edge certificate); redirect
        // hostnames additionally get a redirect rule, which runs before the
        // Worker so those requests never invoke it. Unmanaged domains
        // persisted in state carry forward so read keeps observing them.
        const manageCustomDomains = news.domain !== undefined;
        const domainConfig = yield* resolveWorkerDomain(news.domain);
        const previousDomain = stateWorkerDomain(output);
        let effectiveDomain = manageCustomDomains ? domainConfig : previousDomain;
        if (!manageCustomDomains && previousDomain !== undefined) {
          // Unmanaged, but state remembers domains: observe which of them
          // are actually still attached and carry only those forward —
          // stale state entries (e.g. legacy records whose attach never
          // happened, or hostnames detached out-of-band) must not
          // resurface in `urls`. Plain workers.dev Workers (no persisted
          // domains) never pay this listDomains call (#926).
          const live = new Set(
            yield* workers.listDomains({ accountId, service: name }).pipe(
              Effect.map((r) => (r.result ?? []).flatMap((d) => (d.hostname ? [d.hostname] : []))),
              Effect.orElseSucceed(() => [] as string[]),
            ),
          );
          const serving = [
            ...(live.has(previousDomain.name) ? [previousDomain.name] : []),
            ...previousDomain.aliases.filter((h) => live.has(h)),
          ];
          effectiveDomain =
            serving.length > 0
              ? {
                  name: serving[0],
                  aliases: serving.slice(1),
                  redirects: previousDomain.redirects.filter((h) => live.has(h)),
                }
              : undefined;
        }
        if (manageCustomDomains) {
          const desiredHostnames = domainConfig
            ? [domainConfig.name, ...domainConfig.aliases, ...domainConfig.redirects]
            : [];
          yield* session.note(`Reconciling custom domains (${desiredHostnames.length}) ...`, {
            kind: "status",
          });
          // Capture hostname → zone for *currently attached* domains before
          // reconcile detaches removed ones — a removed redirect hostname's
          // zone is otherwise unresolvable and its rule couldn't be cleaned.
          const liveBeforeReconcile = yield* workers.listDomains({ accountId, service: name }).pipe(
            Effect.map((r) =>
              (r.result ?? []).flatMap((d) =>
                d.hostname && d.zoneId ? [[d.hostname, d.zoneId] as const] : [],
              ),
            ),
            Effect.orElseSucceed(() => []),
          );
          const reconciled = yield* reconcileDomains(
            name,
            desiredHostnames,
            domainConfig?.zone,
            domainConfig?.previews,
          );
          const zoneIdByHostname = new Map([
            ...liveBeforeReconcile,
            ...reconciled.map((d) => [d.hostname, d.zoneId] as const),
          ]);
          yield* reconcileRedirectRules({
            scriptName: name,
            domain: domainConfig,
            zoneIdByHostname,
            previousRedirects: previousDomain?.redirects ?? [],
          });
          effectiveDomain = domainConfig;
        }
        const urls = yield* computeWorkerUrls({
          scriptName: name,
          workersDev,
          domain: effectiveDomain,
          uploadedVersionId: versionId,
          uploadedVersionAlias: news.version?.alias,
        });
        const desiredRoutes = yield* normalizeRoutes(news.routes);
        const previousRoutes = output?.routes ?? [];
        if (desiredRoutes.length > 0 || previousRoutes.length > 0) {
          yield* session.note(`Reconciling worker routes (${desiredRoutes.length}) ...`, {
            kind: "status",
          });
        }
        const routes = yield* reconcileRoutes(name, desiredRoutes, previousRoutes);
        // Version-affinity transform rules (`version.affinity`): pin each
        // user to one version during gradual rollouts by filling the
        // version-key header from a stable request property, on every zone
        // this Worker serves on. Runs after the domain/route reconciles so
        // freshly attached surfaces resolve their zones, and also when only
        // *previous* state holds rules, so removing affinity converges.
        const affinity = news.version?.parent == null ? news.version?.affinity : undefined;
        const previousAffinityZoneIds = output?.affinityZoneIds ?? [];
        let affinityZoneIds: string[] | undefined;
        if (affinity !== undefined || previousAffinityZoneIds.length > 0) {
          const resolvedAffinity =
            affinity !== undefined ? yield* resolveVersionAffinity(affinity) : undefined;
          let hostsByZone: Map<string, AffinityZoneHost[]> | undefined;
          if (resolvedAffinity !== undefined) {
            hostsByZone = new Map();
            const addHost = (zoneId: string, host: AffinityZoneHost) => {
              const hosts = hostsByZone!.get(zoneId) ?? [];
              hosts.push(host);
              hostsByZone!.set(zoneId, hosts);
            };
            // Serving hostnames from *observed* domain attachments (covers
            // managed, unmanaged, and adopted domains alike); redirect
            // hostnames 301 before the Worker and never need a key.
            const redirectHosts = new Set(effectiveDomain?.redirects ?? []);
            const attached = yield* workers
              .listDomains({ accountId, service: name })
              .pipe(Effect.map((r) => r.result ?? []));
            for (const d of attached) {
              if (!d.hostname || !d.zoneId || redirectHosts.has(d.hostname)) {
                continue;
              }
              addHost(d.zoneId, { host: d.hostname, wildcard: false });
            }
            for (const route of routes) {
              const host = route.pattern.split("/")[0];
              if (!host || host.includes('"')) continue;
              addHost(route.zoneId, { host, wildcard: host.includes("*") });
            }
            if (hostsByZone.size === 0) {
              return yield* new WorkerVersionConfigError({
                message:
                  `version.affinity pins users via a zone Transform Rule setting the ${AFFINITY_HEADER} header, which only sees zone traffic — give '${name}' a custom domain (\`domain\`) or zone \`routes\`. ` +
                  `On the bare workers.dev URL, clients must send the header themselves.`,
              });
            }
            yield* session.note("Reconciling version-affinity rules ...", { kind: "status" });
          }
          const placed = yield* reconcileAffinityRules({
            scriptName: name,
            desired:
              resolvedAffinity !== undefined && hostsByZone !== undefined
                ? { affinity: resolvedAffinity, hostsByZone }
                : undefined,
            previousZoneIds: previousAffinityZoneIds,
          });
          affinityZoneIds = placed.length > 0 ? placed : undefined;
        }
        const desiredCrons = normalizeCrons([...getCronBindings(bindings), ...(news.crons ?? [])]);
        const previousCrons = output?.crons ?? [];
        // Same gating as read: skip getScriptSchedule when neither props nor
        // prior state indicate cron management (#926).
        const crons =
          desiredCrons.length > 0 || previousCrons.length > 0
            ? yield* reconcileCrons(name, desiredCrons, previousCrons, session)
            : [];
        if (!dispatchNamespace && versionId === undefined) {
          // Same eventual-consistency window as `setWorkerSubdomain`: on a
          // Worker's first deploy, GET /deployments can still return
          // `WorkerNotFound` (code 10007) after `putScript` succeeded (#2999).
          const { deployments } = yield* workers
            .listScriptDeployments({ accountId, scriptName: name })
            .pipe(
              Effect.retry({
                while: (error) => error._tag === "WorkerNotFound",
                schedule: Schedule.max([Schedule.exponential(200), Schedule.recurs(8)]),
              }),
            );
          const active = deployments[0];
          deploymentId = active?.id;
          versionId = active?.versions.find((version) => version.percentage === 100)?.versionId;
        }
        return {
          // The immutable script ID. The gradual-rollout branch deploys via
          // the versions API (no script PUT response), and rows persisted by
          // older releases carried the script *name* here — both fall back
          // to a lazy listing lookup.
          workerId:
            worker.tag ??
            cachedWorkerId(output?.workerId, name) ??
            (yield* findWorkerId(accountId, name)),
          workerName: name,
          namespace: undefined,
          logpush: worker.logpush ?? undefined,
          url: urls[0],
          urls,
          domain: effectiveDomain,
          tags: settings.tags ?? metadata.tags,
          durableObjectNamespaces,
          accountId,
          routes,
          crons,
          // Observed post-upload settings are authoritative: the gradual
          // rollout branch above deploys via the versions API, which leaves
          // script-level settings (tail consumers included) at their live
          // values until the next full deploy.
          tailConsumers:
            settings.tailConsumers?.map((c) => ({ service: c.service })) ?? tailConsumers,
          // GET script-settings has no `streaming_tail_consumers` field (the
          // API only carries it on upload metadata), so the uploaded value is
          // authoritative here. In the gradual-rollout branch the versions
          // API leaves script-level settings live-as-is, matching how the
          // metadata surface treats every other script-level field.
          streamingTailConsumers,
          versionOf: undefined,
          versionId,
          deploymentId,
          affinityZoneIds,
          secretNames,
          hash,
        } satisfies Worker["Attributes"];
      });

      // Compare the desired assets against the deployed asset-content hash.
      //
      // For `AssetsWithHash` (the documented `Command.Build` contract) the
      // upstream build already produced an authoritative hash — compare
      // strings without touching the filesystem. Reading the directory here
      // would crash when the prior state was written on a different machine
      // and the path doesn't exist locally, blocking any local reapply even
      // though the precomputed hash is right there in props.
      //
      // For the plain `string` / `AssetsProps` shapes there is no hash in
      // props, so read + hash the directory exactly like the apply path does
      // (`readAssets`) and compare against the stored content hash — an
      // unchanged tree converges to a noop plan instead of a forever-dirty
      // conservative update. The overall read cost is unchanged: previously
      // every plan reported "changed" and `putWorker` read the tree during
      // apply only to discover nothing changed (`keepAssets`); now the diff
      // reads it and a match skips reconcile entirely. A directory that is
      // missing or invalid at plan time (e.g. produced by an upstream build
      // step that only runs during apply) degrades to "changed" — apply
      // reads it once and either uploads or surfaces the real typed error.
      const assetsChanged = Effect.fn(function* (
        assets: WorkerProps["assets"],
        output: Worker["Attributes"],
      ) {
        if (!assets) {
          return false;
        }
        // An explicitly-undefined `hash` (`{ directory, hash: maybe }`) is
        // the hash-less shape, not a supplied hash — fall through to the
        // directory read instead of comparing undefined forever-dirty.
        if (Predicate.hasProperty(assets, "hash") && assets.hash !== undefined) {
          return assets.hash !== output.hash?.assets;
        }
        const read = yield* prepareAssets(assets).pipe(
          Effect.catchTag(
            ["PlatformError", "AssetTooLargeError", "TooManyAssetsError"],
            () => Effect.undefined,
          ),
        );
        return read === undefined || read.hash !== output.hash?.assets;
      });

      const hasChanged = Effect.fn(function* (
        id: string,
        fqn: string,
        props: WorkerProps,
        output: Worker["Attributes"],
        bindings: readonly ResourceBinding<Worker["Binding"]>[] | undefined,
        accountId: string,
      ) {
        // #745: metadata-only edits (compatibility, observability, placement,
        // limits, logpush, env literals, bindings, subdomain config, tags)
        // don't touch the bundle/vite/asset-content hashes below, so compare a
        // hash of that surface first. Skipped when bindings are still
        // unresolved: the hash can't be computed deterministically here, and
        // the eventual apply stores it once bindings resolve.
        if (bindings) {
          // For a version worker, `Worker.URL` resolves to the *aliased
          // preview URL* (see `putWorkerVersion`) — recompute the same
          // value here so the metadata hash matches what the apply stored
          // and unchanged deploys stay noops.
          const versionParent =
            props.version?.parent != null
              ? (resolveVersionParentName(props.version) ?? output.versionOf)
              : undefined;
          const previewParent =
            props.preview?.of != null
              ? (resolvePreviewParentName(props.preview) ?? output.previewOf)
              : undefined;
          const resolveBoundSelfUrl = Effect.gen(function* () {
            if (previewParent !== undefined) {
              return output.url;
            }
            if (versionParent !== undefined) {
              const alias = yield* resolveVersionAlias(id, props, versionParent);
              return alias !== undefined
                ? `https://${alias}-${versionParent}.${yield* getAccountSubdomain(accountId)}.workers.dev`
                : undefined;
            }
            return yield* resolveSelfUrl(output.workerName, props, accountId);
          });
          const selfUrl = hasSelfUrlBinding(bindings) ? yield* resolveBoundSelfUrl : undefined;
          const metadataHash = yield* resolveWorkerMetadataHash({
            props,
            bindings,
            accountId,
            stack: { name: stack.name, stage: stack.stage },
            selfUrl,
          });
          if (metadataHash !== output.hash?.metadata) {
            return true;
          }
        }
        // Assets-only Worker — there is no bundle to hash. A stored bundle
        // hash means the Worker previously had a script and is being
        // converted to assets-only, which must deploy.
        if (isAssetsOnly(props)) {
          if (output.hash?.bundle !== undefined) {
            return true;
          }
          // No assets either — the config is invalid; report "changed" so
          // the apply runs and surfaces the descriptive error.
          if (!props.assets) {
            return true;
          }
          return yield* assetsChanged(props.assets, output);
        }
        // The source recomputes the hash slots it owns (without building
        // where it can) and any defined slot that differs from state means
        // an update. `additionalWorkspaces` is auxiliary metadata for the
        // input hash, never a change signal.
        const source = yield* resolveSource(props);
        const slots = yield* source.hash(
          makeSourceContext({
            dotAlchemy,
            id,
            fqn,
            workerName: output.workerName,
            props,
            compatibility: getCompatibility(props),
            stack: { name: stack.name, stage: stack.stage },
          }),
          output.hash,
        );
        for (const slot of ["bundle", "input", "assets"] as const) {
          if (slots[slot] !== undefined && slots[slot] !== output.hash?.[slot]) {
            return true;
          }
        }
        if (source.ownsAssets) {
          // Source-owned assets are covered by the `input` hash.
          return false;
        }
        if (props.source || props.vite) {
          // An external or vite build may write the `assets` directory
          // itself, so it can't be read before the build: only a supplied
          // hash proves it unchanged.
          if (!props.assets) {
            return false;
          }
          const assetsHash = Predicate.hasProperty(props.assets, "hash")
            ? props.assets.hash
            : undefined;
          return assetsHash === undefined || assetsHash !== output.hash?.assets;
        }
        return yield* assetsChanged(props.assets, output);
      });

      return Worker.Provider.of({
        stables: ["workerId", "workerName"],
        list: () =>
          Effect.gen(function* () {
            const { accountId } = yield* yield* CloudflareEnvironment;
            // Account-scoped enumeration of every Worker script. The
            // per-script `read` makes several extra calls (subdomain,
            // settings, domains, schedule) to fully hydrate
            // url/durableObjectNamespaces/domains/crons. Doing that for
            // every script on the account is both expensive (4 calls × N)
            // and fragile — a single script with a binding shape the
            // settings schema doesn't know about would break the whole
            // listing (the same reason `read` deliberately avoids
            // `listScripts`). For `list()` we hydrate the core identifying
            // and settings fields that come straight from the script
            // metadata and leave the binding-derived fields at the same
            // defaults `read` returns when those sub-resources are absent
            // (`url: undefined`, `durableObjectNamespaces: {}`,
            // `domains: []`, `crons: []`). `accountId` + `workerName` are
            // sufficient for `delete`.
            return yield* workers.listScripts.pages({ accountId }).pipe(
              Stream.runCollect,
              Effect.map((chunk) =>
                Array.from(chunk).flatMap((page) =>
                  // Annotate the element type as the full `Attributes` shape
                  // (incl. the optional `hash`) so it matches `read` exactly.
                  // `list()` is an inference source for the provider's resource
                  // type; a narrower element (e.g. via `satisfies`, which omits
                  // `hash`) would derail `Res` inference and cascade every
                  // lifecycle method's requirement channel to `never`.
                  (page.result ?? []).flatMap((script): Worker["Attributes"][] =>
                    script.id
                      ? [
                          {
                            accountId,
                            // Practically always present. Fall back to the
                            // name (healed by the per-script read), never
                            // the "" that marks an unuploaded stub.
                            workerId: script.tag ?? script.id,
                            workerName: script.id,
                            namespace: undefined,
                            logpush: script.logpush ?? undefined,
                            url: undefined,
                            tags: script.tags ?? undefined,
                            durableObjectNamespaces: {},
                            urls: [],
                            domain: undefined,
                            routes: [],
                            crons: [],
                          },
                        ]
                      : [],
                  ),
                ),
              ),
            );
          }),
        diff: Effect.fn(function* ({ id, fqn, news: desired, olds, output, newBindings }) {
          const { accountId } = yield* yield* CloudflareEnvironment;
          // Effect-valued `env` entries (tagged Worker classes / resource
          // Effects — the circular-bindings pattern) never resolve at plan
          // time and are dropped from persisted props by `stripUnresolved`
          // at the commit boundary. Their deploy-time identity is carried by
          // the resolved binding data, which the metadata hash below covers.
          // Strip them before the resolution check so a tag in `env` doesn't
          // force the raw-props fallback — which compares the Effect's JSON
          // form against the stripped stored props and re-plans an update
          // forever (#874).
          const news = stripEffects(desired);
          if (!isResolved(news)) return undefined;
          if ((output?.accountId ?? accountId) !== accountId) {
            return { action: "replace" };
          }
          // An account-level script and a dispatch-namespace ("user worker")
          // script are distinct cloud resources; moving a Worker into, out of,
          // or between namespaces requires a replacement.
          const newNamespace = resolveNamespaceName(news.namespace);
          const oldNamespace = output?.namespace ?? resolveNamespaceName(olds?.namespace);
          if (newNamespace !== oldNamespace) {
            return { action: "replace" };
          }
          // A version worker (version.parent), a Preview Worker
          // (preview.of), and a script-owning Worker are distinct cloud
          // resources — switching mode or parent is a replacement.
          const newIsVersion = news.version?.parent != null;
          const oldIsVersion = output?.versionOf !== undefined || olds?.version?.parent != null;
          if (newIsVersion !== oldIsVersion) {
            return { action: "replace" };
          }
          if (newIsVersion) {
            const newParent = resolveVersionParentName(news.version);
            const oldParent = output?.versionOf ?? resolveVersionParentName(olds?.version);
            if (newParent !== undefined && oldParent !== undefined && newParent !== oldParent) {
              return { action: "replace" };
            }
          }
          const newIsPreview = news.preview?.of != null;
          const oldIsPreview = output?.previewOf !== undefined || olds?.preview?.of != null;
          if (newIsPreview !== oldIsPreview) {
            return { action: "replace" };
          }
          if (newIsPreview) {
            const newParent = resolvePreviewParentName(news.preview);
            const oldParent = output?.previewOf ?? resolvePreviewParentName(olds?.preview);
            if (newParent !== undefined && oldParent !== undefined && newParent !== oldParent) {
              return { action: "replace" };
            }
          }
          const oldWorkerName = output?.workerName ?? (yield* createWorkerName(id, olds?.name));
          // Auto-generated names are engine-owned: the deployed name stays
          // authoritative even if the generator would name this id
          // differently today (a Worker replace would also destroy its
          // Durable Object storage). Only an explicit user-provided name
          // can force a replace.
          const workerName = news.name ?? oldWorkerName;
          if (workerName !== oldWorkerName) {
            return { action: "replace" };
          }
          if (!output) {
            return;
          }
          // Compare the full domain config — name, aliases (ordered: they
          // drive `urls` order), and redirects — against persisted state
          // (with legacy `domains`-list state migrated on the fly).
          const newDomainConfig = yield* resolveWorkerDomain(news.domain);
          const oldDomainConfig = stateWorkerDomain(output);
          const domainKey = (d: ResolvedWorkerDomain | undefined) =>
            d === undefined
              ? ""
              : JSON.stringify([
                  d.name,
                  d.aliases,
                  [...d.redirects].sort(),
                  d.zone ?? null,
                  d.previews === true,
                ]);
          // An omitted `domain` unmanages the surface (#942): reconcile
          // carries previously-observed custom domains forward in state, so
          // comparing the empty desired config against those would report a
          // dirty plan on every deploy, forever. Only a declared `domain`
          // (including `null`, the explicit detach-all) participates.
          const domainsChanged =
            news.domain !== undefined && domainKey(newDomainConfig) !== domainKey(oldDomainConfig);
          const newCrons = normalizeCrons([
            ...(Array.isArray(newBindings)
              ? getCronBindings(newBindings as ResourceBinding<Worker["Binding"]>[])
              : []),
            ...(news.crons ?? []),
          ]).sort();
          const oldCrons = [...(output?.crons ?? [])].sort();
          const cronsChanged =
            newCrons.length !== oldCrons.length ||
            newCrons.some((cron, index) => cron !== oldCrons[index]);
          const newRouteKeys = (yield* normalizeRoutes(news.routes)).map(routeKey).sort();
          const oldRouteKeys = (output?.routes ?? []).map(routeKey).sort();
          const routesChanged =
            newRouteKeys.length !== oldRouteKeys.length ||
            newRouteKeys.some((key, index) => key !== oldRouteKeys[index]);
          // `url` is `urls[0]`: the canonical custom domain when one is
          // configured (or carried forward from state when the surface is
          // unmanaged, #942/#975), else the stable workers.dev URL. It's
          // stable across this update exactly when the recomputed value
          // matches what's deployed. Carry it forward as a stable only
          // then, so downstream resources that reference `worker.url`
          // (e.g. a GitHub Webhook delivery URL built via
          // `Output.interpolate`) resolve it to a concrete value during
          // planning instead of an unresolved Output — otherwise every
          // worker update spuriously re-updates them. Previews-only mode
          // and version workers derive `url` from version preview URLs —
          // never assumed stable here.
          const newWorkersDev = resolveWorkersDev(news.workersDev);
          const effectiveDomainConfig =
            news.domain !== undefined ? newDomainConfig : oldDomainConfig;
          const newUrl = newIsVersion
            ? undefined
            : effectiveDomainConfig !== undefined
              ? `https://${effectiveDomainConfig.name}`
              : newWorkersDev.enabled
                ? (output.urls ?? []).find(
                    (u) =>
                      isWorkersDevHostname(urlHostname(u)) &&
                      urlHostname(u).startsWith(`${workerName}.`),
                  )
                : undefined;
          const urlStable = newUrl !== undefined && newUrl === output.url;
          // `durableObjectNamespaces` maps each hosted DO class name to the
          // namespace id Cloudflare assigned it. Those ids are permanent for
          // the lifetime of a (worker, class) pair, so the map only changes
          // when a class is added or removed — never on a plain code/config
          // update. Carry it forward as a stable whenever the set of local DO
          // class names is unchanged, for the same reason as `url` above:
          // downstream resources that bind a DO namespace via
          // `worker.durableObjectNamespaces[name]` (e.g. a Container attached
          // to a DO) must resolve it to a concrete value during planning.
          // Otherwise the binding holds an unresolved Output, which
          // `diffBindings` treats as "changed", spuriously re-updating the
          // bound resource on every deploy. Class names are structural (not the
          // namespace id), so this comparison holds even when `newBindings` is
          // otherwise unresolved.
          const newDoClassNames = Array.isArray(newBindings)
            ? getExpectedDurableObjectClassNames(
                (newBindings as ResourceBinding<Worker["Binding"]>[]).flatMap(
                  (b) => b.data.bindings ?? [],
                ),
                workerName,
              ).sort()
            : [];
          const oldDoClassNames = Object.keys(output.durableObjectNamespaces ?? {}).sort();
          const doNamespacesStable =
            oldWorkerName === workerName &&
            newDoClassNames.length === oldDoClassNames.length &&
            newDoClassNames.every((name, i) => name === oldDoClassNames[i]);
          // Rows persisted by older releases carried the script *name* in
          // `workerId` (interrupted precreates a provisional ""). Plan one
          // update even when nothing else changed, so reconcile re-records
          // the immutable Worker ID.
          const legacyWorkerId = cachedWorkerId(output.workerId, output.workerName) === undefined;
          // Previews deployed by older releases recorded no namespaces, so
          // their classes' container applications never attached. Plan one
          // update so reconcile records them.
          const previewNamespacesMissing = newIsPreview && !doNamespacesStable;
          // A retiring class the Worker still has: its objects haven't all
          // moved out yet, and the next deploy carries the move on.
          const retirementPending =
            Array.isArray(newBindings) &&
            (newBindings as ResourceBinding<Worker["Binding"]>[])
              .flatMap((binding) => binding.data.retiringClasses ?? [])
              .some(({ className }) => className in (output.durableObjectNamespaces ?? {}));
          if (
            legacyWorkerId ||
            previewNamespacesMissing ||
            retirementPending ||
            domainsChanged ||
            routesChanged ||
            cronsChanged ||
            (yield* hasChanged(
              id,
              fqn,
              // `stripEffects` keeps plain data only, so it drops the hook
              // functions and RegExp filters of `build` plugins. Hashing
              // builds the bundle, which needs them as written.
              (desired as WorkerProps).build === undefined
                ? news
                : { ...news, build: (desired as WorkerProps).build },
              output,
              Array.isArray(newBindings)
                ? (newBindings as ResourceBinding<Worker["Binding"]>[])
                : undefined,
              accountId,
            ))
          ) {
            // The immutable script ID is always stable across an update —
            // except the healing update above, where its value is about to
            // change from the legacy shape to the real ID (downstream
            // consumers must see the fresh value).
            const stables: string[] = legacyWorkerId ? [] : ["workerId"];
            if (oldWorkerName === workerName) {
              stables.push("workerName");
            }
            if (urlStable) {
              stables.push("url");
            }
            if (doNamespacesStable) {
              stables.push("durableObjectNamespaces");
            }
            return { action: "update", stables: stables.length > 0 ? stables : undefined };
          }
          // Machine-local source paths and resource-backed `env` values have
          // already been compared by their content hashes and canonical
          // binding data. Ignore those representations in the raw fallback so
          // checkout paths and resource attribute projections do not force
          // perpetual updates (#745).
          if (Array.isArray(newBindings)) {
            const normalizeComparedProps = (props: WorkerProps) => {
              // `codeUpdateStrategy` applies to a deploy, not to stored
              // state: changing it alone must not redeploy (and so reset)
              // the Worker's Durable Objects.
              const { env: _env, codeUpdateStrategy: _codeUpdateStrategy, ...rest } = props;
              return {
                ...rest,
                // A namespace is identified by its name (compared above);
                // its other attributes, like `scriptCount`, change as user
                // Workers are uploaded into it.
                ...(props.namespace !== undefined
                  ? { namespace: resolveNamespaceName(props.namespace) }
                  : undefined),
                ...(props.main !== undefined ? { main: "<source>" } : undefined),
                ...(props.assets
                  ? {
                      assets: {
                        ...(typeof props.assets === "string" ? undefined : props.assets),
                        directory: "<source>",
                      },
                    }
                  : undefined),
                ...(props.vite ? { vite: { ...props.vite, rootDir: "<source>" } } : undefined),
              };
            };
            if (
              olds !== undefined &&
              !havePropsChanged(normalizeComparedProps(olds), normalizeComparedProps(news))
            ) {
              return { action: "noop" };
            }
          }
        }),
        observe: Effect.fn(function* ({ id, news }) {
          // The script precreate (or, for a dispatch-namespace worker,
          // reconcile) writes to. A version/preview worker uploads to its
          // parent's script and claims none of its own.
          if (news.version?.parent != null || news.preview?.of != null) return undefined;
          // Neither name nor namespace can be checked until it resolves.
          if (!isResolved(news.name) || !isResolved(news.namespace)) return Unresolved;
          const { accountId } = yield* yield* CloudflareEnvironment;
          const name = yield* createWorkerName(id, news.name);
          const namespace = resolveNamespaceName(news.namespace);
          if (
            namespace !== undefined &&
            (yield* findDispatchNamespaceScript(accountId, namespace, name)) === undefined
          ) {
            return undefined;
          }
          const settings = yield* getScriptSettings(accountId, name, namespace).pipe(
            Effect.catchTags({
              WorkerNotFound: () => Effect.undefined,
              WorkerHasNoVersions: () => Effect.undefined,
              DispatchNamespaceScriptNotFound: () => Effect.undefined,
              DispatchNamespaceNotFound: () => Effect.undefined,
            }),
          );
          if (settings === undefined) return undefined;
          const observed = { workerName: name };
          return hasAlchemyWorkerTags(id, settings.tags ?? []) ? observed : Unowned(observed);
        }),
        precreate: Effect.fn(function* ({ id, news, session, bindings: declared }) {
          const { accountId } = yield* yield* CloudflareEnvironment;
          yield* assertCloudflareTelemetryCompatibility(news as WorkerProps, declared);
          const name = yield* createWorkerName(id, news.name);
          // A version worker uploads to its parent's script during
          // reconcile; pre-creating a placeholder script under this
          // resource's own generated name would leave a stray script behind.
          // Version workers can't host Durable Object / Workflow classes, so
          // no placeholder is needed for circular bindings either. (`news`
          // is raw here — `version.parent` may be an unresolved ref, but its
          // *presence* is statically known.)
          if (news.version?.parent != null || news.preview?.of != null) {
            yield* Effect.logInfo(
              `Cloudflare Worker precreate: skipping stub for ${news.preview?.of != null ? "Preview" : "version"} worker ${id}`,
            );
            return {
              // Provisional: a version worker resolves its parent's
              // immutable ID at reconcile — nothing observes this stub row
              // (version workers have no circular bindings).
              workerId: "",
              workerName: name,
              namespace: undefined,
              logpush: undefined,
              url: undefined,
              tags: undefined,
              durableObjectNamespaces: {},
              accountId,
              urls: [],
              domain: undefined,
              routes: [],
              crons: [],
            } satisfies Worker["Attributes"];
          }
          // A Workers for Platforms user worker can't be pre-created: precreate
          // runs on raw, *unresolved* props (so resources in a dependency cycle
          // can signal early), meaning a `namespace` that references the
          // namespace resource is still an unresolved Output here, and the
          // namespace itself may not be deployed yet. There's also nothing to
          // pre-create — a user worker is dispatched to by name, never bound to
          // circularly. Return a stub; `reconcile` performs the real upload
          // once props resolve and the namespace exists.
          if (news.namespace != null) {
            yield* Effect.logInfo(
              `Cloudflare Worker precreate: skipping stub for dispatch-namespace worker ${name}`,
            );
            return {
              // Provisional: reconcile records the real immutable ID from
              // the dispatch upload — nothing observes this stub row (user
              // workers are dispatched by name, never bound circularly).
              workerId: "",
              workerName: name,
              // Recorded only once resolved: cleanup deletes from this
              // namespace, and must not fall back to the account endpoint.
              namespace: isResolved(news.namespace)
                ? resolveNamespaceName(news.namespace)
                : undefined,
              logpush: undefined,
              url: undefined,
              tags: undefined,
              durableObjectNamespaces: {},
              accountId,
              urls: [],
              domain: undefined,
              routes: [],
              crons: [],
            } satisfies Worker["Attributes"];
          }
          const dispatchNamespace = resolveNamespaceName(news.namespace);
          // Retiring classes the script doesn't have are left out, as reconcile
          // leaves them out: a placeholder that declared them would create them.
          const retiring = declared.flatMap((binding) => binding.data.retiringClasses ?? []);
          const hosted =
            retiring.length === 0
              ? undefined
              : hostedClasses(
                  (yield* getScriptSettings(accountId, name, dispatchNamespace).pipe(
                    Effect.catchTags({
                      WorkerNotFound: () => Effect.undefined,
                      WorkerHasNoVersions: () => Effect.undefined,
                      DispatchNamespaceScriptNotFound: () => Effect.undefined,
                      DispatchNamespaceNotFound: () => Effect.undefined,
                    }),
                  ))?.bindings,
                  declared,
                  name,
                );
          const unknownRetiring = new Set(
            retiring
              .filter(({ className }) => !hosted?.has(className))
              .map(({ className }) => className),
          );
          const bindings = withoutClasses(declared, name, unknownRetiring);
          const exportMap = withoutExports(news, unknownRetiring).exports ?? {};
          // A worker hosts Durable Object classes from two independent sources:
          // Effect-native DO *exports* (classes defined in the worker entry) and
          // DO *bindings* declared in `env` — e.g. a bare `Cloudflare.DurableObject`
          // that fronts a Container image. The placeholder must declare *every*
          // hosted class so each namespace is created here. A class that exists
          // only as a binding (a container-fronted DO) is otherwise absent from
          // this stub, and a resource caught in a worker<->container dependency
          // cycle — which resolves `worker.durableObjectNamespaces[className]`
          // against the precreate stub rather than the final reconcile output —
          // fails because the namespace id it needs never surfaced.
          const exportDerived = Object.keys(exportMap)
            .filter((logicalId) => isDurableObjectExport(exportMap[logicalId]))
            .map((logicalId) => ({ logicalId, className: logicalId }));
          // Transfer-destination classes are excluded from the placeholder
          // entirely (class list, bindings, tags): Cloudflare forbids
          // creating the destination class of a `transferred_classes`
          // migration ahead of the transfer, so `reconcile` must perform it
          // with the real upload. (`transferredFrom` may still be an
          // unresolved Output here — precreate runs on raw props — but only
          // its presence matters.)
          const durableObjects = mergeDurableObjectClasses(
            exportDerived,
            getDurableObjectBindings(bindings, name),
          ).filter((binding) => !binding.transferredFrom);
          const doClasses = durableObjects.map((binding) => binding.className);
          // Only attach container metadata for classes actually fronted by a
          // Container binding (mirrors reconcile's `containerClasses`).
          // Mapping every DO class to a container would wrongly mark plain DOs
          // as container-backed in the placeholder.
          yield* assertBindingContainersOnAsyncClasses(
            bindings.flatMap((b) => b.data.containers ?? []),
            exportDerived.map((binding) => binding.className),
          );
          const containers = Array.from(
            new Set(bindings.flatMap((b) => (b.data.containers ?? []).map((c) => c.className))),
          ).map((className) => ({ className }));
          const alchemyDoTags = encodeDurableObjectTags(durableObjects);
          const alchemyTags = [...createAlchemyWorkerTags(id), ...alchemyDoTags];
          const tags = Array.from(new Set([...alchemyTags, ...(news.tags ?? [])]));
          yield* validateWorkerTags(name, tags, alchemyTags.length);
          yield* Effect.logInfo(`Cloudflare Worker precreate: starting ${name}`);
          yield* Effect.logInfo(
            `Cloudflare Worker precreate: durable objects ${JSON.stringify(durableObjects)}`,
          );
          const existingSettings = yield* getScriptSettings(
            accountId,
            name,
            dispatchNamespace,
          ).pipe(
            // A freshly pre-created stub can briefly report "has no
            // versions" before its first version registers — treat it the
            // same as a missing worker (nothing to adopt yet). For a user
            // worker the dispatch-namespace endpoints report a missing
            // script as `DispatchNamespaceScriptNotFound` (and a missing
            // namespace as `DispatchNamespaceNotFound`).
            Effect.catchTags({
              WorkerNotFound: () => Effect.undefined,
              WorkerHasNoVersions: () => Effect.undefined,
              DispatchNamespaceScriptNotFound: () => Effect.undefined,
              DispatchNamespaceNotFound: () => Effect.undefined,
            }),
          );
          let durableObjectNamespaces = getDurableObjects(existingSettings?.bindings);
          // An existing script can be reused only when it already hosts every
          // class: cycle peers need each namespace id now, and a class only
          // gets a namespace when an upload declares it. An adopted Worker
          // that never hosted these classes (#3590) gets the placeholder too.
          const missingDoClasses = doClasses.filter(
            (className) => !durableObjectNamespaces[className],
          );

          let placeholder: { tag?: string | null } | undefined;
          if (existingSettings && missingDoClasses.length === 0) {
            // Engine has already cleared this resource for write via
            // `observe` or `read` + AdoptPolicy. Either we own it (matching
            // tags) or the user opted in to a takeover (`--adopt` / `adopt(true)`).
            yield* Effect.logInfo(`Cloudflare Worker precreate: reusing existing ${name}`);
          } else {
            yield* session.note("Pre-creating worker...", { kind: "status" });
            if (existingSettings) {
              yield* Effect.logInfo(
                `Cloudflare Worker precreate: declaring Durable Objects ${JSON.stringify(missingDoClasses)} on existing ${name}`,
              );
            }
            // Classes the existing script already hosts stay declared with
            // their observed storage: an upload that omits one is rejected.
            const doExports = buildDurableObjectExports({
              scriptName: name,
              observedNamespaces: existingSettings
                ? yield* listDurableObjectNamespaces(accountId, dispatchNamespace)
                : [],
              hostedClasses: doClasses,
              // A fresh class gets the storage its binding declares
              // (SQLite unless stated).
              declaredStorage: new Map(
                durableObjects.flatMap((binding) =>
                  binding.storage === undefined
                    ? []
                    : [[binding.className, binding.storage] as const],
                ),
              ),
              renamedClasses: [],
              deletedClasses: [],
              transferredClasses: [],
            });
            const compatibility = getCompatibility(news);
            const mainModule = "main.js";
            const placeholderScript = makePlaceholderScript(doClasses);
            placeholder = yield* putWorkerScript({
              accountId,
              scriptName: name,
              dispatchNamespace,
              metadata: {
                mainModule,
                bindings:
                  doClasses.length > 0
                    ? doClasses.map((className) => ({
                        type: "durable_object_namespace" as const,
                        name: className,
                        className,
                      }))
                    : undefined,
                // Spreading `getCompatibility` here would set `date`/`flags`,
                // which are not metadata keys — the placeholder would upload
                // with no compatibility date or flags at all.
                compatibilityDate: compatibility.date,
                compatibilityFlags: compatibility.flags,
                containers,
                exports: nonEmptyExports(doExports),
                observability: yield* resolveObservability(news, bindings),
                tags,
              },
              files: [
                new File([placeholderScript], mainModule, {
                  type: "application/javascript+module",
                }),
              ],
            }).pipe(
              // Cloudflare's PUT /workers/scripts/{name} intermittently
              // returns code 10002 / "An unknown error has occurred" on the
              // first put for a fresh worker name. Surfaced as the shared
              // `InternalServerError` upstream (alchemy-run/distilled#290).
              // Also match `UnknownCloudflareError` for older
              // @distilled.cloud/cloudflare versions that haven't picked
              // up the patch yet.
              Effect.retry({
                while: (e) =>
                  e._tag === "InternalServerError" || e._tag === "UnknownCloudflareError",
                schedule: Schedule.max([Schedule.exponential(1000), Schedule.recurs(5)]),
              }),
            );
            if (doClasses.length > 0) {
              ({ durableObjectNamespaces } = yield* getWorkerSettingsWithDurableObjects(
                name,
                doClasses,
                dispatchNamespace,
              ));
            }
          }

          /**
           * Precreate publishes the URLs that are known before the first
           * upload, so cycle peers that interpolate `worker.url` (e.g. a
           * Website reading its API's URL while the API allows the Website's
           * origin, or Stripe.WebhookEndpoint) get a valid HTTPS URL instead of
           * `undefined`: the custom domain and its aliases when `domain` is
           * already resolved, then the stable workers.dev URL when
           * `workersDev` is enabled (the default). Version/preview URLs are
           * still unresolved; reconcile overwrites `url`/`urls` with the
           * final values.
           */
          const domain = isResolved(news.domain)
            ? yield* resolveWorkerDomain(news.domain)
            : undefined;
          const urls = yield* computeStableWorkerUrls({
            scriptName: name,
            workersDev: resolveWorkersDev(news.workersDev as WorkerProps["workersDev"]),
            domain,
          });

          return {
            // The placeholder upload's tag (or, when adopting an existing
            // script, the listing lookup); reconcile re-records it after
            // the full deploy.
            workerId: placeholder?.tag ?? (yield* findWorkerId(accountId, name)),
            workerName: name,
            namespace: dispatchNamespace,
            logpush: existingSettings?.logpush ?? undefined,
            url: urls[0],
            tags: existingSettings?.tags ?? tags,
            durableObjectNamespaces,
            accountId,
            urls,
            domain,
            routes: [],
            crons: [],
          } satisfies Worker["Attributes"];
        }),
        read: Effect.fn(
          function* ({ id, output, olds }) {
            const { accountId } = yield* yield* CloudflareEnvironment;
            // Version workers don't own a script — their `workerName` is the
            // *parent's* script, so the normal read below would hydrate (and
            // potentially brand as adoptable) a resource we don't own. The
            // version itself is immutable; all we verify is that it still
            // exists on the parent.
            if (output?.versionOf !== undefined || olds?.version?.parent != null) {
              if (output?.versionOf === undefined || !output.versionId) {
                // No recorded version (e.g. state was written before the
                // upload completed) — nothing to observe; reconcile will
                // upload a fresh version.
                return undefined;
              }
              return yield* workers
                .getScriptVersion({
                  accountId,
                  scriptName: output.versionOf,
                  versionId: output.versionId,
                })
                .pipe(
                  Effect.map(() => output),
                  Effect.catchTag(["WorkerNotFound", "VersionNotFound"], () => Effect.undefined),
                );
            }
            if (output?.previewOf !== undefined || olds?.preview?.of != null) {
              if (output?.previewOf === undefined || !output.previewId) {
                return undefined;
              }
              return yield* workers
                .getPreview({ accountId, workerId: output.previewOf, previewId: output.previewId })
                .pipe(
                  Effect.map(() => output),
                  Effect.catchTag(["WorkerNotFound", "PreviewNotFound"], () => Effect.undefined),
                );
            }
            if (output !== undefined && isUnscopedStub(output)) {
              // Nothing was uploaded, and the endpoint it would have been
              // uploaded to is unknown — there is nothing to observe.
              return undefined;
            }
            const workerName = output?.workerName ?? (yield* createWorkerName(id, olds?.name));
            const dispatchNamespace = output?.namespace ?? resolveNamespaceName(olds?.namespace);
            yield* Effect.logInfo(`Cloudflare Worker read: checking ${workerName}`);

            // Workers for Platforms user workers have no subdomain, custom
            // domains, or cron triggers — read only the script settings from
            // the dispatch-namespace endpoint.
            if (dispatchNamespace) {
              const script = yield* findDispatchNamespaceScript(
                accountId,
                dispatchNamespace,
                workerName,
              );
              if (script === undefined) return undefined;
              const settings = yield* getScriptSettings(accountId, workerName, dispatchNamespace);
              yield* Effect.logInfo(
                `Cloudflare Worker read: found ${workerName} in dispatch namespace ${dispatchNamespace}`,
              );
              const attrs = {
                accountId,
                // Rows persisted by older releases carried the script name
                // here — treat those as unknown and fetch the real ID from
                // the dispatch-namespace script endpoint.
                workerId:
                  cachedWorkerId(output?.workerId, workerName) ??
                  (script.script?.tag != null
                    ? script.script.tag
                    : yield* new WorkerIdNotFound({
                        scriptName: workerName,
                        message: `Cloudflare Worker: dispatch-namespace script '${workerName}' has no immutable ID in its metadata`,
                      })),
                workerName,
                namespace: dispatchNamespace,
                logpush: settings.logpush ?? undefined,
                url: undefined,
                tags: settings.tags ?? undefined,
                durableObjectNamespaces: getDurableObjects(settings.bindings),
                urls: [],
                domain: undefined,
                routes: [],
                crons: [],
                tailConsumers: settings.tailConsumers?.map((c) => ({ service: c.service })),
                // Not observable: GET script-settings has no
                // `streaming_tail_consumers` field. Carry the last deployed
                // value forward like other provider-managed caches.
                streamingTailConsumers: output?.streamingTailConsumers,
                // The bundle hash is computed locally during deployment and
                // cannot be reconstructed from Cloudflare's read APIs.
                hash: output?.hash,
              } satisfies Worker["Attributes"];
              return hasAlchemyWorkerTags(id, settings.tags ?? []) ? attrs : Unowned(attrs);
            }

            // We deliberately don't call `listScripts({ accountId })` here:
            // it pulls every Worker on the account back through a strict
            // schema decode, and a single existing Worker the schema doesn't
            // know about (e.g. `placement_mode: "targeted"`) breaks the
            // entire read. `getScriptSettings` already fails with
            // `WorkerNotFound` if the script doesn't exist, which the
            // surrounding `Effect.catchTag` turns into `undefined` — that's
            // all the existence check we need.
            //
            // Domain / route / cron observation is gated on whether Alchemy
            // manages that surface for this Worker (#926). A plain workers.dev
            // Worker otherwise pays for listDomains + zone route listings +
            // getScriptSchedule on every plan/deploy read. Route observation
            // is additionally scoped to the zones state already associates
            // with this Worker — see readWorkerRoutes. Empty-array props
            // (`domain: []`, `routes: []`, `crons: []`) still observe so we
            // can detect drift and converge deletions.
            // The version recorded by the last deploy (the live version of a
            // full deploy, or a gradual rollout's upload receipt). Preserve it
            // only while that version exists.
            const uploadedVersionId = output?.versionId
              ? yield* workers
                  .getScriptVersion({
                    accountId,
                    scriptName: workerName,
                    versionId: output.versionId,
                  })
                  .pipe(
                    Effect.map(() => output.versionId),
                    Effect.catchTag("VersionNotFound", () => Effect.undefined),
                  )
              : undefined;
            const observeDomains = shouldObserveWorkerDomains(olds, output);
            const observeRoutes = shouldObserveWorkerRoutes(olds, output);
            const observeCrons = shouldObserveWorkerCrons(olds, output);
            const [subdomain, settings, domainsList, routesList] = yield* Effect.all(
              [
                workers.getScriptSubdomain({ accountId, scriptName: workerName }),
                workers.getScriptScriptAndVersionSetting({ accountId, scriptName: workerName }),
                observeDomains
                  ? workers
                      .listDomains({ accountId, service: workerName })
                      .pipe(Effect.map((r) => r.result ?? []))
                  : Effect.succeed([] as workers.ListDomainsResponse["result"]),
                observeRoutes
                  ? readWorkerRoutes(workerName, output?.routes)
                  : Effect.succeed([] as Worker["Attributes"]["routes"]),
              ],
              // Bound concurrency so a single Worker read doesn't stampede
              // the account alongside every other Worker's lifecycle calls.
              { concurrency: 1 },
            );
            // Classify the observed hostnames using the declared config
            // (`olds.domain`): the canonical name and each alias/redirect
            // keep their declared role while still attached; drift (attached
            // hostnames we don't know about) is appended to the aliases. The
            // Cloudflare API returns domains in non-deterministic order, so
            // the declared order is what keeps `url`/`urls` from flipping
            // between reads.
            const declared = yield* resolveWorkerDomain(olds?.domain).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            const observed = new Set(domainsList.flatMap((d) => (d.hostname ? [d.hostname] : [])));
            const keptName =
              declared !== undefined && observed.has(declared.name) ? declared.name : undefined;
            const keptAliases = declared?.aliases.filter((h) => observed.has(h)) ?? [];
            const keptRedirects = declared?.redirects.filter((h) => observed.has(h)) ?? [];
            const classified = new Set([
              ...(keptName ? [keptName] : []),
              ...keptAliases,
              ...keptRedirects,
            ]);
            const drift = [...observed].filter((h) => !classified.has(h));
            const serving = [...(keptName ? [keptName] : []), ...keptAliases, ...drift];
            const observedDomain = resolveObservedWorkerDomain(serving, keptRedirects, declared);
            // A self-rollout's version is the one its deploy uploaded, as
            // when the deploy assembled `urls`.
            const rollout = olds !== undefined && getSelfRolloutTraffic(olds) !== undefined;
            const urls = [
              ...serving.map((h) => `https://${h}`),
              ...(subdomain.enabled
                ? [`https://${workerName}.${yield* getAccountSubdomain(accountId)}.workers.dev`]
                : []),
              ...(yield* computePreviewUrls({
                scriptName: workerName,
                workersDev: subdomain,
                uploadedVersionId: rollout ? uploadedVersionId : undefined,
                uploadedVersionAlias: rollout ? olds?.version?.alias : undefined,
              })),
            ];
            const crons = observeCrons ? yield* getWorkerCrons(workerName) : [];
            yield* Effect.logInfo(`Cloudflare Worker read: found ${workerName}`);
            const attrs = {
              accountId,
              // The settings endpoint doesn't expose the immutable ID;
              // reuse the cached value, falling back to a lazy listing
              // lookup for unknown/legacy rows (older releases persisted
              // the script *name* here) so adoption records the real ID.
              workerId:
                cachedWorkerId(output?.workerId, workerName) ??
                (yield* findWorkerId(accountId, workerName)),
              workerName,
              namespace: undefined,
              logpush: settings.logpush ?? undefined,
              url: urls[0],
              urls,
              domain: observedDomain,
              tags: settings.tags ?? undefined,
              durableObjectNamespaces: getDurableObjects(settings.bindings),
              routes: routesList,
              crons,
              tailConsumers: settings.tailConsumers?.map((c) => ({ service: c.service })),
              // Not observable: GET script-settings has no
              // `streaming_tail_consumers` field. Carry the last deployed
              // value forward like other provider-managed caches.
              streamingTailConsumers: output?.streamingTailConsumers,
              // The bundle hash is computed locally during deployment and
              // cannot be reconstructed from Cloudflare's read APIs.
              hash: output?.hash,
              // Rule placement is provider-managed state, not observed here
              // (a getPhas call per known zone on every read); carry the
              // cleanup list forward like any other stable cache.
              affinityZoneIds: output?.affinityZoneIds,
              // Which secrets Alchemy uploaded is provider-managed state: the
              // live list also holds secrets set outside Alchemy.
              secretNames: output?.secretNames,
              versionId: uploadedVersionId,
              // The deployment that put the recorded version live, carried
              // forward while that version still exists — re-listing
              // deployments on every read only to echo state back would
              // cost a request per Worker per plan.
              deploymentId: uploadedVersionId ? output?.deploymentId : undefined,
            } satisfies Worker["Attributes"];

            // Centralized ownership decision: the engine routes `read`'s
            // return value based on `AdoptPolicy`. We hand it the attrs
            // either as-is (owned: alchemy tags identify this stack/stage/id,
            // safe to silently adopt even without `--adopt`) or branded with
            // `Unowned` (caller must opt in via `--adopt` or the engine
            // raises `OwnedBySomeoneElse`).
            return hasAlchemyWorkerTags(id, settings.tags ?? []) ? attrs : Unowned(attrs);
          },
          (effect) =>
            effect.pipe(
              // A worker that exists but hasn't registered a version yet reads
              // as "not deployed" — fall through to (re)create like NotFound.
              // The dispatch-namespace endpoints report the same conditions as
              // `DispatchNamespaceScriptNotFound` / `DispatchNamespaceNotFound`.
              Effect.catchTags({
                WorkerNotFound: () => Effect.undefined,
                WorkerHasNoVersions: () => Effect.undefined,
                DispatchNamespaceScriptNotFound: () => Effect.undefined,
                DispatchNamespaceNotFound: () => Effect.undefined,
              }),
            ),
        ),
        lookup: Effect.fn(
          function* ({ name }) {
            const { accountId } = yield* yield* CloudflareEnvironment;
            const [subdomain, settings] = yield* Effect.all(
              [
                workers.getScriptSubdomain({ accountId, scriptName: name }),
                workers.getScriptScriptAndVersionSetting({ accountId, scriptName: name }),
              ],
              { concurrency: 1 },
            );
            const urls = subdomain.enabled
              ? [`https://${name}.${yield* getAccountSubdomain(accountId)}.workers.dev`]
              : [];
            return {
              accountId,
              workerId: yield* findWorkerId(accountId, name),
              workerName: name,
              namespace: undefined,
              logpush: settings.logpush ?? undefined,
              url: urls[0],
              urls,
              domain: undefined,
              tags: settings.tags ?? undefined,
              durableObjectNamespaces: getDurableObjects(settings.bindings),
              routes: [],
              crons: [],
              tailConsumers: settings.tailConsumers?.map((c) => ({ service: c.service })),
            } satisfies Worker["Attributes"] as Worker["Attributes"] | undefined;
          },
          (effect) =>
            effect.pipe(
              Effect.catchTags({
                WorkerNotFound: () => Effect.undefined,
                WorkerHasNoVersions: () => Effect.undefined,
              }),
            ),
        ),
        reconcile: Effect.fn(function* ({
          id,
          fqn,
          news,
          olds,
          bindings,
          output,
          session,
          protected: protectedFromDeletion,
        }) {
          yield* assertCloudflareTelemetryCompatibility(news, bindings);
          if (news.preview?.of != null && news.version?.parent != null) {
            return yield* new WorkerPreviewConfigError({
              message: `preview and version cannot be set together. Use preview.of for branch/PR Previews; use version.parent / version.traffic for canaries and gradual rollouts.`,
            });
          }
          // A version worker uploads an immutable version to its parent's
          // script instead of owning a script of its own — none of the
          // script-level observation below applies.
          if (news.version?.parent != null) {
            return yield* putWorkerVersion(id, fqn, news, bindings, session, output);
          }
          if (news.preview?.of != null) {
            return yield* putWorkerPreview(
              id,
              fqn,
              news,
              bindings,
              session,
              output,
              protectedFromDeletion,
            );
          }
          const { accountId } = yield* yield* CloudflareEnvironment;
          const name = output?.workerName ?? (yield* createWorkerName(id, news.name));
          const durableObjects = getDurableObjectBindings(bindings, name).map(
            ({ logicalId, className }) => ({ logicalId, className }),
          );
          yield* Effect.logInfo(`Cloudflare Worker reconcile: starting ${name}`);
          yield* Effect.logInfo(
            `Cloudflare Worker reconcile: durable objects ${JSON.stringify(durableObjects)}`,
          );

          const dispatchNamespace = resolveNamespaceName(news.namespace);
          // Observe — fetch the script's current settings if it already exists.
          // `putWorker` is a true upsert against the Cloudflare API; the
          // existing settings inform asset/migration decisions and let the
          // reconciler converge whether the worker is brand-new, adopted, or
          // an in-place update.
          const existingSettings = yield* getScriptSettings(
            accountId,
            name,
            dispatchNamespace,
          ).pipe(
            // After a pre-create stub (or under a busy account right after
            // the first upload) the settings read can race the script
            // registry and 404 with "has no versions" (or the script itself as
            // not-yet-found, as the version-settings read after the first
            // upload also sees). If we already hold attributes for this script,
            // wait briefly for the registry: planning the stub's Durable Object
            // classes as new again is rejected by Cloudflare. A worker that
            // really is gone still falls through to the upsert below.
            // Dispatch-namespace precreate returns a stub without uploading,
            // so a missing dispatch script or namespace is expected on its
            // first reconcile, not this race, and is not retried; the
            // dispatch-namespace endpoints raise
            // `DispatchNamespaceScriptNotFound` / `DispatchNamespaceNotFound`.
            Effect.retry({
              while: (error) =>
                output !== undefined &&
                (error._tag === "WorkerNotFound" || error._tag === "WorkerHasNoVersions"),
              schedule: Schedule.max([Schedule.exponential(250), Schedule.recurs(6)]),
            }),
            Effect.catchTags({
              WorkerNotFound: () => Effect.undefined,
              WorkerHasNoVersions: () => Effect.undefined,
              DispatchNamespaceScriptNotFound: () => Effect.undefined,
              DispatchNamespaceNotFound: () => Effect.undefined,
            }),
          );
          yield* Effect.logInfo(
            `Cloudflare Worker reconcile: existing durable object tags ${JSON.stringify(
              (existingSettings?.tags ?? []).filter(isDurableObjectTag),
            )}`,
          );
          yield* Effect.logInfo(
            `Cloudflare Worker reconcile: previous durable object tags ${JSON.stringify(
              (output?.tags ?? []).filter(isDurableObjectTag),
            )}`,
          );

          const protection = (except: ReadonlySet<string>) =>
            protectedFromDeletion ? { except } : undefined;
          const retiring = bindings.flatMap((binding) => binding.data.retiringClasses ?? []);
          if (retiring.length === 0)
            return yield* putWorker(
              id,
              fqn,
              news,
              bindings,
              olds,
              output,
              session,
              existingSettings,
              undefined,
              protection(new Set()),
            );

          /** The classes the script has, as its settings read before any upload. */
          const had = hostedClasses(existingSettings?.bindings, [], name);
          /** Upload the Worker without the Durable Object classes in `dropped`. */
          // The retiring classes this deploy keeps, bound so the uploaded code reaches them.
          let withRetiring: ResourceBinding<Worker["Binding"]>[] = bindings;
          const upload = (dropped: ReadonlySet<string>, settings: typeof existingSettings) =>
            Effect.gen(function* () {
              // The build planned with every class: build again without the ones this upload
              // deletes, which Cloudflare refuses while the code still exports them. A class
              // the Worker never had stays in the build as an export nothing binds, so a
              // Worker with nothing left to retire builds once, and builds what the plan
              // hashes: leaving those exports out too would store another bundle hash
              // on a first deploy (which plans no build to reuse), and the next deploy
              // would update a Worker nothing changed.
              const deleted = new Set([...dropped].filter((className) => had.has(className)));
              if (deleted.size > 0) {
                const artifacts = yield* Effect.serviceOption(Artifacts);
                if (Option.isSome(artifacts)) yield* artifacts.value.delete("build");
              }
              return yield* putWorker(
                id,
                fqn,
                withoutExports(news, deleted),
                withoutClasses(withRetiring, name, dropped),
                olds,
                output,
                session,
                settings,
                // Dropped, and not on the script: deleted before, or never created.
                new Set(
                  [...dropped].filter(
                    (className) => !hostedClasses(settings?.bindings, [], name).has(className),
                  ),
                ),
                // Only a class whose objects a retirement moved out is safe to
                // delete. An "unknown" class is one the settings don't show, which
                // doesn't prove its namespace is gone.
                protection(new Set([...dropped].filter((className) => !unknown.has(className)))),
                bindings,
              );
            });
          // Retiring classes: their objects move out between two uploads (see `DurableObjectRetirement`).
          // Right after the upload that deleted them, the settings can still answer for
          // the version before it: this Worker's last deploy left none of them, so read
          // again until they are gone, a few times.
          const kept = output?.durableObjectNamespaces;
          const stale = (settings: typeof existingSettings) =>
            kept !== undefined &&
            retiring.some(
              ({ className }) =>
                !(className in kept) && hostedClasses(settings?.bindings, [], name).has(className),
            );
          const observed = stale(existingSettings)
            ? yield* getScriptSettings(accountId, name, dispatchNamespace).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("2 seconds"),
                  until: (settings) => !stale(settings),
                  times: 15,
                }),
              )
            : existingSettings;
          const deployedClasses = hostedClasses(observed?.bindings, bindings, name);
          // A class the Worker doesn't have yet is never created just to retire it.
          const unknown = new Set(
            retiring
              .filter(({ className }) => !deployedClasses.has(className))
              .map(({ className }) => className),
          );
          const live = retiring.filter(({ className }) => deployedClasses.has(className));
          if (live.length === 0) return yield* upload(unknown, observed);
          const declaredBindings = bindings.flatMap((binding) => binding.data.bindings ?? []);
          // One row per class, under the binding's name: the Worker's classes
          // are tracked by row, as they were when each was a binding of its own.
          withRetiring = [
            ...bindings,
            ...retiringBindings(live, declaredBindings).map((binding) => ({
              sid: binding.name,
              data: { bindings: [binding] },
            })),
          ];
          const retirement = yield* Effect.serviceOption(DurableObjectRetirement);
          if (Option.isNone(retirement))
            return yield* new MissingDurableObjectRetirement({
              message: `Worker '${name}' retires the Durable Object classes ${live.map(({ className }) => `'${className}'`).join(", ")}, and nothing in the Stack's providers moves their objects. Register the providers of the package that hosts them.`,
            });
          const workerBindings = withRetiring.flatMap((binding) => binding.data.bindings ?? []);
          const groups = groupRetiring(live);
          const request = (
            group: string,
            classes: ReadonlyArray<RetiringClass>,
            namespaces: Record<string, string>,
          ) => ({
            scriptName: name,
            group,
            classes,
            bindings: workerBindings,
            deployedClasses,
            namespaces,
            session,
          });
          const before = getDurableObjects(observed?.bindings);
          const settled = new Set(
            (yield* Effect.forEach(
              [...groups],
              ([group, classes]) => retirement.value.settled(request(group, classes, before)),
              { concurrency: "unbounded" },
            )).flatMap((classes) => [...classes]),
          );
          const dropped = new Set([...unknown, ...settled]);
          const uploaded = yield* upload(dropped, observed);
          const moving = [...groups]
            .map(
              ([group, classes]) =>
                [group, classes.filter(({ className }) => !settled.has(className))] as const,
            )
            .filter(([, classes]) => classes.length > 0);
          if (moving.length === 0) return uploaded;
          const empty = new Set(
            (yield* Effect.forEach(
              moving,
              ([group, classes]) =>
                retirement.value.retire(request(group, classes, uploaded.durableObjectNamespaces)),
              { concurrency: "unbounded" },
            )).flatMap((classes) => [...classes]),
          );
          if (empty.size === 0) return uploaded;
          yield* session.note(
            `Deleting ${empty.size} Durable Object classes: every object of theirs has moved.`,
            { kind: "status" },
          );
          const settings = yield* getScriptSettings(accountId, name, dispatchNamespace);
          return yield* upload(
            new Set([...dropped, ...empty]),
            settings as typeof existingSettings,
          );
        }),
        delete: Effect.fn(function* ({ output }) {
          // Version workers own a version, not the script — `workerName` is
          // the *parent's* script and must never be deleted here. Versions
          // can't be deleted through the API (they age out of Cloudflare's
          // retention window); all we clean up is live traffic: if the
          // current deployment routes traffic to our version, restore 100%
          // to the other version in the split.
          if (output.versionOf !== undefined) {
            // Remove our affinity rules from the parent's zones — the
            // canary owned them, and with the canary gone there is no
            // split left to pin. Best-effort: a zone we can no longer
            // touch must not fail the destroy.
            if (output.affinityZoneIds?.length) {
              yield* reconcileAffinityRules({
                scriptName: output.versionOf,
                desired: undefined,
                previousZoneIds: output.affinityZoneIds,
              }).pipe(Effect.catch(() => Effect.void));
            }
            if (!output.versionId) return;
            yield* Effect.logInfo(
              `Cloudflare Worker delete: releasing version ${output.versionId} of ${output.versionOf}`,
            );
            const { deployments } = yield* workers
              .listScriptDeployments({ accountId: output.accountId, scriptName: output.versionOf })
              .pipe(
                Effect.catchTag("WorkerNotFound", () =>
                  Effect.succeed({
                    deployments: [] as workers.ListScriptDeploymentsResponse["deployments"],
                  }),
                ),
              );
            const latest = deployments[0];
            if (!latest?.versions.some((v) => v.versionId === output.versionId)) {
              // Not part of the live deployment — the version just ages out.
              return;
            }
            const stable = latest.versions
              .filter((v) => v.versionId !== output.versionId)
              .sort((a, b) => b.percentage - a.percentage)[0];
            if (!stable) {
              // Our version holds 100% of traffic; there is no other version
              // to restore. Deleting the resource must not take the parent's
              // script down — leave the deployment in place.
              yield* Effect.logWarning(
                `Cloudflare Worker delete: version ${output.versionId} serves 100% of '${output.versionOf}' traffic; leaving the deployment as-is. Re-deploy the parent to move off it.`,
              );
              return;
            }
            yield* workers
              .createScriptDeployment({
                accountId: output.accountId,
                scriptName: output.versionOf,
                strategy: "percentage",
                versions: [{ versionId: stable.versionId, percentage: 100 }],
              })
              .pipe(Effect.catchTag("WorkerNotFound", () => Effect.void));
            return;
          }
          if (output.previewOf !== undefined) {
            const previewId = output.previewId ?? output.previewName;
            if (!previewId) return;
            yield* Effect.logInfo(
              `Cloudflare Worker delete: deleting Preview ${previewId} of ${output.previewOf}`,
            );
            yield* workers
              .deletePreview({ accountId: output.accountId, workerId: output.previewOf, previewId })
              .pipe(Effect.catchTag(["PreviewNotFound", "WorkerNotFound"], () => Effect.void));
            return;
          }
          if (isUnscopedStub(output)) {
            yield* Effect.logWarning(
              `Cloudflare Worker delete: ${output.workerName} was never uploaded, or its dispatch namespace was never recorded; skipping. An interrupted upload into a dispatch namespace may need manual cleanup.`,
            );
            return;
          }
          yield* Effect.logInfo(`Cloudflare Worker delete: deleting ${output.workerName}`);
          // Workers for Platforms user workers have no custom domains; delete
          // the script straight out of its dispatch namespace.
          if (output.namespace) {
            yield* deleteWorkerScript(output.accountId, output.workerName, output.namespace).pipe(
              Effect.catchTag(
                ["DispatchNamespaceScriptNotFound", "DispatchNamespaceNotFound"],
                () => Effect.void,
              ),
            );
            return;
          }
          // Look up live domain IDs rather than trusting persisted state.
          // We no longer track `{ id, zoneId }` on the output; fetching
          // straight from Cloudflare handles both the normal case and
          // adopted workers whose domains we never recorded.
          const liveDomains = yield* workers
            .listDomains({ accountId: output.accountId, service: output.workerName })
            .pipe(
              Effect.map((r) => r.result ?? []),
              Effect.orElseSucceed(() => []),
            );
          // Remove our redirect rules from each affected zone's dynamic
          // redirect entrypoint *before* detaching the domains — the live
          // domain list is what resolves each redirect hostname's zone.
          // Reconciling with an empty domain config removes exactly the
          // rules tagged `alchemy:worker:<script>:redirect:*`, leaving
          // everything else in the shared entrypoint untouched.
          // Remove our version-affinity rules from every zone state says
          // holds them. Best-effort, like the redirect rules below.
          if (output.affinityZoneIds?.length) {
            yield* reconcileAffinityRules({
              scriptName: output.workerName,
              desired: undefined,
              previousZoneIds: output.affinityZoneIds,
            }).pipe(Effect.catch(() => Effect.void));
          }
          const redirects = stateWorkerDomain(output)?.redirects ?? [];
          if (redirects.length > 0) {
            yield* reconcileRedirectRules({
              scriptName: output.workerName,
              domain: undefined,
              zoneIdByHostname: new Map(
                liveDomains.flatMap((d) =>
                  d.hostname && d.zoneId ? [[d.hostname, d.zoneId] as const] : [],
                ),
              ),
              previousRedirects: redirects,
            }).pipe(Effect.ignore);
          }
          if (liveDomains.length) {
            yield* Effect.forEach(
              liveDomains.flatMap((d) => (d.id ? [d.id] : [])),
              (domainId) =>
                workers
                  .deleteDomain({ accountId: output.accountId, domainId })
                  .pipe(Effect.catchTag("DomainNotFound", () => Effect.void)),
              { concurrency: "unbounded" },
            );
          }
          // Routes are zone-scoped; enumerating every zone live is
          // expensive, so trust the persisted route ids (refreshed by
          // `read`) and tolerate already-deleted routes.
          if (output.routes?.length) {
            yield* Effect.forEach(
              output.routes,
              (route) =>
                workers
                  .deleteRoute({ zoneId: route.zoneId, routeId: route.id })
                  .pipe(Effect.catchTag("RouteNotFound", () => Effect.void)),
              { concurrency: "unbounded" },
            );
          }
          yield* deleteWorkerScript(output.accountId, output.workerName, undefined).pipe(
            Effect.catchTag("WorkerNotFound", () => Effect.void),
          );
        }),
        tail: ({ output }) =>
          telemetry.tailScript({ accountId: output.accountId, scriptName: output.workerName }),
        logs: ({ output, options }) =>
          telemetry.queryLogs({
            accountId: output.accountId,
            filters: [
              {
                key: "$workers.scriptName",
                operation: "eq",
                type: "string",
                value: output.workerName,
              },
            ],
            options,
          }),
      });
    }),
  );

/** @internal Upload content type of a bundled module, by its rule's type or path. */
export const contentTypeForModule = (filePath: string, type?: string) => {
  if (type === "Text") return "text/plain";
  if (type === "Data") return "application/octet-stream";
  if (type === "CompiledWasm") return "application/wasm";
  // Vendored Python packages upload as opaque data, mirroring Wrangler's
  // vendored-module rules — with one exception: the `workers-runtime-sdk`
  // JS shims under `python_modules/workers/` must be ES modules so the
  // runtime can resolve them via `import_from_javascript()`.
  if (filePath.startsWith("python_modules/")) {
    return filePath.startsWith("python_modules/workers/") && /\.m?js$/.test(filePath)
      ? "application/javascript+module"
      : "application/octet-stream";
  }
  const dot = filePath.lastIndexOf(".");
  return contentTypeFromExtension(dot === -1 ? "" : filePath.slice(dot));
};

const contentTypeFromExtension = (extension: string) => {
  switch (extension) {
    case ".wasm":
      return "application/wasm";
    case ".txt":
    case ".html":
    case ".sql":
    case ".custom":
      return "text/plain";
    case ".bin":
      return "application/octet-stream";
    case ".mjs":
    case ".js":
      return "application/javascript+module";
    case ".cjs":
      return "application/javascript";
    case ".py":
      return "text/x-python";
    case ".map":
      return "application/source-map";
    default:
      return "application/octet-stream";
  }
};

/**
 * Cloudflare returns the namespace listing's pages in an unstable order, so a
 * walk of 20-row pages can return some rows twice and skip others (#3300).
 * One large page sidesteps that for every account under this many
 * namespaces.
 */
const LIST_NAMESPACES_PAGE_SIZE = 1000;

/**
 * Observe every Durable Object namespace on the account with its identity,
 * script and class. Namespace ownership is authoritative cloud state: after a
 * transfer the namespace moves to the receiving
 * script, so this is how both sides of a transfer observe where a class
 * currently lives — the destination checks the source still hosts the class
 * before emitting the transfer, and the former host checks whether a class
 * it is about to delete has already been transferred away. Missing records
 * are inconclusive because pagination is not an atomic account snapshot.
 */
const listDurableObjectNamespaces = (accountId: string, dispatchNamespace?: string) =>
  durableObjectsApi.listNamespaces.items({ accountId, perPage: LIST_NAMESPACES_PAGE_SIZE }).pipe(
    Stream.runCollect,
    Effect.map((namespaces) =>
      Array.from(namespaces).flatMap((ns) =>
        // Only namespaces in the caller's context: an account-level script
        // and a dispatch-namespace script may share a name.
        ns.script && ns.class && (ns.dispatchNamespace ?? undefined) === dispatchNamespace
          ? [
              {
                id: ns.id,
                script: ns.script,
                class: ns.class,
                useSqlite: ns.useSqlite ?? undefined,
              },
            ]
          : [],
      ),
    ),
  );

/**
 * The namespace Cloudflare provisioned for each of a Preview's own Durable
 * Object classes, by class. A Preview's namespaces name the parent Worker as
 * their `script`, like the parent's own, and carry the Preview's id. They can
 * appear in the listing shortly after the Preview deployment that creates
 * them, so a missing class is retried before it fails.
 */
const getPreviewDurableObjectNamespaces = (
  accountId: string,
  parentName: string,
  previewId: string,
  classNames: readonly string[],
) =>
  durableObjectsApi.listNamespaces.items({ accountId, perPage: LIST_NAMESPACES_PAGE_SIZE }).pipe(
    Stream.runCollect,
    Effect.flatMap((namespaces) => {
      const byClass: Record<string, string> = {};
      for (const ns of namespaces) {
        if (ns.id && ns.class && ns.script === parentName && ns.preview?.id === previewId) {
          byClass[ns.class] = ns.id;
        }
      }
      const missing = classNames.filter((className) => !byClass[className]);
      return missing.length > 0
        ? Effect.fail(new MissingDurableObjects({ scriptName: parentName, expected: missing }))
        : Effect.succeed(
            Object.fromEntries(classNames.map((className) => [className, byClass[className]!])),
          );
    }),
    Effect.retry({
      while: (error) => error._tag === "MissingDurableObjects",
      schedule: Schedule.spaced("1 second"),
      times: 15,
    }),
  );

type ObservedDurableObjectNamespace = {
  id?: string | null;
  script: string;
  class: string;
  useSqlite?: boolean;
};

/**
 * The storage backend Cloudflare reports for a script's class, else the
 * backend the class declares (`storage` on its binding), else SQLite.
 */
const observedStorage = (
  observedNamespaces: readonly ObservedDurableObjectNamespace[],
  scriptName: string,
  className: string,
  declared?: "sqlite" | "legacy-kv",
): "sqlite" | "legacy-kv" => {
  const observed = observedNamespaces.find(
    (ns) => ns.script === scriptName && ns.class === className,
  );
  if (observed === undefined) return declared ?? "sqlite";
  return observed.useSqlite === false ? "legacy-kv" : "sqlite";
};

/**
 * Build a script's declarative `exports` map: every namespace Cloudflare
 * reports for the script stays live with its observed storage backend, then
 * the classes this deploy hosts, renames, deletes and receives are applied
 * on top. New classes are SQLite-backed (Cloudflare no longer provisions
 * key-value namespaces).
 *
 * @internal
 */
const buildDurableObjectExports = (params: {
  scriptName: string;
  observedNamespaces: readonly ObservedDurableObjectNamespace[];
  hostedClasses: readonly string[];
  /** Storage declared by a hosted class's binding, for a class not yet observed. */
  declaredStorage?: ReadonlyMap<string, "sqlite" | "legacy-kv">;
  renamedClasses: readonly { from: string; to: string }[];
  deletedClasses: readonly string[];
  transferredClasses: readonly { from: string; fromScript: string; to: string }[];
}): Record<string, workers.PutScriptMetadataExport> => {
  const { scriptName, observedNamespaces } = params;
  const exports: Record<string, workers.PutScriptMetadataExport> = {};
  const live = (className: string, storageOf = className) => {
    exports[className] = {
      type: "durable-object",
      storage: observedStorage(
        observedNamespaces,
        scriptName,
        storageOf,
        params.declaredStorage?.get(className),
      ),
    };
  };
  for (const ns of observedNamespaces) {
    if (ns.script === scriptName) live(ns.class);
  }
  for (const className of params.hostedClasses) {
    const renamed = params.renamedClasses.find((rename) => rename.to === className);
    live(className, renamed?.from ?? className);
  }
  for (const { from, to } of params.renamedClasses) {
    exports[from] = { type: "durable-object", state: "renamed", renamedTo: to };
  }
  for (const className of params.deletedClasses) {
    exports[className] = { type: "durable-object", state: "deleted" };
  }
  for (const { from, fromScript, to } of params.transferredClasses) {
    exports[to] = {
      type: "durable-object",
      storage: observedStorage(observedNamespaces, fromScript, from),
      state: "expecting-transfer",
      transferFrom: fromScript,
    };
  }
  return exports;
};

/**
 * Cloudflare rejects a script upload whose `exports` map has more than 100
 * entries (`BadRequest: \`exports\` has 129 entries; the maximum allowed is
 * 100.`). Live classes, `renamed`/`deleted` tombstones and Worker entrypoints
 * all count.
 */
const MAX_SCRIPT_EXPORTS = 100;

/** `bindings` without the Durable Object bindings of `classes` on this script. */
const withoutClasses = (
  bindings: ResourceBinding<Worker["Binding"]>[],
  scriptName: string,
  classes: ReadonlySet<string>,
) =>
  classes.size === 0
    ? bindings
    : bindings.map((binding) => ({
        ...binding,
        data: {
          ...binding.data,
          ...(binding.data.bindings === undefined
            ? {}
            : {
                bindings: binding.data.bindings.filter(
                  (item: WorkerBinding) =>
                    !(
                      item.type === "durable_object_namespace" &&
                      "className" in item &&
                      item.className !== undefined &&
                      classes.has(item.className) &&
                      (item.scriptName === undefined || item.scriptName === scriptName)
                    ),
                ),
              }),
          ...(binding.data.retiringClasses === undefined
            ? {}
            : {
                retiringClasses: binding.data.retiringClasses.filter(
                  ({ className }) => !classes.has(className),
                ),
              }),
        },
      }));

/** `news` without the exports of `classes`. */
const withoutExports = <P extends { readonly exports?: Record<string, unknown> }>(
  news: P,
  classes: ReadonlySet<string>,
): P =>
  classes.size === 0 || news.exports === undefined
    ? news
    : {
        ...news,
        exports: Object.fromEntries(
          Object.entries(news.exports).filter(([className]) => !classes.has(className)),
        ),
      };

/**
 * The Durable Object classes the script has (from its settings), and those
 * this upload renames from one it has: a renamed class keeps its objects.
 */
const hostedClasses = (
  settingsBindings: ReadonlyArray<unknown> | null | undefined,
  bindings: ResourceBinding<Worker["Binding"]>[],
  scriptName: string,
) => {
  const hosted = new Set(
    (settingsBindings ?? []).flatMap((binding) =>
      typeof binding === "object" &&
      binding !== null &&
      "type" in binding &&
      binding.type === "durable_object_namespace" &&
      "className" in binding &&
      typeof binding.className === "string" &&
      !("scriptName" in binding && binding.scriptName && binding.scriptName !== scriptName)
        ? [binding.className]
        : [],
    ),
  );
  for (const item of bindings.flatMap((binding) => binding.data.bindings ?? []))
    if (
      item.type === "durable_object_namespace" &&
      "renamedFrom" in item &&
      typeof item.renamedFrom === "string" &&
      hosted.has(item.renamedFrom) &&
      "className" in item &&
      typeof item.className === "string"
    )
      hosted.add(item.className);
  return hosted;
};

/** Retiring classes by group, each class once. */
const groupRetiring = (retiring: ReadonlyArray<RetiringClass>) => {
  const groups = new Map<string, Array<RetiringClass>>();
  for (const retiringClass of retiring) {
    const group = groups.get(retiringClass.group) ?? [];
    if (!group.some(({ className }) => className === retiringClass.className))
      group.push(retiringClass);
    groups.set(retiringClass.group, group);
  }
  return groups;
};

/**
 * The `{ type: "worker", cache }` export entries for a Worker's configured
 * entrypoints. Fails when a name is also a Durable Object class: one export
 * name has exactly one type.
 *
 * @internal
 */
const workerEntrypointExports = (
  scriptName: string,
  entrypoints: WorkerProps["entrypoints"],
  durableObjectClasses: Iterable<string>,
) =>
  Effect.gen(function* () {
    const reserved = new Set(durableObjectClasses);
    const exports: Record<string, workers.PutScriptMetadataExport> = {};
    for (const [name, settings] of Object.entries(entrypoints ?? {})) {
      if (reserved.has(name)) {
        return yield* new InvalidWorkerEntrypoints({
          scriptName,
          reason: `worker "${scriptName}" configures entrypoint "${name}", but "${name}" is a Durable Object export of this Worker. Entrypoint settings apply to WorkerEntrypoint exports and the default export only.`,
        });
      }
      exports[name] = { type: "worker", cache: settings.cache };
    }
    return exports;
  });

/** `undefined` for an empty `exports` map, so the field is omitted on upload. */
const nonEmptyExports = (exports: Record<string, workers.PutScriptMetadataExport>) =>
  Object.keys(exports).length > 0 ? exports : undefined;

/**
 * The Durable Object `exports` of the version serving most of a script's
 * traffic, as live entries (Cloudflare omits tombstones). `undefined` when
 * nothing is deployed or the live version predates `exports` (the legacy
 * `migrations` flow).
 *
 * @internal
 */
const getLiveDurableObjectExports = (accountId: string, scriptName: string) =>
  Effect.gen(function* () {
    const { deployments } = yield* workers.listScriptDeployments({ accountId, scriptName });
    const live = [...(deployments[0]?.versions ?? [])].sort(
      (a, b) => b.percentage - a.percentage,
    )[0];
    if (!live) return undefined;
    const version = yield* workers.getScriptVersion({
      accountId,
      scriptName,
      versionId: live.versionId,
    });
    const exports = version.resources?.scriptRuntime?.exports;
    if (exports == null) return undefined;
    const durableObjects: Record<string, workers.PutScriptMetadataExport> = {};
    for (const [className, entry] of Object.entries(exports)) {
      if (entry?.type === "durable-object") {
        durableObjects[className] = {
          type: "durable-object",
          storage: "storage" in entry ? (entry.storage ?? undefined) : undefined,
        };
      }
    }
    return Object.keys(durableObjects).length > 0 ? durableObjects : undefined;
  });

/**
 * Whether two `exports` maps declare the same live Durable Object classes
 * with the same storage. Cloudflare requires every version in a
 * multi-version (gradual) deployment to declare identical `exports`.
 *
 * @internal
 */
const sameDurableObjectExports = (
  a: Record<string, workers.PutScriptMetadataExport | undefined> | undefined,
  b: Record<string, workers.PutScriptMetadataExport | undefined> | undefined,
): boolean => {
  const live = (map: typeof a) =>
    Object.entries(map ?? {})
      .filter(([, entry]) => entry?.type === "durable-object" && entry.state === undefined)
      .map(([className, entry]) => `${className}:${entry?.storage ?? ""}`)
      .sort()
      .join(",");
  return live(a) === live(b);
};

/**
 * The `exports` map after incoming transfers have committed: each
 * `expecting-transfer` entry becomes a live entry.
 *
 * @internal
 */
const settleTransfers = (
  exports: Record<string, workers.PutScriptMetadataExport | undefined>,
): Record<string, workers.PutScriptMetadataExport> =>
  Object.fromEntries(
    Object.entries(exports).flatMap(([className, entry]) =>
      entry === undefined
        ? []
        : [
            [
              className,
              entry.state === "expecting-transfer"
                ? { type: entry.type, storage: entry.storage }
                : entry,
            ],
          ],
    ),
  );

/**
 * Commit a Durable Object transfer on the former host. Once the new host has
 * declared the classes `expecting-transfer`, the former host's settings are
 * patched with a `transferred` tombstone for each moved class, keeping every
 * other namespace it hosts live. Cloudflare moves the namespaces, with their
 * data, when the patch lands; the former host's bindings and tags are
 * untouched.
 *
 * @internal
 */
const commitDurableObjectTransfer = (params: {
  accountId: string;
  fromScript: string;
  toScript: string;
  classNames: readonly string[];
  observedNamespaces: readonly ObservedDurableObjectNamespace[];
}) =>
  workers.patchScriptScriptAndVersionSetting({
    accountId: params.accountId,
    scriptName: params.fromScript,
    settings: {
      exports: Object.fromEntries(
        params.observedNamespaces
          .filter((ns) => ns.script === params.fromScript)
          .map((ns) => [
            ns.class,
            params.classNames.includes(ns.class)
              ? { type: "durable-object", state: "transferred", transferredTo: params.toScript }
              : {
                  type: "durable-object",
                  storage: observedStorage(params.observedNamespaces, params.fromScript, ns.class),
                },
          ]),
      ),
    },
  });

/**
 * Coerce a resolved `transferredFrom` declaration to its list form, dropping
 * self-references (a worker naming itself as its own former host is
 * meaningless — the class already lives there).
 */
const normalizeTransferSources = (
  value: string | readonly string[] | undefined,
  selfScriptName: string,
): string[] =>
  (value === undefined ? [] : Array.isArray(value) ? value : [value as string]).filter(
    (source) => source !== selfScriptName,
  );

function bumpMigrationTagVersion(oldTag: string | undefined): string | undefined {
  if (!oldTag) return undefined;
  const version = oldTag.match(/^(alchemy:)?v(\d+)$/)?.[2];
  if (!version) return "alchemy:v1";
  return `alchemy:v${parseInt(version, 10) + 1}`;
}

/**
 * The script `precreate` uploads to break a dependency cycle: it only has to
 * declare the Durable Object classes so their namespaces exist before the
 * real script is uploaded later in the same deploy.
 *
 * Each placeholder Durable Object class resets itself on any call. An
 * instance that starts on the placeholder (e.g. an edge that has not yet
 * seen the real version) would otherwise keep running the empty class for
 * as long as callers keep it busy, failing every RPC call with "The RPC
 * receiver does not implement the method". `ctx.abort()` fails the in-flight
 * call and resets the object, so the next call constructs it from the
 * currently deployed version. The constructor returns a `Proxy` (the
 * technique `DurableObjectBridge` uses) so that every RPC method name
 * resolves to the reset.
 */
const makePlaceholderScript = (doClasses: readonly string[]) => {
  const worker = `export default { fetch() { return new Response("Alchemy worker is being deployed...", { status: 503, headers: { "Cache-Control": "no-store" } }) } };\n`;
  if (doClasses.length === 0) return worker;
  return `import { DurableObject } from "cloudflare:workers";

const alchemyResetReason = ${JSON.stringify(placeholderResetReason)};
class AlchemyPlaceholderDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    return new Proxy(this, {
      get: (target, prop) =>
        typeof prop !== "string" || prop in target
          ? Reflect.get(target, prop)
          : () => target.ctx.abort(alchemyResetReason),
    });
  }
  fetch() { this.ctx.abort(alchemyResetReason); }
  alarm() { this.ctx.abort(alchemyResetReason); }
}

${worker}${doClasses.map((className, i) => `const Placeholder${i} = class extends AlchemyPlaceholderDurableObject {};\nexport { Placeholder${i} as ${JSON.stringify(className)} };`).join("\n")}
`;
};

/**
 * Merges a worker's export-derived and binding-derived Durable Object class
 * lists for the precreate placeholder, deduping by class name. The
 * binding-derived entry wins on a collision so the `alchemy:dos:` tag keys off
 * the same logical id (the binding sid) that `reconcile` writes.
 */
/** The Durable Object classes a Worker implements as Effect-native exports. */
function effectNativeDurableObjectClasses(exports: WorkerProps["exports"] | undefined) {
  const exportMap = (exports ?? {}) as Record<string, unknown>;
  return Object.keys(exportMap).filter((name) => isDurableObjectExport(exportMap[name]));
}

function mergeDurableObjectClasses(
  exportDerived: ReadonlyArray<{
    logicalId: string;
    className: string;
    transferredFrom?: string | string[];
    storage?: "sqlite" | "legacy-kv";
  }>,
  bindingDerived: ReadonlyArray<{
    logicalId: string;
    className: string;
    transferredFrom?: string | string[];
    storage?: "sqlite" | "legacy-kv";
  }>,
) {
  return Array.from(
    new Map(
      [...exportDerived, ...bindingDerived].map((binding) => [binding.className, binding] as const),
    ).values(),
  );
}

function getDurableObjectBindings(bindings: ReadonlyArray<ResourceBinding>, workerName: string) {
  // Resource authors (and the `make`/`yield* Tag`/plan-vs-apply machinery)
  // can register the same DO binding multiple times under the same logical
  // id — `binding()` is a plain `worker.bind` and intentionally has no
  // dedup. Collapse duplicates here so each `(logicalId, bindingName,
  // className)` tuple appears at most once. We also exclude cross-script
  // references: a `scriptName` pointing to *another* worker means this
  // worker just references a foreign class — ship the binding to
  // Cloudflare, but don't drive class migrations for it.
  const seen = new Set<string>();
  return bindings.flatMap((binding) =>
    (binding.data.bindings ?? []).flatMap((item: WorkerBinding) => {
      if (item.type !== "durable_object_namespace" || !("className" in item) || !item.className) {
        return [];
      }
      if (item.scriptName !== undefined && item.scriptName !== workerName) {
        return [];
      }
      const dedupKey = `${binding.sid}::${item.name}::${item.className}`;
      if (seen.has(dedupKey)) return [];
      seen.add(dedupKey);
      return [
        {
          logicalId: binding.sid,
          bindingName: item.name,
          className: item.className,
          // Declared host history for a data-preserving
          // `transferred_classes` migration. Normalize an empty list to
          // "not declared"; self-references are dropped at resolution time.
          transferredFrom:
            Array.isArray(item.transferredFrom) && item.transferredFrom.length === 0
              ? undefined
              : item.transferredFrom,
          renamedFrom: item.renamedFrom,
          storage: item.storage,
        },
      ];
    }),
  );
}

/**
 * Cloudflare Worker script-tag limits, verified empirically against the live
 * API (2026-07):
 *
 * - at most **10 tags** per Worker (the 11th is rejected with `Forbidden`)
 * - each tag is at most **1024 bytes** (`BadRequest: Tag is too large`)
 * - tags may not contain `,` or `&`; everything else (`:`, `;`, `=`, `/`,
 *   spaces, unicode) is accepted and round-trips intact
 *
 * Alchemy reserves 3 ownership tags (`alchemy:stack/stage/id`) and 1
 * migration tag, so the Durable Object logical-id→class mapping must not
 * spend one tag per DO (#811). Instead all mappings are packed into as few
 * `alchemy:dos:` tags as possible.
 */
const MAX_TAGS_PER_WORKER = 10;
const MAX_TAG_BYTES = 1024;
const LEGACY_DO_TAG_PREFIX = "alchemy:do:";
const PACKED_DO_TAG_PREFIX = "alchemy:dos:";

class InvalidWorkerTags extends Data.TaggedError("InvalidWorkerTags")<{
  scriptName: string;
  reason: string;
}> {}

/**
 * A Worker upload would declare more `exports` (Durable Object classes, their
 * `renamed`/`deleted` tombstones, and entrypoints) than Cloudflare's limit of
 * 100. A tombstone is only declared by the deploy that renames or deletes its
 * class, so renaming or deleting fewer classes per deploy brings it under.
 * Checked before anything is uploaded.
 */
export class TooManyWorkerExports extends Data.TaggedError("TooManyWorkerExports")<{
  scriptName: string;
  count: number;
  tombstones: number;
}> {
  override get message() {
    return (
      `Worker '${this.scriptName}' would declare ${this.count} exports, ${this.tombstones} of them for renamed or deleted Durable Object classes; Cloudflare allows at most ${MAX_SCRIPT_EXPORTS}. ` +
      (this.count - this.tombstones <= MAX_SCRIPT_EXPORTS
        ? "Rename or delete fewer classes in this deploy, or move some Durable Objects to another Worker."
        : "Move some Durable Objects to another Worker.")
    );
  }
}

class InvalidWorkerEntrypoints extends Data.TaggedError("InvalidWorkerEntrypoints")<{
  scriptName: string;
  reason: string;
}> {}

/**
 * Pack Durable Object logical-id→class mappings into `alchemy:dos:` tags.
 *
 * Each mapping is encoded as `logicalId=className` — elided to just
 * `className` when the two are equal (the common case for export-derived
 * classes) — with both components `encodeURIComponent`-escaped so the `;`
 * pair separator, the `=` delimiter, and Cloudflare's forbidden tag
 * characters (`,`, `&`) can never collide with user identifiers. Pairs are
 * sorted for deterministic output and greedily packed so each tag stays
 * within Cloudflare's 1024-byte tag limit; workers with more DOs than fit in
 * one tag spill into additional `alchemy:dos:` tags.
 *
 * `encodeURIComponent` output is pure ASCII, so `String.length` equals the
 * tag's byte length.
 *
 * @internal exported for unit testing.
 */
export function encodeDurableObjectTags(
  durableObjects: ReadonlyArray<{ logicalId: string; className: string }>,
): string[] {
  const pairs = [...durableObjects]
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId))
    .map(({ logicalId, className }) =>
      logicalId === className
        ? encodeURIComponent(className)
        : `${encodeURIComponent(logicalId)}=${encodeURIComponent(className)}`,
    );
  const tags: string[] = [];
  let payload = "";
  for (const pair of pairs) {
    const appended = payload === "" ? pair : `${payload};${pair}`;
    if (PACKED_DO_TAG_PREFIX.length + appended.length > MAX_TAG_BYTES && payload !== "") {
      tags.push(`${PACKED_DO_TAG_PREFIX}${payload}`);
      payload = pair;
    } else {
      payload = appended;
    }
  }
  if (payload !== "") {
    tags.push(`${PACKED_DO_TAG_PREFIX}${payload}`);
  }
  return tags;
}

/**
 * Parse the Durable Object logical-id→class mapping from a worker's script
 * tags. Reads both formats so workers deployed before the packed format roll
 * forward transparently:
 *
 * - legacy: one `alchemy:do:{logicalId}:{className}` tag per DO
 * - packed: `alchemy:dos:{pair};{pair};…` (see {@link encodeDurableObjectTags})
 *
 * A packed entry wins over a legacy entry for the same logical id.
 *
 * @internal exported for unit testing.
 */
export function getDurableObjectTagMap(tags: ReadonlyArray<string>) {
  const map: Record<string, string> = {};
  for (const tag of tags) {
    if (tag.startsWith(LEGACY_DO_TAG_PREFIX)) {
      const parts = tag.split(":");
      const logicalId = parts[2];
      const className = parts.slice(3).join(":");
      if (logicalId && className && !(logicalId in map)) {
        map[logicalId] = className;
      }
    }
  }
  for (const tag of tags) {
    if (tag.startsWith(PACKED_DO_TAG_PREFIX)) {
      for (const pair of tag.slice(PACKED_DO_TAG_PREFIX.length).split(";")) {
        if (pair === "") continue;
        const eq = pair.indexOf("=");
        const logicalId = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
        const className = decodeURIComponent(eq === -1 ? pair : pair.slice(eq + 1));
        if (logicalId && className) {
          map[logicalId] = className;
        }
      }
    }
  }
  return map;
}

const isDurableObjectTag = (tag: string) =>
  tag.startsWith(LEGACY_DO_TAG_PREFIX) || tag.startsWith(PACKED_DO_TAG_PREFIX);

/**
 * Fail fast — before the script upload — when a worker's tag set violates
 * Cloudflare's limits, instead of surfacing the raw `Forbidden`/`BadRequest`
 * at PUT time (#811). `alchemyTagCount` is the number of tags alchemy itself
 * generated (ownership + migration + packed DO tags) so the message can tell
 * the user how much of the budget is theirs.
 */
const validateWorkerTags = (
  scriptName: string,
  tags: ReadonlyArray<string>,
  alchemyTagCount: number,
) =>
  Effect.gen(function* () {
    if (tags.length > MAX_TAGS_PER_WORKER) {
      return yield* new InvalidWorkerTags({
        scriptName,
        reason:
          `worker "${scriptName}" needs ${tags.length} script tags but Cloudflare allows at most ${MAX_TAGS_PER_WORKER}. ` +
          `Alchemy reserves ${alchemyTagCount} (ownership, migration and durable-object metadata); ` +
          `${tags.length - alchemyTagCount} user tags were passed via \`tags\`. Remove ${tags.length - MAX_TAGS_PER_WORKER} tag(s).`,
      });
    }
    const encoder = new TextEncoder();
    for (const tag of tags) {
      if (tag.includes(",") || tag.includes("&")) {
        return yield* new InvalidWorkerTags({
          scriptName,
          reason: `worker "${scriptName}" tag ${JSON.stringify(tag)} contains ',' or '&', which Cloudflare rejects.`,
        });
      }
      const bytes = yield* Effect.sync(() => encoder.encode(tag).length);
      if (bytes > MAX_TAG_BYTES) {
        return yield* new InvalidWorkerTags({
          scriptName,
          reason: `worker "${scriptName}" tag ${JSON.stringify(tag.slice(0, 64))}… is ${bytes} bytes; Cloudflare allows at most ${MAX_TAG_BYTES}.`,
        });
      }
    }
  });
