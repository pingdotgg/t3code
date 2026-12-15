import * as workers from "@distilled.cloud/cloudflare/workers";
import { type MemoOptions } from "alchemy/Command/Memo";
import type { Dependencies } from "alchemy/Dependencies";
import type { DnsConfig } from "alchemy/DNS/Adapter";
import type { InputProps, PropsInput } from "alchemy/Input";
import type { Named, Tag } from "alchemy/Named";
import type * as Output from "alchemy/Output";
import {
  Platform,
  type Main,
  type MainRpc,
  type MakeShape,
  type PlatformIdentity,
  type PlatformProps,
  type PlatformServices,
} from "alchemy/Platform";
import {
  isResourceOfType,
  Resource,
  type ResourceClass,
  type ResourceClassLike,
} from "alchemy/Resource";
import type { Rpc } from "alchemy/Rpc";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type { Self as SelfService } from "alchemy/Self";
import { isPathWithin } from "alchemy/Util/isPathWithin";
import type { WebhookHost } from "alchemy/WebhookHost";
import type { TcpSocket } from "alchemy/Workers/Workerd/Socket";
import type { ConfigError } from "effect/Config";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import path from "pathe";
import { CloudflareEnvironment } from "../CloudflareEnvironment.ts";
import type { Container } from "../Containers/Container.ts";
import type { DevContainerImage } from "../Containers/ContainerApplication.ts";
import type { DevOrigin } from "../Hyperdrive/Connection.ts";
import type { Providers } from "../Providers.ts";
import type { DispatchNamespace } from "../WorkersForPlatforms/DispatchNamespace.ts";
import type { WorkflowBinding, WorkflowLike } from "../Workflows/Workflow.ts";
import type { Reference as ZoneReference } from "../Zone/lookup.ts";
import { type Assets, type AssetsConfig, type AssetsProps } from "./Assets.ts";
import type { RetiringClass } from "./DurableObjectRetirement.ts";
import { Request } from "./Request.ts";
import type { ModuleRule } from "./Sources/Prebuilt.ts";
import type { WorkerBuildOptions } from "./Sources/Rolldown.ts";
import type { WorkerAccessConfig, WorkerAccessIdentity } from "./WorkerAccess.ts";
import type { WorkerBinding, WorkerBindingResource } from "./WorkerBinding.ts";
import { transformWorkerDomainProps } from "./WorkerDomainDns.ts";
import { WorkerEnvironment, WorkerTypeId } from "./WorkerRuntime.ts";
import {
  makeWorkerRuntimeContext,
  type WorkerExport,
  type WorkerRuntimeContext,
} from "./WorkerRuntimeContext.ts";

export * from "./WorkerRuntime.ts";
export { WorkerDomainDnsError } from "./WorkerDomainDns.ts";

export const isWorker = <T>(value: T): value is T & Worker => isResourceOfType(value, WorkerTypeId);

/**
 * Assets configuration that includes a pre-computed hash.
 * When hash is provided, it's used directly for diffing instead of computing from directory contents.
 * This is useful when integrating with Build resources that produce a deterministic hash.
 */
export interface AssetsWithHash extends AssetsProps {
  /**
   * Pre-computed hash of the assets. When provided, this hash is used for diffing
   * to determine if the worker needs to be redeployed.
   */
  hash: string;
}

export interface WorkerObservability extends Exclude<
  workers.PutScriptRequest["metadata"]["observability"],
  undefined
> {}

export interface WorkerLimits extends Exclude<
  workers.PutScriptRequest["metadata"]["limits"],
  undefined
> {}

export interface WorkerCache extends Exclude<
  workers.PutScriptRequest["metadata"]["cacheOptions"],
  undefined
> {}

/**
 * Per-entrypoint settings for one of a Worker's exports, keyed in
 * {@link WorkerProps.entrypoints} by export name.
 */
export interface WorkerEntrypointSettings {
  /**
   * Workers Cache override for this entrypoint. `enabled` replaces the
   * Worker-wide `cache.enabled` for calls into this entrypoint only;
   * `crossVersionCache` stays Worker-wide.
   */
  cache?: {
    /** Whether Workers Cache is checked before invoking this entrypoint. */
    enabled: boolean;
  };
}

export type WorkerPlacement = Exclude<workers.PutScriptRequest["metadata"]["placement"], undefined>;

/**
 * How a deploy rolls new code out to the Worker's running Durable Objects.
 *
 * - `{ mode: "deferred" }` — an active object keeps running its current code
 *   while it waits to hibernate, for up to `maxDelay`, so in-flight work can
 *   finish. Hibernation API WebSockets stay connected when the object picks
 *   up the new code after hibernating.
 * - `{ mode: "immediate" }` — every object resets onto the new code as soon
 *   as the deploy lands.
 *
 * Deferral is best effort: an object can still reset before `maxDelay`
 * elapses, e.g. during a Cloudflare runtime update.
 */
export type WorkerCodeUpdateStrategy =
  | { mode: "immediate" }
  | {
      mode: "deferred";
      /**
       * The longest an active Durable Object may keep running old code before
       * it is forced onto the new code — e.g. `"1 minute"`, `"30 seconds"`, or
       * a `Duration`. Between 0 and 24 hours, millisecond precision.
       * @default "5 minutes"
       */
      maxDelay?: Duration.Input;
    };

export type WorkerServices =
  | Worker
  | WebhookHost
  | Request
  | WorkerEnvironment
  | CloudflareEnvironment
  | Container.Application<any>
  | SelfService;

/**
 * The handler for inbound TCP connections: Spectrum (a Spectrum application
 * whose origin is this Worker) or another Worker's `connect()` over a
 * service binding. Runs once per connection; the connection stays open until
 * the Effect settles.
 */
export type ConnectHandler<Req = never> = (
  socket: TcpSocket,
) => Effect.Effect<void, never, PlatformServices | RuntimeContext | Scope.Scope | Req>;

export type WorkerShape<Req = never> = Main<WorkerServices | Req> & {
  /**
   * Accept inbound TCP connections. See {@link ConnectHandler}.
   */
  connect?: ConnectHandler<WorkerServices | Req>;
} & MainRpc<WorkerServices | Req>;

export type WorkerEnv = Record<
  string,
  | string
  | number
  | boolean
  | null
  | readonly unknown[]
  | { readonly [key: string]: unknown }
  | Redacted.Redacted<string>
>;

export type WorkerBindingProps = {
  [bindingName in string]: WorkerBindingResource | Effect.Effect<WorkerBindingResource, any, any>;
};

export type NormalizedBindings<
  Bindings extends WorkerBindingProps = {},
  AssetsConfig extends WorkerAssetsConfig | undefined = undefined,
> = {
  // Containers are declarations and Outputs stay deferred at declaration time.
  [B in keyof Bindings]: Bindings[B] extends Container.Decl.Any | Output.Output<any, any>
    ? Bindings[B]
    : Bindings[B] extends Effect.Effect<infer T extends WorkerBindingResource, any, any>
      ? T
      : Extract<Bindings[B], WorkerBindingResource>;
} & (undefined extends AssetsConfig ? {} : { ASSETS: Assets });

/**
 * An external Worker's declared `env` as exposed on its declaration
 * (`worker.env`): every entry is the binding value as declared (with
 * Effect-valued entries resolved), except a Workflow binding, which surfaces
 * as a {@link WorkflowBinding} carrying the Workflow's physical name as an
 * `Output` of the current deploy.
 */
export type WorkerEnvBindings<Bindings> = {
  readonly [B in keyof Bindings]: Bindings[B] extends WorkflowLike<infer Params>
    ? WorkflowBinding<Params>
    : Bindings[B];
};

export type WorkerAssetsConfig =
  | string
  | (AssetsConfig & { directory?: never })
  | AssetsProps
  | AssetsWithHash;

/**
 * Fine-grained control over the Worker's `workers.dev` surface. The two
 * toggles are independent on the Cloudflare API.
 */
export interface WorkersDevConfig {
  /**
   * Serve the Worker at its stable `workers.dev` URL
   * (`https://<worker-name>.<account-subdomain>.workers.dev`).
   * @default true
   */
  enabled?: boolean;
  /**
   * Enable version preview URLs — a distinct
   * `https://<version-prefix>-<worker-name>.<account-subdomain>.workers.dev`
   * URL per uploaded version, plus stable aliased preview URLs
   * (`https://<alias>-...`) for versions uploaded with an alias.
   *
   * When previews are enabled but {@link enabled} is `false`, the current
   * version's preview URL becomes the Worker's primary `url` output.
   * @default true
   */
  previewsEnabled?: boolean;
}

/**
 * The Worker's custom-domain configuration: one canonical hostname, plus
 * optional aliases that also serve the Worker and redirect hostnames that
 * 301 to the canonical name.
 */
export interface WorkerDomainConfig {
  /**
   * The canonical hostname (e.g. `"example.com"`). Attached to the Worker
   * as a Cloudflare custom domain — DNS record and edge certificate are
   * managed automatically. The Cloudflare zone is inferred from the
   * hostname unless {@link zoneId}, {@link zone}, or {@link zoneName} is
   * set. The zone must already exist in the account.
   *
   * When set, `https://<name>` is the Worker's primary `url` output.
   */
  name: string;
  /**
   * Additional hostnames that serve the Worker (e.g. `"www.example.com"`,
   * `"api.example.com"`). Each is attached as its own custom domain.
   * Order matters: aliases follow `name` in the `urls` output.
   */
  aliases?: string[];
  /**
   * Hostnames that permanently redirect (HTTP 301, path and query
   * preserved) to {@link name} — e.g. `"old.example.com"`. Each is
   * attached as a custom domain (for DNS + TLS) with a redirect rule in
   * the zone's `http_request_dynamic_redirect` phase, which runs before
   * the Worker — redirected requests never invoke it. Redirect hostnames
   * serve no content, so they appear in the `domain` output but never in
   * `urls`.
   */
  redirects?: string[];
  /**
   * Cloudflare zone ID for every hostname in this config. Equivalent to
   * Wrangler's `zone_id`. Wins over {@link zone} / {@link zoneName}.
   * When omitted, each hostname's zone is looked up by name
   * (`GET /zones?name=`), not by listing the account's first page of zones.
   */
  zoneId?: string;
  /**
   * Cloudflare zone name, e.g. `"example.com"`. Equivalent to Wrangler's
   * `zone_name`.
   */
  zoneName?: string;
  /**
   * Zone reference — a zone ID, zone name, or `{ zoneId, name? }` object.
   * Alternative to {@link zoneId} / {@link zoneName}.
   */
  zone?: ZoneReference;
  /**
   * Opt into custom-domain Worker Previews (private beta). When `true`,
   * Previews of this Worker are served at `<preview-name>.<name>` (and a
   * pinned `<deployment-id>-<preview-name>.<name>` per deploy). Cloudflare
   * provisions a wildcard DNS record and certificate. Equivalent to
   * Wrangler's `previews_enabled` on a custom-domain route.
   *
   * Unset, the field is not sent to Cloudflare — existing custom-domain
   * attaches are unchanged. This is a **parent** setting: enable it on
   * the production Worker, not on the Preview Worker. A dedicated Preview
   * hostname (`previews.example.com`) avoids colliding with existing
   * subdomains.
   *
   * @default false
   */
  previews?: boolean;
  /**
   * The DNS host that publishes this domain's records. Omit it (or pass
   * `Cloudflare.DNS.Adapter()`) for hostnames in a Cloudflare zone of the
   * account: they attach as native custom domains, exactly as without
   * `dns`.
   *
   * Any other adapter (`AWS.Route53.Adapter()`, `Hetzner.DNS.Adapter()`)
   * serves the hostnames through
   * [Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/):
   * {@link name} and each alias become a
   * `Cloudflare.CustomHostname.CustomHostname` on the SaaS zone
   * ({@link zoneId} / {@link zone} / {@link zoneName}, required), the
   * DNS host publishes their ownership and certificate-validation TXT
   * records plus a `CNAME` to {@link cnameTarget}, and the Worker gets a
   * `<hostname>/*` route on the SaaS zone instead of a custom domain.
   * {@link redirects} and {@link previews} are not supported on this path,
   * and the Worker's `url` stays its `workers.dev` URL. Declare the SaaS
   * zone's `Cloudflare.CustomHostname.FallbackOrigin` once yourself —
   * several Workers can share one SaaS zone.
   *
   * See [DNS Adapters](/infrastructure-as-code/dns-adapters).
   */
  dns?: DnsConfig;
  /**
   * Hostname in the SaaS zone that custom hostnames CNAME to, typically
   * the zone's fallback origin (`FallbackOrigin`'s `origin`). Required
   * when {@link dns} names a DNS host other than Cloudflare; unused
   * otherwise.
   */
  cnameTarget?: string;
}

export interface WorkerRouteConfig {
  /**
   * URL pattern to match incoming requests against, e.g.
   * `"subdomain.example.com/*"` or `"example.com/api/*"`.
   */
  pattern: string;
  /**
   * Cloudflare zone ID. Equivalent to Wrangler's `zone_id`.
   */
  zoneId?: string;
  /**
   * Cloudflare zone name, e.g. `"example.com"`. Equivalent to Wrangler's
   * `zone_name`.
   */
  zoneName?: string;
  /**
   * Zone reference — a zone ID, zone name, or `{ zoneId, name? }` object.
   * Alternative to `zoneId` / `zoneName`.
   */
  zone?: ZoneReference;
}

/**
 * Version-affinity configuration — keeps each user on one version for the
 * duration of a gradual rollout.
 *
 * Percentages route each request independently, so one user can bounce
 * between versions mid-rollout. Cloudflare pins a request to a version
 * deterministically when it carries a `Cloudflare-Workers-Version-Key`
 * header: the key is hashed and assigned a version from the current
 * percentages, so equal keys always land on the same version, and pinned
 * users only move forward as percentages rise.
 *
 * Setting `affinity` provisions that header as infrastructure: a `rewrite`
 * Transform Rule in the `http_request_late_transform` phase of every zone
 * the Worker serves on (custom domains and zone routes), scoped to the
 * Worker's hostnames, filling the header from the configured source. The
 * rule is updated in place as the config changes and removed when
 * `affinity` is removed or the Worker is destroyed; other rules in the
 * zone's shared entrypoint are left untouched.
 *
 * Exactly one of {@link cookie}, {@link header}, or {@link key} may be
 * set; {@link ip} combines with `cookie`/`header` as a fallback or stands
 * alone as the sole source.
 *
 * Transform Rules only see **zone traffic** — the Worker must have a
 * `domain` or `routes` (or, with `version.parent`, the parent must).
 * A workers.dev-only Worker fails the deploy with
 * `WorkerVersionConfigError`; on the bare workers.dev URL clients must
 * send the header themselves.
 */
export interface WorkerVersionAffinity {
  /**
   * Pin by the value of this request cookie (e.g. a session id). Requests
   * without the cookie fall back to {@link ip} when set, otherwise they
   * route independently by percentage.
   */
  cookie?: string;
  /**
   * Pin by the value of this request header (e.g. a tenant or user id
   * your edge already stamps, or a stable auth claim forwarded as a
   * header). Requests without the header fall back to {@link ip} when
   * set, otherwise they route independently by percentage.
   */
  header?: string;
  /**
   * Pin by client IP. On its own (`{ ip: true }`) every request is keyed
   * by `ip.src`; combined with {@link cookie} or {@link header} it is the
   * fallback for requests missing the primary source (e.g. sticky by
   * session cookie, falling back to sticky IP before the cookie is set).
   */
  ip?: boolean;
  /**
   * Escape hatch: a raw [Rules-language](https://developers.cloudflare.com/ruleset-engine/rules-language/)
   * expression that computes the version key — e.g. a JWT claim via API
   * Shield's `http.request.jwt.claims`, or any composite of request
   * fields. Applied to every request on the Worker's hostnames; cannot be
   * combined with the other sources.
   */
  key?: string;
}

/**
 * Versioning configuration for a Worker deploy — controls Worker
 * [versions and gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/).
 *
 * Two modes, selected by {@link parent}:
 *
 * - **Version worker** (`parent` set): instead of creating its own script,
 *   this Worker uploads an immutable *version* to the referenced parent
 *   Worker's script. With `traffic: 0` (the default) the parent's live
 *   deployment is untouched and the version is reachable only at its
 *   preview URL (`<version-prefix>-<name>.<subdomain>.workers.dev`) —
 *   the PR-preview use case. With `traffic > 0` the version becomes a
 *   canary taking that percentage of the parent's traffic.
 * - **Gradual rollout** (`parent` omitted): when this Worker deploys
 *   itself, the newly uploaded version receives {@link traffic} percent
 *   and the currently-live version keeps the remainder, instead of the
 *   default 100% cutover.
 *
 * A gradual rollout carries only what a version can: code, static assets,
 * bindings, compatibility settings, and cache configuration. A deploy that
 * creates, renames, deletes or moves Durable Object classes must go out at
 * 100% (class lifecycle changes cannot ride a rollout), and script-level settings
 * (tags, observability, limits, placement, logpush) keep their live
 * values until the next full deploy.
 */
export interface WorkerVersionOptions {
  /**
   * The Worker that owns the script this version is uploaded to. Accepts a
   * Worker reference — typically `yield* Cloudflare.Worker.ref(id, { stage,
   * stack })` for a Worker deployed in another stage/stack, or a
   * locally-declared Worker — or a literal script name as an escape hatch.
   *
   * When set, this resource does not create a script of its own: it
   * uploads a version (code + static assets + bindings + compatibility
   * settings) to the parent's script. Script-level settings apply immediately
   * to *all* versions of the parent, so they cannot be set on a version worker —
   * `name`, `namespace`, `crons`, `domain`, `routes`, `tags`,
   * `logpush`, `observability`, `placement`, `limits`, and `subdomain` are
   * rejected, as are locally-hosted Durable Object or Workflow classes
   * (their migrations would mutate the parent).
   *
   * Changing the parent replaces the resource (a version belongs to
   * exactly one script).
   */
  parent?: string | Worker;
  /**
   * Percentage of traffic (0–100) the newly uploaded version receives; the
   * currently-live version keeps the remainder. Cloudflare deployments
   * split between at most two versions, so one canary can be active per
   * script at a time.
   *
   * With {@link parent} set, defaults to `0`: the version is
   * preview-URL-only and the parent's live deployment is untouched.
   * Without `parent`, defaults to `100` (today's full cutover); `0` means
   * "upload the version without deploying it" (the equivalent of
   * `wrangler versions upload`).
   *
   * Percentages replace the previous deployment, they never add. Each
   * versioned deploy splits its new version against the *stable* version —
   * the majority holder of the current deployment — so deploying at 10 and
   * then at 20 yields the second version at 20% against the stable version
   * at 80%, with the earlier 10% version dropped from routing entirely
   * (still uploaded, but unreachable even via a version-override header).
   * With unchanged code that replacement is exactly a ramp; with changed
   * code it swaps canaries. The first deploy of a script always goes to
   * 100%, since there is no previous version to split with.
   *
   * Note that a subsequent full deploy of the parent (or of this Worker
   * itself, at the default 100) resets traffic to 100% of its own new
   * version.
   */
  traffic?: number;
  /**
   * Preview-URL alias for the uploaded version. Aliased preview URLs
   * (`<alias>-<name>.<subdomain>.workers.dev`) are stable — each upload
   * with the same alias re-points the URL at the new version — which is
   * what makes them useful as shareable PR-preview links and lets
   * `Worker.URL` resolve before the version exists.
   *
   * For a version worker ({@link parent} set) an alias is derived
   * automatically from the stack, stage, and logical id, so every version
   * worker gets a stable preview URL out of the box; set this to override
   * it. Must start with a lowercase letter, contain only lowercase
   * letters, digits, and dashes, and `<alias>-<worker-name>` must fit in
   * 63 characters (a DNS label).
   */
  alias?: string;
  /**
   * Keep each user on one version for the duration of the rollout by
   * pinning them to a stable request property — a session cookie, a
   * header, the client IP, or a raw Rules-language expression:
   *
   * ```typescript
   * version: {
   *   traffic: 10,
   *   // sticky by session cookie, falling back to sticky IP
   *   affinity: { cookie: "session_id", ip: true },
   * }
   * ```
   *
   * Provisions a Transform Rule that fills the
   * `Cloudflare-Workers-Version-Key` header on the zones the Worker
   * serves on — the Worker (or, with {@link parent}, the parent) must
   * have a `domain` or `routes`. With `parent` set, the rule lands on the
   * parent's zones, pinning users across the canary split. See
   * {@link WorkerVersionAffinity}.
   */
  affinity?: WorkerVersionAffinity;
  /**
   * Human-readable annotation attached to the uploaded version, shown in
   * the Cloudflare dashboard and `wrangler versions list`.
   */
  message?: string;
  /**
   * Machine-readable tag annotation attached to the uploaded version
   * (e.g. a git commit SHA or PR number).
   */
  tag?: string;
}

/**
 * Worker Preview configuration — uploads this Worker as a first-class
 * [Preview](https://developers.cloudflare.com/workers/previews/) of
 * another Worker's script instead of creating a script of its own.
 *
 * Distinct from {@link WorkerVersionOptions}: a version is an immutable
 * upload onto the parent script (gradual rollouts, canaries, Version
 * URLs). A Preview is a named copy with its own variables, secrets,
 * bindings, and isolated same-Worker Durable Object / Container state.
 * Cloudflare recommends Previews for branch and pull-request testing.
 *
 * Mutually exclusive with {@link WorkerVersionOptions.parent}.
 */
export interface WorkerPreviewOptions {
  /**
   * The Worker this Preview belongs to. Accepts a Worker reference —
   * typically `yield* Cloudflare.Worker.ref(id, { stage, stack })` for
   * a Worker deployed in another stage/stack, or a locally-declared
   * Worker — or a literal script name as an escape hatch.
   *
   * When set, this resource does not create a script of its own: it
   * creates (or updates) a Preview of the parent's script and deploys
   * this Worker's code, assets, and bindings to it. Script-level
   * settings that belong to the parent — `name`, `namespace`, `crons`,
   * `domain`, `routes`, `workersDev`, `access` — cannot be set on a
   * Preview Worker. Locally-hosted Durable Object and Workflow classes
   * *are* allowed: each Preview gets its own isolated namespace.
   *
   * `observability` and `Cloudflare.Telemetry()` apply to the Preview
   * itself: Cloudflare keeps Workers Logs and Traces settings per
   * Preview, independent of the parent, so a Preview records logs by
   * default and traces when it provides `Cloudflare.Telemetry()`.
   *
   * Changing the parent replaces the resource (a Preview belongs to
   * exactly one script).
   */
  of: string | Worker;
  /**
   * Preview name. Defaults to a DNS-safe form of the stack stage
   * (`pr-123`, `feat-login`). Appears in Preview URLs:
   * `https://<name>-<worker>.<subdomain>.workers.dev` and, when the
   * parent has {@link WorkerDomainConfig.previews} enabled,
   * `https://<name>.<domain>`.
   *
   * Must start with a lowercase letter, contain only lowercase letters,
   * digits, and dashes, and `<name>-<worker-name>` must fit in 63
   * characters (a DNS label).
   */
  name?: string;
  /**
   * Human-readable annotation attached to the Preview deployment,
   * shown in the Cloudflare dashboard.
   */
  message?: string;
  /**
   * Machine-readable tag annotation attached to the Preview deployment
   * (e.g. a git commit SHA or PR number).
   */
  tag?: string;
}

export interface WorkerProps<
  // PERF: unconstrained for the same reason as `Worker<Bindings>` above —
  // the `extends WorkerBindingProps` proof is expensive for generic mapped
  // types and the call-site overloads already constrain user input.
  Bindings = any,
  Assets extends WorkerAssetsConfig | undefined = WorkerAssetsConfig | undefined,
> extends PlatformProps {
  /**
   * Worker name override. If omitted, Alchemy derives a deterministic physical
   * name from the stack, stage, and logical ID.
   */
  name?: string;
  /**
   * Deploy this Worker into a Workers for Platforms dispatch namespace as a
   * "user worker" — a customer Worker that a platform Worker dispatches to at
   * runtime via a dynamic-dispatch binding — instead of as a regular
   * account-level Worker.
   *
   * Accepts the namespace name or a {@link DispatchNamespace} resource. The
   * Worker's put/read/delete switch from the account-level
   * `/workers/scripts` endpoints to the dispatch-namespace
   * `/workers/dispatch/namespaces/:namespace/scripts` endpoints.
   *
   * User workers are not directly routable: they have no `workers.dev`
   * subdomain, custom domains, or cron triggers, so {@link url},
   * {@link domain}, and {@link crons} are ignored when this is set. Changing
   * the namespace (or moving a Worker in or out of one) replaces the Worker,
   * since an account-level script and a dispatch-namespace script are
   * distinct cloud resources.
   *
   * @see https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/
   */
  namespace?: string | DispatchNamespace;
  /**
   * Worker versions & gradual deployments. Set `version.parent` to upload
   * this Worker as a canary *version* of another Worker's script
   * instead of creating its own; set `version.traffic` below 100 to
   * gradually roll out a deploy of this Worker's own script. For branch
   * and pull-request testing, use {@link preview} instead. See
   * {@link WorkerVersionOptions}.
   */
  version?: WorkerVersionOptions;
  /**
   * Opt into Cloudflare's [Worker Previews](https://developers.cloudflare.com/workers/previews/)
   * (private beta). Unset, this Worker deploys as a normal script and none
   * of the Preview APIs are called. Set `preview.of` to upload this Worker
   * as a Preview of another Worker's script instead: own URL, bindings,
   * and isolated Durable Object state; the parent's live deployment is
   * untouched. Mutually exclusive with {@link version.parent}. See
   * {@link WorkerPreviewOptions}.
   */
  preview?: WorkerPreviewOptions;
  /**
   * Controls the Worker's `workers.dev` surface.
   *
   * - `true` (the default) — serve the Worker at its stable `workers.dev`
   *   URL and enable version preview URLs.
   * - `false` — no `workers.dev` URLs at all.
   * - An object — toggle the stable URL and version previews independently,
   *   e.g. `{ enabled: false, previewsEnabled: true }` keeps the stable URL
   *   off while each deployed version stays reachable at its preview URL.
   *
   * @default true
   */
  workersDev?: boolean | WorkersDevConfig;
  /**
   * Protect this Worker with Cloudflare Access. Two forms:
   *
   * **Dedicated** — `{ policies, ... }` declares an Access application
   * owned by this Worker (namespaced under it as `<Worker>/Access`),
   * created, updated, and deleted with it:
   * ```ts
   * access: {
   *   policies: [
   *     { decision: "allow", include: [{ emailDomain: "example.com" }] },
   *   ],
   * }
   * ```
   *
   * **Shared** — pass a `Cloudflare.Access.Application` directly to enroll
   * into it. Access policies are application-wide: every enrolled Worker
   * is gated by the same policy set:
   * ```ts
   * access: TeamOnly
   * ```
   *
   * Either way the Worker's `worker` destination — and a `preview_worker`
   * destination unless `previews: false` (dedicated form) — is pushed onto
   * the application, covering custom domains, routes, the `workers.dev`
   * URL, and version preview URLs. Removing the prop (or deleting the
   * Worker) un-enrolls it.
   *
   * At runtime, read the authenticated identity from `ctx.access` via
   * `Cloudflare.Access.Context`; under `alchemy dev`, simulate it with
   * `dev: { access: ... }`. Also accepted by every `Cloudflare.Website.*`
   * framework. See the
   * [Protect a Worker with Access](/cloudflare/security/access) guide.
   */
  access?: WorkerAccessConfig;
  /**
   * Static assets to serve. Can be:
   * - A string path to the assets directory
   * - An AssetsProps object with directory and config
   * - An object with path and hash (e.g., from a Build resource)
   *
   * Plans hash the directory contents, so an unchanged tree converges to a
   * noop. Supplying a precomputed `hash` (e.g. from a Build resource) makes
   * that hash authoritative instead — the directory is not read during
   * planning at all.
   *
   * Requests are served assets-first by default: a request matching a file
   * never invokes the Worker. `runWorkerFirst` inverts that — `true` routes
   * every request through the Worker ahead of the asset layer (serve files
   * yourself via the `ASSETS` binding), and a glob array (e.g. `["/api/*"]`)
   * routes only matching paths worker-first. The same routing applies under
   * `alchemy dev`.
   *
   * When neither {@link main} nor {@link script} is provided, the Worker is
   * deployed **assets-only**: no script is uploaded at all and Cloudflare's
   * asset layer serves every request, applying `htmlHandling` /
   * `notFoundHandling` (including single-page-application fallback) itself.
   */
  assets?: Assets;
  /** @internal used by Cloudflare.Website.Vite resource */
  vite?: ViteOptions;
  /**
   * An external source provider for this Worker — a package that builds
   * the assets and server bundle (and serves local dev) in place of the
   * built-in bundling pipeline. Used by framework integrations
   * (Next/OpenNext, Astro, SvelteKit, Waku); most users configure it
   * through the framework's `Website.*` wrapper rather than directly.
   *
   * The named package must be installed in your project — it is loaded
   * with a dynamic `import()` and its default export must satisfy the
   * `WorkerSourceModule` contract (`{ make(options) }`).
   *
   * Mutually exclusive with {@link script}, {@link vite}, and
   * {@link main} — a source is self-contained; a provider that needs a
   * custom entry takes it in its own `options`.
   */
  source?: WorkerSourceDescriptor;
  logpush?: boolean;
  /**
   * Cloudflare Workers Observability settings. Controls Workers Logs
   * (`logs`) and Workers Traces (`traces`), each with their own
   * `enabled`, `headSamplingRate`, and `persist` toggles.
   *
   * If omitted, defaults to `{ enabled: true, logs: { enabled: true,
   * invocationLogs: true } }`. Traces are off by default — opt in via
   * `traces: { enabled: true, ... }`.
   *
   * Set `issues: { enabled: true }` to enable Workers Issues error detection
   * across full deployments. Setting it to `false` or omitting `issues`
   * disables Issues on the next full deployment. Version-only uploads and
   * gradual rollouts keep the parent's live observability settings.
   * A Preview Worker (`preview.of`) applies these settings to its own
   * Preview, which Cloudflare configures separately from the parent.
   */
  observability?: WorkerObservability;
  /**
   * Workers Cache settings. When `enabled` is `true`, Cloudflare checks a
   * regionally tiered cache in front of the Worker on every HTTP request —
   * cache hits are served from the edge without invoking the Worker at all.
   * The Worker controls what gets cached via standard response headers
   * (`Cache-Control`, `Cache-Tag`, `Vary`), including
   * `stale-while-revalidate`.
   *
   * Set `crossVersionCache: true` to share cached responses across Worker
   * versions (by default the cache is scoped to a single version, so every
   * deploy starts cold).
   *
   * If omitted, Workers Cache is disabled — unless the Worker's init phase
   * enables it via `yield* Cloudflare.cache()`, which is the preferred way
   * for Effect-native Workers (and also returns the runtime purge client).
   * When both are set, this prop takes precedence.
   *
   * @see https://blog.cloudflare.com/workers-cache/
   */
  cache?: WorkerCache;
  /**
   * Per-entrypoint settings, keyed by export name: `default` for the
   * default export, or the class name of a named `WorkerEntrypoint`.
   * Entrypoints you leave out inherit the Worker-wide settings.
   *
   * Today the only setting is `cache`: a per-entrypoint `cache.enabled`
   * overrides the Worker-wide {@link cache} for that entrypoint. Workers
   * Cache only applies to `fetch()` invocations (including loopback calls
   * through `ctx.exports`); custom RPC methods always bypass it.
   *
   * Names must not collide with Durable Object classes hosted by this
   * Worker.
   *
   * Previews upload their own settings, and the versions of a gradual
   * rollout may differ. `alchemy dev` does not emulate Workers Cache:
   * locally, every entrypoint runs on every request.
   */
  entrypoints?: Record<string, WorkerEntrypointSettings>;
  tags?: string[];
  /**
   * Path to the Worker's entry module. Bundled with rolldown before
   * upload. Mutually exclusive with {@link script} — provide at most one.
   * Omit both (with {@link assets} set) to deploy an assets-only Worker.
   *
   * A `.py` entry deploys a Python Worker instead: no bundling runs — the
   * entry plus every sibling `.py` file upload as Python modules, the
   * `python_workers` compatibility flag is added, and dependencies from
   * `pyproject.toml` (or a prebuilt `python_modules/` directory) are
   * vendored alongside. See the Python Workers section above.
   *
   * `null` is the same as omitting it, so a wrapper that spreads its own
   * props (where `main` means something else) can clear it.
   */
  main?: string | null;
  /**
   * Raw module source for the Worker. When provided, bundling is bypassed
   * entirely and this string is uploaded as a single ESM module
   * (`main.js`). Useful for tiny inline workers (tests, fixtures,
   * one-offs) and any case where you've already produced the final
   * bundle elsewhere. Mutually exclusive with {@link main}.
   */
  script?: string;
  compatibility?: {
    date?: string;
    /**
     * Cloudflare runtime compatibility flags.
     *
     * For external Workers with `bundle: false`, an explicitly provided array
     * is used exactly as declared, including `[]`. Omit this field to apply
     * Alchemy's defaults.
     *
     * For all other Workers, supplied flags extend Alchemy's defaults:
     * - `new_module_registry` is added unless `legacy_module_registry` is set.
     * - `nodejs_compat` is added for dates before `2026-08-04` unless
     *   `no_nodejs_compat` is set. External Workers also require a date on or
     *   after `2024-09-23` for this default.
     * - Effect Workers get `handle_cross_request_promise_resolution` for dates
     *   before `2024-10-14`; explicitly disabling it is rejected.
     * - Python Workers get `python_workers` instead of the JavaScript defaults.
     *
     * Duplicate flags are removed when defaults are applied.
     *
     * From compatibility date `2026-11-17`, a client disconnect interrupts an
     * Effect `fetch` handler: its finalizers run as an interruption and the
     * Worker stays alive until they finish. For an earlier date, add
     * `enable_request_signal` to get this; add `disable_request_signal` to opt
     * out, and Cloudflare cancels the request without running its
     * finalizers. `alchemy dev` does not report client disconnects.
     */
    flags?: (
      | "nodejs_compat"
      | "nodejs_compat_v2"
      | "no_nodejs_compat"
      | "nodejs_als"
      | "new_module_registry"
      | "legacy_module_registry"
      | "handle_cross_request_promise_resolution"
      | "no_handle_cross_request_promise_resolution"
      | "python_workers"
      | (string & {})
    )[];
  };
  limits?: WorkerLimits;
  placement?: WorkerPlacement;
  /**
   * How each deploy rolls new code out to this Worker's running Durable
   * Objects. Cloudflare defers updates by default: an active object keeps
   * running its current code for up to 5 minutes while it waits to
   * hibernate. Use `{ mode: "immediate" }` when an object must run the new
   * code right after the deploy (during an incident, or when a test drives
   * it straight away), or set a different `maxDelay`.
   *
   * Applies per deploy, not as a stored setting: changing only this prop
   * does not redeploy the Worker; the next deploy uses it. See
   * {@link WorkerCodeUpdateStrategy}.
   *
   * @default { mode: "deferred", maxDelay: "5 minutes" }
   */
  codeUpdateStrategy?: WorkerCodeUpdateStrategy;
  /**
   * Tracks Durable Object and Workflow exports and captured SQL migrations
   * for Effect-native Workers only.
   * Populated automatically from bindings; do not set manually.
   * @internal
   */
  exports?: Record<string, WorkerExport>;
  /**
   * Environment variables and native Cloudflare Bindings to bind to
   * the Worker. Accepts:
   *
   * - Resource references (R2 bucket, KV namespace, D1 database,
   *   another Worker, Durable Object, etc.) — emitted as the
   *   corresponding native binding.
   * - `effect/Config` values (`Config.Redacted`, `Config.String`,
   *   `Config.Number`, …) — resolved at deploy time and bound as
   *   `secret_text` on Cloudflare regardless of the `Config`
   *   constructor used. See
   *   [Secrets & env](/cloudflare/security/secrets-env).
   * - Literal values — routed by shape: `Redacted<string>` →
   *   `secret_text`, `string` → `plain_text`, anything else → `json`.
   * - `Output` values that resolve to a plain env value (e.g.
   *   `Alchemy.makeRandom`) — classified at deploy time by their
   *   resolved value using the literal rules above. Whole-resource
   *   Outputs (`Output.of(bucket)`) are rejected at deploy time; bind
   *   the resource itself instead.
   *
   * In Effect-native Workers you can alternatively `yield*` a
   * `Config` in the Init phase to register the binding implicitly;
   * `env` is the only option for async (non-Effect) Workers.
   *
   * Alchemy also binds its runtime variables to every Worker:
   * `ALCHEMY_PHASE`, `ALCHEMY_WORKER_NAME`, `ALCHEMY_STACK_NAME`,
   * `ALCHEMY_STAGE` and `ALCHEMY_CLOUDFLARE_ACCOUNT_ID`. They appear in
   * `env` and, when `process.env` is populated, in `process.env`.
   */
  env?: Bindings;
  /**
   * Cron expressions that trigger the Worker's scheduled handler.
   *
   * This is how async (non-Effect) Workers configure Cron Triggers — the
   * entry module exports its own `scheduled` handler and this prop attaches
   * the schedules at deploy time. Effect-native Workers usually skip this
   * prop and call `Cloudflare.Workers.cron(expression, handler)` in the Init
   * phase instead, which attaches the expression and registers the runtime
   * listener in one step.
   *
   * Pass an empty array to remove all Cron Triggers.
   */
  crons?: string[];
  /**
   * Tail Workers that consume this Worker's execution traces. Each entry is
   * another {@link Worker} (or a literal script name) that exports a `tail()`
   * handler; after each invocation of this Worker, Cloudflare delivers the
   * invocation's trace events (console logs, exceptions, event metadata) to
   * every listed consumer.
   *
   * Pass the consumer Worker resource directly — Alchemy resolves it to its
   * deployed script name and deploys the consumer before this Worker — or a
   * plain script name string for a tail Worker managed outside this stack.
   *
   * Changing the list is an in-place update. Omitting the prop (or passing
   * `[]`) deploys this Worker with no tail consumers attached.
   *
   * @see https://developers.cloudflare.com/workers/observability/logs/tail-workers/
   */
  tailConsumers?: (string | Worker)[];
  /**
   * Streaming Tail Workers that consume this Worker's execution events as
   * they happen. Each entry is another {@link Worker} (or a literal script
   * name) that exports a `tailStream()` handler; Cloudflare invokes it with
   * the invocation's `onset` event *while this Worker is still executing*,
   * and the returned handler receives every subsequent event of the session
   * (`log`, `spanOpen`, ...) ending with the terminal `outcome`.
   *
   * This differs from {@link tailConsumers}: a plain tail consumer's `tail()`
   * handler receives the completed `TraceItem`s only after the producer's
   * invocation finishes, while a streaming tail consumer observes events
   * live, per-session, during execution.
   *
   * Pass the consumer Worker resource directly — Alchemy resolves it to its
   * deployed script name and deploys the consumer before this Worker — or a
   * plain script name string for a streaming tail Worker managed outside
   * this stack.
   *
   * Changing the list is an in-place update. Omitting the prop (or passing
   * `[]`) deploys this Worker with no streaming tail consumers attached.
   *
   * Streaming tail workers are experimental on Cloudflare's cloud: the
   * configuration deploys, but production does not yet deliver events —
   * Cloudflare rejects the `streaming_tail_worker` compatibility flag as
   * "experimental and cannot yet be used in Workers deployed to
   * Cloudflare", so a deployed consumer cannot enable its `tailStream()`
   * handler. Under `alchemy dev`, local delivery is fully emulated.
   *
   * @see https://developers.cloudflare.com/workers/observability/logs/tail-workers/
   */
  streamingTailConsumers?: (string | Worker)[];
  /**
   * The Worker's custom domain: one canonical hostname, plus optional
   * `aliases` that also serve the Worker and `redirects` that 301 to the
   * canonical name. A bare string is shorthand for `{ name }`. Pin the
   * zone with `zoneId` / `zone` / `zoneName` (same as {@link routes});
   * otherwise each hostname is looked up by name. The zone must already
   * exist in the account.
   *
   * When set, `https://<name>` becomes the Worker's primary `url` output,
   * ranking above the `workers.dev` URL. See {@link WorkerDomainConfig}.
   *
   * Omitting the prop leaves custom domains unmanaged — attachments made
   * outside Alchemy are preserved. Pass `null` to explicitly detach every
   * custom domain (and remove their redirect rules).
   */
  domain?: string | WorkerDomainConfig | null;
  /**
   * Zone routes that map URL patterns to this Worker. Equivalent to Wrangler's
   * `routes` array — provide `zoneName` or `zoneId` (or `zone`) alongside each
   * `pattern`. When the zone is omitted, it is inferred from the pattern's
   * hostname.
   *
   * `alchemy dev` emulates zone routing locally: a Worker whose custom
   * {@link domain} matches a route's hostname serves the routes on its own
   * dev URL, and each route's `url` attribute is a local listener for its
   * hostname.
   */
  routes?: WorkerRouteConfig[];
  /**
   * Extra bundler options applied on top of the standard rolldown
   * input/output options used to build this Worker. Includes the generic
   * bundle extras (pure-annotation packages, bundle analyzer) plus
   * `input` and `output` overrides. Input plugins run before Alchemy's
   * plugins; `input.resolve.alias` takes precedence over Node compatibility
   * shims. The entry remains {@link main}. Ignored when {@link bundle} is
   * `false`. See {@link WorkerBuildOptions}.
   */
  build?: WorkerBuildOptions;
  /**
   * Whether to bundle {@link main} with rolldown before upload.
   *
   * Set to `false` when `main` already points at a complete,
   * runtime-ready ESM Worker produced by an external tool (OpenNext,
   * a separate rolldown/esbuild pipeline, etc.). The entry and every
   * file around it matching {@link rules} are uploaded byte-for-byte —
   * no bundling, no minification, no transformation. Module names are
   * the files' POSIX paths relative to the entry's directory, matching
   * Wrangler's `no_bundle` contract.
   *
   * Re-bundling such artifacts is unsafe: dynamic `import()` calls the
   * upstream tool relies on can be rewritten in ways that break runtime
   * behavior.
   *
   * Durable Object and Workflow classes must be exported by the prebuilt
   * entry itself — {@link exports} is not applied when `bundle` is
   * `false`.
   *
   * @default true
   */
  bundle?: boolean;
  /**
   * Module rules selecting files uploaded as their own Worker modules,
   * mirroring Wrangler's `rules`. Globs match POSIX-style paths relative to
   * the directory containing {@link main}, and `**\/` matches any depth.
   * Each rule's `type` decides how a file is imported: `Text` as a `string`,
   * `Data` as an `ArrayBuffer`, `CompiledWasm` as a `WebAssembly.Module`.
   * Without one, the extension decides (`.wasm` CompiledWasm,
   * `.txt`/`.html`/`.sql` Text), and other files are Data. When rules
   * overlap, the first match decides.
   *
   * When Alchemy bundles {@link main}, rules add to the built-in ones
   * (`.wasm`, `.bin`, `.txt`, `.html`, `.sql`) and are checked first: an
   * imported file that matches is uploaded as a module instead of bundled.
   * JavaScript and TypeScript are always bundled, and imports inside
   * nested `?worker` modules don't use rules. JSON is bundled unless a rule
   * matches it: `{ type: "Text", globs: ["**\/openapi.json"] }` uploads a
   * large document as a string module instead of an object literal the
   * Worker builds at startup. For files outside the entry's
   * directory, globs may start with `../` or be absolute. `!` globs exclude
   * across your rules; an excluded `.txt` or `.wasm` still matches the
   * built-in rules.
   *
   * When {@link bundle} is `false`, every file in the entry's directory that
   * matches is uploaded, and the rules replace {@link defaultModuleRules}.
   *
   * Rules don't apply to an inline {@link script}, a {@link source}
   * provider or a Python {@link main}.
   *
   * ```ts
   * // worker.ts
   * import font from "./font.ttf"; // ArrayBuffer
   * import readme from "./README.md"; // string
   *
   * // alchemy.run.ts
   * rules: [{ globs: ["**\/*.ttf"] }, { type: "Text", globs: ["**\/*.md"] }]
   *
   * // modules.d.ts, so TypeScript knows the imports
   * declare module "*.ttf" { const data: ArrayBuffer; export default data; }
   * declare module "*.md" { const text: string; export default text; }
   * ```
   *
   * @default none when bundling; {@link defaultModuleRules} with `bundle: false`
   */
  rules?: ModuleRule[];
  /**
   * Options for the local dev server that runs this Worker under `alchemy dev`.
   * Each Worker is served on its own port.
   *
   * Use `{ mode: "external" }` to skip starting a local Worker entirely —
   * useful when an external dev server (e.g. one spawned via `Command.Dev`)
   * is serving the content this Worker would otherwise host.
   */
  dev?:
    | {
        /**
         * Run this Worker in `workerd` locally (the default).
         * @default "worker"
         */
        mode?: "worker";
        /**
         * Host the local dev server binds to.
         * @default "localhost"
         */
        host?: string;
        /**
         * Port the local dev server listens on. If the port is unavailable,
         * the next free port is used unless {@link strictPort} is `true`.
         * @default 1337
         */
        port?: number;
        /**
         * When `true`, fail instead of falling back to another port if
         * {@link port} is already in use.
         * @default false
         */
        strictPort?: boolean;
        /**
         * Whether the local runtime's Cache API simulator
         * (`caches.default` / `caches.open()`) stores responses. Set
         * `false` to make every cache operation a no-op — matching
         * production behaviour on `workers.dev` subdomains, where the
         * Cache API silently does nothing.
         * @default true
         */
        cache?: boolean;
        /**
         * Override the `request.cf` blob served to this Worker locally.
         * Defaults to a static placeholder (Miniflare's Austin/DFW blob);
         * pass e.g. `{ colo: "LHR", country: "GB" }` to simulate a
         * different edge location.
         */
        cf?: Record<string, unknown>;
        /**
         * Stub the authenticated Access state in local dev. In production,
         * `ctx.access` is populated by Cloudflare's edge after a request
         * passes the Access login wall — locally there is no edge and no
         * login, so without this stub `ctx.access` is always `undefined`
         * and identity-dependent code paths can't run. When set, every
         * request served by `alchemy dev` behaves as if this one user had
         * logged in: `ctx.access` carries the given audience and
         * `getIdentity()` resolves the given identity. Omit to simulate
         * unauthenticated requests. Inert on deploy — the deployed Worker
         * always gets the real edge-populated `ctx.access`.
         */
        access?: {
          /**
           * Simulated Access application audience (AUD) tag.
           * @default "dev"
           */
          aud?: string;
          /**
           * Simulated identity returned by `ctx.access.getIdentity()`,
           * e.g. `{ email: "dev@example.com" }`.
           */
          identity?: WorkerAccessIdentity;
        };
        /**
         * Overrides for the `workerd` process that runs this Worker
         * locally. Inert on deploy.
         */
        workerd?: {
          /**
           * Path to the workerd binary to run instead of the one from the
           * `workerd` npm package. Use it where the npm binary can't
           * start, e.g. NixOS. Set `ALCHEMY_WORKERD_PATH` instead to
           * change the binary for every workerd process alchemy starts.
           */
          path?: string;
          /**
           * Extra V8 flags, e.g. `["--max-old-space-size=4096"]` to raise
           * the heap limit. Applied after `ALCHEMY_WORKERD_V8_FLAGS`, so
           * they win when both set the same flag.
           */
          v8Flags?: string[];
          /** Extra environment variables for the workerd process. */
          env?: Record<string, string>;
        };
      }
    | {
        /**
         * Don't start a local Worker; an external dev server is running instead.
         */
        mode: "external";
        /**
         * URL the external dev server is reachable at, if applicable.
         * This will be returned as the `url` attribute of the Worker resource.
         */
        url?: string;
      };
}

/**
 * A serializable reference to an external Worker source provider.
 * Persists in state (`olds`) and crosses the local-provider RPC
 * boundary, so it must stay plain JSON data — the implementation is
 * resolved by dynamically importing {@link provider}.
 */
export interface WorkerSourceDescriptor {
  /**
   * Module specifier resolved with `import()`, e.g.
   * `"@alchemy.run/cloudflare-next"`. The module's default export must
   * satisfy the `WorkerSourceModule` contract.
   */
  readonly provider: string;
  /**
   * How the source serves local development. Server-mode sources run in an
   * isolated child process; bundle-mode sources stream rebuilds back to the
   * local Worker host.
   */
  readonly devMode: "server" | "bundle";
  /**
   * The framework project root. The only place a source's root is set:
   * the engine resolves it once and hands it to the module's `make`, and
   * server-mode dev children are spawned with it as their working
   * directory — some framework dev servers (e.g. `next dev`, which 404s
   * every route when `process.cwd()` differs from its `dir`) require cwd to
   * be the project root. Relative paths resolve against the engine's
   * working directory. Defaults to the engine's working directory.
   */
  readonly rootDir?: string;
  /**
   * The JS runtime the server-mode dev child must run under. Some framework
   * dev servers are runtime-sensitive — `next dev` (Turbopack) silently 404s
   * every route when cold-started under bun — so the provider can pin the
   * child to `"node"`. When the requested runtime is not installed, the
   * engine falls back to its own runtime. Defaults to the engine's runtime.
   */
  readonly runtime?: "node";
  /**
   * Provider-specific options (memo, framework config, ...).
   * Must be JSON-serializable AND JSON-stable: the descriptor persists
   * in state and participates in the metadata hash, so non-deterministic
   * values here cause perpetual redeploys.
   */
  readonly options?: unknown;
}

/**
 * Which files are hashed to decide whether a framework build re-runs: by
 * default every non-gitignored file under the root plus the nearest
 * lockfile, and the workspace packages the build imports.
 */
export interface WorkspaceMemoOptions extends MemoOptions {
  /**
   * Workspace directories outside the root to hash. `"auto"` hashes the
   * workspaces the build's module graph reached; an explicit array pins
   * them, each hashed under its own scope.
   * @default "auto"
   */
  workspaces?:
    | "auto"
    | Array<
        MemoOptions & {
          /** The workspace directory, relative to the root. */
          cwd: string;
        }
      >;
}

export interface ViteOptions {
  /**
   * Overrides the module that becomes the deployed Worker entry, forwarded
   * to the Cloudflare Vite plugin's `main` option. Relative paths resolve
   * from the Vite root (`rootDir`). A package export
   * (`"my-package/worker"`) or a virtual module id (`"virtual:entry"`)
   * resolves through Vite.
   *
   * By default the entry environment's own entry (the server bundle the
   * framework produces) is deployed. Point `main` at a custom module when
   * the deployed Worker must export more than the framework's fetch
   * handler — e.g. Durable Object classes or additional handlers wrapping
   * the framework handler.
   *
   * @example
   * ```typescript
   * vite: { main: "worker/index.ts" }
   * ```
   */
  main?: string;
  /**
   * Root directory passed to Vite's `root` option.
   * Defaults to the current working directory (`process.cwd()`).
   */
  rootDir?: string;
  /**
   * Vite [mode](https://vite.dev/guide/env-and-mode#modes), as passed to
   * `vite build --mode`. It selects which `.env.[mode]` files load and
   * sets `import.meta.env.MODE`. Changing it rebuilds the Worker, or
   * restarts the dev server in `alchemy dev`.
   *
   * Edits to a gitignored `.env.[mode]` file don't trigger a rebuild on
   * their own. Add the file to `memo.include` if they should.
   *
   * @default "production" on deploy, "development" in `alchemy dev`
   * @example
   * ```typescript
   * vite: { mode: "staging" }
   * ```
   */
  mode?: string;
  /**
   * Controls which files are hashed to decide whether a rebuild is needed.
   * By default every non-gitignored file in `cwd` is hashed, plus the nearest
   * lockfile. Provide explicit globs to narrow the scope.
   *
   * @see {@link MemoOptions}
   */
  memo?: WorkspaceMemoOptions;
  /**
   * Selects which Vite environments make up the deployed Worker, for
   * frameworks that build more than one (e.g. React Server Components).
   *
   * A single-environment SSR build needs no configuration. For a
   * multi-environment build, point `entry` at the environment that
   * produces the server entry chunk and list the remaining server-side
   * environments in `children` so their chunks are bundled alongside it.
   * The `client` environment is always treated as static assets.
   *
   * @example React Router / React Server Components
   * ```typescript
   * viteEnvironments: { entry: "rsc", children: ["ssr"] }
   * ```
   *
   * @default { entry: "ssr", children: [] }
   */
  viteEnvironments?: {
    entry?: string;
    children?: string[];
  };
}

// PERF: deliberately NOT `Bindings extends WorkerBindings`. The constraint
// forced the checker to prove the generic `NormalizedBindings<...>` mapped
// type assignable to the ~30-member `WorkerBindingResource` union at every
// `Worker<...>` instantiation — a single 28s structural relation that was 45%
// of the whole program's check time. Input is already constrained at the
// call boundary (`Bindings extends WorkerBindingProps`), so this type
// argument is only ever produced from validated shapes.
export type Worker<Bindings = any> = Resource<
  WorkerTypeId,
  WorkerProps<Bindings>,
  {
    /**
     * The immutable ID Cloudflare assigns to this Worker's script — a hex
     * value like `c81a2d22c29840ed9d61681a3270dbff`, shown as the Worker ID
     * in the dashboard and the identifier Access `worker` destinations key
     * on. Stable across every update; changes only when the script is
     * replaced. For the script *name*, use {@link workerName}. A version
     * worker carries its parent script's ID. Under `alchemy dev` there is
     * no cloud script, so the local provider generates a `dev:`-prefixed
     * ID instead (switching between dev and deploy replaces the resource,
     * so the two identities never mix).
     */
    workerId: string;
    /** The script name, e.g. `"api"` — the classic API's identifier. */
    workerName: string;
    /**
     * The Workers for Platforms dispatch namespace this Worker was deployed
     * into, or `undefined` for a regular account-level Worker.
     */
    namespace: string | undefined;
    logpush: boolean | undefined;
    /**
     * The most significant URL the Worker is reachable at — always
     * `urls[0]`, or `undefined` when the Worker is not reachable at any
     * URL (e.g. a dispatch-namespace user worker). Ranking: the canonical
     * custom domain, then aliases, then the stable `workers.dev` URL; a
     * version worker's `url` is its aliased preview URL; under
     * `alchemy dev` it is the local dev server's URL.
     */
    url: string | undefined;
    /**
     * Every URL that serves this Worker, most significant first —
     * `[https://<domain.name>?, ...aliases, <workers.dev URL>?,
     * <version preview URLs>?]`, or the local dev server's
     * `[localhost, ...LAN]` URLs under `alchemy dev`. Redirect hostnames
     * never appear (they don't serve the Worker). Useful wholesale, e.g.
     * as a CORS allow-list.
     */
    urls: string[];
    /**
     * The Worker's resolved custom-domain configuration — canonical
     * `name`, `aliases`, and `redirects` as deployed — or `undefined`
     * when no custom domain is configured.
     */
    domain:
      | {
          name: string;
          aliases: string[];
          redirects: string[];
          zone?: ZoneReference;
          previews?: boolean;
        }
      | undefined;
    tags: string[] | undefined;
    durableObjectNamespaces: Record<string, string>;
    accountId: string;
    /**
     * The zone routes attached to this Worker. `url` is the origin serving
     * the route's hostname — `https://<host>` when deployed, the local edge
     * listener under `alchemy dev` — and `undefined` for a wildcard host.
     */
    routes: { id: string; pattern: string; zoneId: string; url?: string }[];
    crons: string[];
    /**
     * The tail consumers attached to this Worker's script — each entry the
     * consuming Worker's script name — or `undefined` when none are
     * attached. Local emulation (`RuntimeWorker.tails`) lowers this same
     * list into workerd tail-service designators.
     */
    tailConsumers?: { service: string }[] | undefined;
    /**
     * The streaming tail consumers attached to this Worker's script — each
     * entry the consuming Worker's script name — or `undefined` when none
     * are attached. Recorded from the uploaded metadata: the script-settings
     * read endpoint does not expose `streaming_tail_consumers`, so this is
     * the deployed value, not an observed one. Local emulation
     * (`RuntimeWorker.streamingTails`) lowers this same list into workerd
     * streaming-tail service designators.
     */
    streamingTailConsumers?: { service: string }[] | undefined;
    /**
     * The parent script name this Worker uploads versions to, when this
     * resource is a version worker (`version.parent` set). `undefined` for
     * a Worker that owns its own script — including one deploying with a
     * gradual rollout. This is the discriminator `read`/`delete` use to
     * avoid treating the parent's script as this resource's own.
     */
    versionOf?: string | undefined;
    /**
     * The parent script name this Worker is a Preview of, when this
     * resource is a Preview Worker (`preview.of` set). `undefined` for
     * a Worker that owns its own script. Discriminator `read`/`delete`
     * use so they never treat the parent's script as this resource's own.
     */
    previewOf?: string | undefined;
    /**
     * Cloudflare's immutable Preview id. Set when this resource is a
     * Preview Worker (`preview.of`).
     */
    previewId?: string | undefined;
    /**
     * The Preview name as created — the user-provided `preview.name`, or
     * the auto-derived name from the stack stage.
     */
    previewName?: string | undefined;
    /**
     * DNS-safe slug Cloudflare assigned to this Preview. Used in Preview
     * URLs (`<slug>-<worker>.<subdomain>.workers.dev` and
     * `<slug>.<domain>` when the parent has custom-domain Previews).
     */
    previewSlug?: string | undefined;
    /**
     * Same-Worker Durable Object class names hosted on the last Preview
     * deploy — the baseline for the next Preview's class migrations.
     */
    previewDoClasses?: string[] | undefined;
    /**
     * The id of the version uploaded by the most recent deploy. Set for
     * every Worker outside a dispatch namespace: a full deploy records the
     * version serving 100% of traffic, a gradual rollout
     * (`version.traffic` < 100) and a version worker (`version.parent`)
     * record the version they uploaded.
     */
    versionId?: string | undefined;
    /**
     * The preview-URL alias attached to the uploaded version — the
     * user-provided `version.alias`, or the auto-derived stable alias for
     * a version worker. The aliased preview URL
     * (`<alias>-<name>.<subdomain>.workers.dev`) is stable across
     * deploys and is the version worker's primary `url`.
     */
    versionAlias?: string | undefined;
    /**
     * The id of the deployment created by the most recent deploy. A full
     * deploy records the active deployment; a version with `traffic > 0`
     * records the deployment it created through the deployments API.
     * Preview-only versions (`traffic: 0`) and Workers in a dispatch
     * namespace have no deployment.
     */
    deploymentId?: string | undefined;
    /**
     * The zone ids currently holding this resource's version-affinity
     * Transform Rules (`version.affinity`) — the cleanup list consulted
     * when affinity is removed or the resource is deleted. For a version
     * worker these are the *parent's* zones. `undefined` when no affinity
     * rules are deployed.
     */
    affinityZoneIds?: string[] | undefined;
    /**
     * The sorted names of the `secret_text` and `secret_key` bindings this
     * Worker's deploys uploaded and have not yet deleted. Cloudflare keeps a
     * secret binding that a later upload omits, so a full deploy deletes the
     * names listed here that it no longer uploads. Secrets set outside
     * Alchemy are never listed, and never deleted.
     */
    secretNames?: string[] | undefined;
    hash?: {
      assets: string | undefined;
      bundle: string | undefined;
      input: string | undefined;
      additionalWorkspaces: string[] | undefined;
      // Hash of the deploy-time metadata surface (compatibility, env,
      // bindings, asset config, limits, observability, ...) so metadata-only
      // edits trigger an update (#745). Optional: state written before this
      // field existed has no `metadata`, which reads as a one-time update on
      // the first diff after upgrading (the apply backfills it).
      metadata?: string | undefined;
    };
  },
  {
    bindings?: WorkerBinding[];
    /**
     * Extra env vars merged into the Worker at reconcile. `Redacted`
     * values deploy as `secret_text`. Used by later resources (e.g. a
     * Stripe webhook signing secret) to attach env without the Worker
     * init depending on that resource.
     */
    env?: Record<string, any>;
    /**
     * Workers Cache settings contributed by `yield* Cloudflare.cache()`.
     * Merged into the upload metadata's `cache_options`; an explicit
     * `WorkerProps.cache` takes precedence.
     */
    cache?: WorkerCache;
    /**
     * Workers Observability traces and logs fields set on
     * `Cloudflare.Telemetry()` — only the fields its caller set, so
     * they can be merged with `WorkerProps.observability` field by field.
     * Where the props omit `traces` / `logs`, these fill in over the
     * defaults (on); a field set to different values in both fails the
     * deploy with `ObservabilityConflictError`.
     */
    observability?: {
      traces?: Partial<NonNullable<WorkerObservability["traces"]>>;
      logs?: Partial<NonNullable<WorkerObservability["logs"]>>;
    };
    containers?: {
      className: string;
      /** Set when an async `Cloudflare.DurableObject(name, { containers })` binding contributed the row. */
      attachedBy?: "binding";
      /** Application name and prepared images for the native container API. */
      name?: string;
      images?: Record<string, string>;
      /** Named image sources for local workerd. An empty map enables managed images. */
      devImages?: Record<string, DevContainerImage>;
      dev: DevContainerImage | undefined;
      /**
       * Content hash of the image (bundle/Dockerfile/context). Part of the
       * local worker's restart config: `dev` only carries stable PATHS, so
       * without the hash an image content change would never restart the
       * instance and the running container would serve stale code.
       */
      hash: string | undefined;
    }[];
    crons?: string[];
    /** Durable Object classes kept only while their objects move out: see `DurableObjectRetirement`. */
    retiringClasses?: RetiringClass[];
    hyperdrives?: Record<string, Required<DevOrigin>>;
    /**
     * Dev-only channel (like `hyperdrives`): binding name → opt-out of local
     * emulation in `alchemy dev` (the binding was piped through `Alchemy.remote()`
     * constructor). Contributed alongside the pure wire binding instead of
     * being embedded in it — wire descriptors stay exactly what Cloudflare
     * accepts. Records from multiple bind calls merge by key; the local
     * worker provider reads it when lowering `browser` / `images` / `stream`
     * / `send_email` bindings to their local or remote runtime hooks. The
     * live provider ignores it.
     */
    devRemote?: Record<string, boolean>;
  },
  Providers,
  WorkerLookup
>;

/** Props for {@link Worker.lookup}: find a Worker this stack doesn't manage. */
export interface WorkerLookup {
  /** The script name of the Worker, e.g. `"auth-service"`. */
  name: string;
}

/** An external/async Worker declared without an Effect implementation. */
export type ExternalWorker<Bindings = {}> = Worker<Bindings> & {
  /**
   * The external Worker's declared `env`. Not available on persisted references
   * or Effect-native Worker construction results.
   * A Workflow binding is exposed as a {@link WorkflowBinding} whose
   * `workflowName` is an `Output` resolved in the same deploy, so a sibling
   * resource (e.g. a Queue subscription to the Workflow's events) can
   * consume the Workflow's physical name on its first deployment:
   *
   * ```typescript
   * source: {
   *   type: "workflows.workflow",
   *   workflowName: worker.env.MY_WORKFLOW.workflowName,
   * }
   * ```
   */
  readonly env: WorkerEnvBindings<Bindings>;
};

/** The env key the resolved URL is injected under when `yield*`-ed. */
const SELF_URL_BINDING_NAME = "WORKER_URL";

/**
 * Effect-native accessor for the Worker's own URL. The value is injected as an
 * env binding that only exists at the *exec* phase on the deployed Worker, so
 * reading it is deferred behind an Effect that requires {@link RuntimeContext}.
 * Yield it inside a handler to obtain the URL string.
 */
export type URLAccessor = Effect.Effect<string, never, RuntimeContext>;

/**
 * The type of {@link URL} (`Worker.URL`).
 *
 * It is a real `Effect` — `yield* Worker.URL` inside a Worker init attaches
 * the binding and resolves the deferred {@link URLAccessor} — but it also
 * carries the `~alchemy/Kind` marker statically, so when it is declared on a
 * Worker's `env` the binding machinery recognises it as a `self_url` binding
 * (`isSelfUrl`) instead of running it.
 *
 * Defined in this module (not its own file): the effect closes over the
 * `Worker` tag and `WorkerEnvironment`, and a separate module would form a
 * value cycle with Worker.ts that the deploy bundler's scope hoisting turns
 * into a startup crash.
 */
export interface URLEffect extends Effect.Effect<URLAccessor, never, WorkerEnvironment | Worker> {
  "~alchemy/Kind": "Cloudflare.Workers.URL";
}

/**
 * A Worker's own public URL, injected as a binding on that same Worker. At
 * deploy time Alchemy resolves the URL the Worker will be served at (its first
 * custom domain if any, otherwise its `workers.dev` URL) and injects it as a
 * plain-text env binding, so the running Worker knows its own public address.
 *
 * Declare it on a Worker's `env` (it flows through `InferEnv` → `string`) or
 * `yield*` it inside an Effect-native Worker to attach the binding and obtain
 * a deferred {@link URLAccessor}. It is also exposed as
 * `Cloudflare.Worker.URL`.
 *
 * Because the URL is resolved *before* the bundle is built, a `VITE_`-prefixed
 * env key holding `Worker.URL` is inlined into the client bundle as
 * `import.meta.env.VITE_*` — the canonical way to give a Vite frontend its own
 * public URL.
 */
export const URL: URLEffect = Object.assign(
  Effect.gen(function* () {
    // Deploy-time only: register the binding on the host Worker. The provider
    // lowers the `self_url` sentinel into a plain-text binding holding the
    // resolved URL just before upload.
    if (!globalThis.__ALCHEMY_RUNTIME__) {
      yield* (yield* Worker).bind`${SELF_URL_BINDING_NAME}`({
        bindings: [{ type: "self_url", name: SELF_URL_BINDING_NAME }],
      });
    }
    // Captured at init; the deferred read only runs at exec phase (the
    // accessor is colored with RuntimeContext), where env is populated.
    const env = yield* WorkerEnvironment;
    return Effect.sync(
      () => (env as Record<string, string>)[SELF_URL_BINDING_NAME]!,
    ) as URLAccessor;
  }),
  { "~alchemy/Kind": "Cloudflare.Workers.URL" as const },
);

/**
 * Returns true when the value is the `Worker.URL` binding (keyed on the
 * static `~alchemy/Kind` marker — the value is a real Effect, so every
 * env-resolution site must check this before `Effect.isEffect`).
 */
export const isSelfUrl = (value: unknown): value is URLEffect =>
  typeof value === "object" &&
  value !== null &&
  "~alchemy/Kind" in value &&
  (value as URLEffect)["~alchemy/Kind"] === "Cloudflare.Workers.URL";

/**
 * A service binding that points at this Worker ITSELF. Declare it on `env`
 * to give the Worker a self-referencing service binding — the provider
 * lowers it into a `service` binding targeting the Worker's own physical
 * name at upload, and local dev serves it with the runtime's in-process
 * self service.
 *
 * `Self` targets the Worker's default export. To bind one of its named
 * `WorkerEntrypoint` classes instead, name it with
 * `Cloudflare.WorkerEntrypoint("McpEntrypoint")`.
 *
 * The canonical consumer is OpenNext's `WORKER_SELF_REFERENCE` (the ISR
 * revalidation queue re-fetches the worker through it):
 *
 * ```typescript
 * const site = yield* Cloudflare.Website.Nextjs("Site", {
 *   env: {
 *     WORKER_SELF_REFERENCE: Cloudflare.Workers.Self,
 *   },
 * });
 * ```
 */
export const Self = {
  "~alchemy/Kind": "Cloudflare.Workers.Self",
} as const;
export type Self = typeof Self;

/** Returns true when the value is the {@link Self} marker. */
export const isSelf = (value: unknown): value is Self =>
  typeof value === "object" &&
  value !== null &&
  "~alchemy/Kind" in value &&
  (value as Self)["~alchemy/Kind"] === "Cloudflare.Workers.Self";

/** Options for {@link WorkerRef}. */
export interface WorkerRefOptions {
  /** Stage of the referenced Worker. Defaults to the current stage. */
  stage?: string;
  /** Stack of the referenced Worker. Defaults to the current stack. */
  stack?: string;
}

/**
 * `Cloudflare.Worker.ref` — by logical id, or by the Worker's declaration so
 * the reference keeps the declaration's type (`Worker & Rpc<...>`).
 */
export interface WorkerRef {
  <W extends Worker>(
    worker: Effect.Effect<W, any, any> & PlatformIdentity,
    options?: WorkerRefOptions,
  ): Effect.Effect<W>;
  (id: string, options?: WorkerRefOptions): Effect.Effect<Worker>;
}

/**
 * Let `ref` take a declaration in place of its logical id. Only the
 * declaration's `LogicalId` is read: it is never yielded, so the reference
 * adds no dependency on (and does not deploy) the referenced Worker.
 */
const withDeclarationRef = <P extends Pick<ResourceClass<Worker>, "ref">>(platform: P): P => {
  const ref = platform.ref;
  return Object.assign(platform, {
    ref: (worker: string | PlatformIdentity, options?: WorkerRefOptions) =>
      ref(typeof worker === "string" ? worker : worker.LogicalId, options),
  });
};

/**
 * A Cloudflare Worker host with deploy-time binding support and runtime export
 * collection.
 *
 * A Worker follows a two-phase pattern. The outer `Effect.gen` runs at
 * deploy time to bind resources (KV, R2, Durable Objects, etc.). It returns
 * an object whose properties are the Worker's runtime handlers — `fetch` for
 * HTTP requests and any additional RPC methods.
 *
 * ```typescript
 * Effect.gen(function* () {
 *   // Construction: bind resources (deploy time and cold start)
 *   const kv = yield* Cloudflare.KV.ReadWriteNamespace(MyKV);
 *
 *   return {
 *     // Runtime: handlers, once per request
 *     fetch: Effect.gen(function* () {
 *       const value = yield* kv.get("key");
 *       return HttpServerResponse.text(value ?? "not found");
 *     }),
 *   };
 * })
 * ```
 *
 * There are three ways to define a Worker, from simplest to most
 * flexible. See the [Runtime](/infrastructure-as-effects/runtime)
 * page for the full explanation.
 *
 * - **Async** — plain `async fetch` handler, no Effect runtime in the bundle.
 * - **Effect** — Effect implementation passed directly, single file.
 * - **Layer** — class and `.make()` in a single file; Rolldown tree-shakes `.make()` from consumers.
 * ### Protect with Access
 * Put Cloudflare Access in front of the Worker with the `access` prop —
 * unauthenticated requests are redirected to your team's login page, and
 * handlers read the authenticated identity from `ctx.access` via
 * `Cloudflare.Access.Context`. See the
 * [Protect a Worker with Access](/cloudflare/security/access) guide.
 *
 * **Example:** Dedicated application — per-Worker policies
 * The `{ policies }` form declares an Access application owned by this
 * Worker (namespaced under it as `<Worker>/Access`), created, updated,
 * and deleted with it:
 * ```typescript
 * export default Cloudflare.Worker(
 *   "Api",
 *   {
 *     main: import.meta.url,
 *     access: {
 *       policies: [
 *         { decision: "allow", include: [{ emailDomain: "example.com" }] },
 *       ],
 *     },
 *     // simulate the authenticated state under `alchemy dev`
 *     dev: { access: { aud: "dev", identity: { email: "dev@example.com" } } },
 *   },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const access = yield* Cloudflare.Access.Context;
 *         const identity = yield* access!.getIdentity();
 *         return yield* HttpServerResponse.json({ email: identity?.email });
 *       }),
 *     };
 *   }),
 * );
 * ```
 *
 * **Example:** Shared application — one policy set, many Workers
 * Pass a `Cloudflare.Access.Application` directly to enroll into it.
 * Access policies are application-wide: every enrolled Worker is gated
 * by the same policy set.
 * ```typescript
 * const TeamOnly = Cloudflare.Access.Application("TeamOnly", {
 *   type: "self_hosted",
 *   policies: [
 *     { decision: "allow", include: [{ emailDomain: "example.com" }] },
 *   ],
 * });
 *
 * export default Cloudflare.Worker(
 *   "Api",
 *   { main: import.meta.url, access: TeamOnly },
 *   /* ... *​/
 * );
 * ```
 *
 * ### Async Workers
 * You don't have to use Effect for your runtime code. If you create
 * a Worker resource with `main` pointing at a file but provide no
 * `Effect.gen` implementation, Alchemy bundles and deploys that file
 * as-is. Your handler is a plain `async fetch` — no Effect runtime
 * is included in the bundle.
 *
 * Use the `env` prop to declare which resources, `Config` values,
 * and literal env vars are available at runtime, and
 * `Cloudflare.InferEnv` to extract a fully typed `env` object from
 * them.
 *
 * See the [Workers guide](/cloudflare/compute/workers)
 * for a comprehensive walkthrough of all binding types (R2, D1,
 * Durable Objects, Assets, and more).
 *
 * **Example:** Defining an async Worker in your stack
 * ```typescript
 * // alchemy.run.ts
 * const db = yield* Cloudflare.D1.Database("DB");
 * const bucket = yield* Cloudflare.R2.Bucket("Bucket");
 *
 * export type WorkerEnv = Cloudflare.InferEnv<typeof Worker>;
 *
 * export const Worker = Cloudflare.Worker("Worker", {
 *   main: "./src/worker.ts",
 *   env: { db, bucket },
 * });
 * ```
 *
 * **Example:** Writing the async handler
 * ```typescript
 * // src/worker.ts
 * import type { WorkerEnv } from "../alchemy.run.ts";
 *
 * export default {
 *   async fetch(request: Request, env: WorkerEnv) {
 *     if (request.method === "GET") {
 *       const object = await env.bucket.get("key");
 *       return new Response(object?.body ?? null);
 *     }
 *     return new Response("Not Found", { status: 404 });
 *   },
 * };
 * ```
 *
 * **Example:** Binding a named entrypoint
 *
 * `env: { TARGET: worker }` targets the Worker's default entrypoint.
 * `Cloudflare.WorkerEntrypoint` binds one of its named
 * `WorkerEntrypoint` class exports instead; `InferEnv` types the entry
 * as a `Fetcher` stub whose RPC methods are called directly.
 * ```typescript
 * const caller = yield* Cloudflare.Worker("Caller", {
 *   main: "./src/caller.ts",
 *   env: {
 *     API: Cloudflare.WorkerEntrypoint(target, "Api"), // env.API.greet("alice")
 *     // one of this Worker's own entrypoints
 *     MCP: Cloudflare.WorkerEntrypoint("McpEntrypoint"),
 *   },
 * });
 * ```
 *
 * **Example:** Entrypoint props
 *
 * The options form attaches properties the target entrypoint reads from
 * `this.ctx.props`. `Output` values resolve at deploy time. `alchemy dev`
 * delivers `props` to the local workerd; the deploy API's binding schema
 * does not carry the field yet, so `props` are dropped at upload while the
 * binding itself deploys correctly.
 * ```typescript
 * env: {
 *   VENDOR: Cloudflare.WorkerEntrypoint(vendorWorker, {
 *     entrypoint: "Vendor",
 *     props: { baseUrl: site.url },
 *   }),
 * }
 * ```
 *
 * ### Python Workers
 * Point `main` at a `.py` file to deploy a
 * [Python Worker](https://developers.cloudflare.com/workers/languages/python/)
 * (open beta). There is no bundling step — the entry and every sibling
 * `.py` module upload as-is and are interpreted by Pyodide, and the
 * `python_workers` compatibility flag is added automatically. Like async
 * Workers, Python Workers take no inline Effect implementation; declare
 * bindings with the `env` prop and read them from `self.env` in Python.
 *
 * Dependencies come from `pyproject.toml` next to the entry: Alchemy
 * vendors `[project.dependencies]` with [uv](https://docs.astral.sh/uv/)
 * against the Pyodide wheel index and uploads them under
 * `python_modules/`. If a `python_modules/` directory already exists
 * (e.g. produced by `pywrangler sync`), it is uploaded as-is and uv is
 * not invoked.
 *
 * See the [Python Workers guide](/cloudflare/compute/python-workers)
 * for the full walkthrough.
 *
 * **Example:** Defining a Python Worker in your stack
 * ```typescript
 * // alchemy.run.ts
 * const kv = yield* Cloudflare.KV.Namespace("Cache");
 *
 * export const Worker = Cloudflare.Worker("Worker", {
 *   main: "./src/worker.py",
 *   env: { CACHE: kv },
 * });
 * ```
 *
 * **Example:** Writing the Python handler
 * ```python
 * # src/worker.py
 * from workers import Response, WorkerEntrypoint
 *
 * class Default(WorkerEntrypoint):
 *     async def fetch(self, request):
 *         cached = await self.env.CACHE.get("greeting")
 *         return Response(cached or "Hello from Python!")
 * ```
 *
 * **Example:** Vendoring dependencies with pyproject.toml
 * ```toml
 * # src/pyproject.toml — vendored with uv on deploy
 * [project]
 * name = "my-worker"
 * version = "0.1.0"
 * requires-python = ">=3.13"
 * dependencies = ["humanize"]
 * ```
 *
 * ### Effect Workers
 * Pass the Effect implementation as the third argument. This is the
 * simplest Effect-based approach — everything lives in one file.
 * Convenient for standalone Workers that don't need to be referenced
 * by other Workers.
 *
 * **Example:** Worker Effect
 * ```typescript
 * export default class MyWorker extends Cloudflare.Worker<MyWorker>()(
 *   "MyWorker",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     // Construction: bind resources
 *     const kv = yield* Cloudflare.KV.ReadWriteNamespace(MyKV);
 *
 *     return {
 *       // Runtime: use them
 *       fetch: Effect.gen(function* () {
 *         const value = yield* kv.get("key");
 *         return HttpServerResponse.text(value ?? "not found");
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * ### Worker Layer
 * When two Workers need to reference each other (e.g. WorkerA calls
 * WorkerB and vice versa), or you simply want optimal tree-shaking,
 * define the Worker class separately from its `.make()` call. The
 * class is a lightweight identifier; `.make()` provides the runtime
 * implementation as an `export default`. Rolldown treats `.make()`
 * as pure, so any Worker that imports the class to bind it will not
 * pull in the `.make()` dependencies — the bundler tree-shakes
 * them away entirely.
 *
 * The class and `.make()` can live in the same file. This is the
 * same pattern used by `Container` and `DurableObject`,
 * and is recommended for any cross-Worker or cross-DO bindings.
 *
 * **Example:** Worker Layer (class + .make() in one file)
 * ```typescript
 * // src/WorkerB.ts — the tag carries the name + RPC shape; props live
 * // on `.make()`.
 * export class WorkerB extends Cloudflare.Worker<
 *   WorkerB,
 *   { greet: (name: string) => Effect.Effect<string> }
 * >()("WorkerB") {}
 *
 * export default WorkerB.make(
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     // Construction: bind resources
 *     const kv = yield* Cloudflare.KV.ReadWriteNamespace(MyKV);
 *
 *     return {
 *       // Runtime: use them
 *       greet: (name: string) =>
 *         Effect.gen(function* () {
 *           yield* kv.put("last-greeted", name);
 *           return `Hello ${name}`;
 *         }),
 *     };
 *   }),
 * );
 * ```
 *
 * **Example:** Binding a Worker Layer from another Worker
 * ```typescript
 * // src/WorkerA.ts — imports WorkerB; bundler tree-shakes .make()
 * import WorkerB from "./WorkerB.ts";
 *
 * export default class WorkerA extends Cloudflare.Worker<WorkerA>()(
 *   "WorkerA",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const b = yield* Cloudflare.Workers.bindWorker(WorkerB);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         return yield* b.greet("world");
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * **Example:** Binding a Worker to itself
 *
 * Declare the class before `.make()` so the implementation can reference it.
 * The self binding uses workerd's `ctx.exports` loopback, so nothing is
 * added to the Worker's deployed bindings.
 * ```typescript
 * export class Greeter extends Cloudflare.Worker<
 *   Greeter,
 *   { greet: (name: string) => Effect.Effect<string> }
 * >()("Greeter") {}
 *
 * export default Greeter.make(
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const self = yield* Cloudflare.Workers.bindWorker(Greeter);
 *     return {
 *       greet: (name: string) => Effect.succeed(`Hello ${name}`),
 *       fetch: Effect.gen(function* () {
 *         return HttpServerResponse.text(yield* self.greet("world"));
 *       }),
 *     };
 *   }),
 * );
 * ```
 *
 * ### Configuration
 * The props object controls compatibility flags, static assets, and
 * build options. These are evaluated at deploy time.
 *
 * **Example:** Enabling Node.js compatibility
 * ```typescript
 * {
 *   main: import.meta.url,
 *   compatibility: {
 *     flags: ["nodejs_compat"],
 *     date: "2026-08-31",
 *   },
 * }
 * ```
 *
 * **Example:** Serving static assets
 * ```typescript
 * {
 *   main: import.meta.url,
 *   assets: "./public",
 * }
 * ```
 *
 * **Example:** Run the Worker before the asset layer
 *
 * A path that matches no asset already falls through to the Worker.
 * `runWorkerFirst` routes the listed paths (or, with `true`, every
 * request) through the Worker ahead of asset matching, for an asset
 * that would otherwise shadow a route or an SPA fallback that would
 * answer an API call. A `_headers` or `_redirects` file in the
 * directory is applied automatically and `.assetsignore` excludes
 * files from the upload.
 * ```typescript
 * {
 *   main: import.meta.url,
 *   assets: {
 *     directory: "./public",
 *     runWorkerFirst: ["/api/*", "/admin/*"],
 *   },
 * }
 * ```
 *
 * **Example:** Assets-only Worker (static site)
 * Omit `main` and `script` entirely to deploy a static site: no Worker
 * code is uploaded — Cloudflare's asset layer serves every request and
 * applies `htmlHandling` / `notFoundHandling` (including SPA fallback)
 * itself, exactly like an assets-only `wrangler deploy`.
 * ```typescript
 * const site = yield* Cloudflare.Worker("Site", {
 *   assets: {
 *     directory: "./public",
 *     htmlHandling: "drop-trailing-slash",
 *     notFoundHandling: "404-page",
 *   },
 *   domain: "static.example.com",
 * });
 * ```
 *
 * **Example:** Zone routes
 * ```typescript
 * {
 *   main: import.meta.filename,
 *   routes: [
 *     { pattern: "api.example.com/*", zoneName: "example.com" },
 *     { pattern: "example.com/api/*", zoneId: "<YOUR_ZONE_ID>" },
 *   ],
 * }
 * ```
 *
 * **Example:** Federating one hostname across Workers
 * Routes take precedence over custom domains, so one Worker can own the
 * hostname while others claim paths under it — no gateway Worker in the
 * request path, and each Worker binds only what its paths need. `alchemy
 * dev` applies the same routing on the custom-domain Worker's local URL.
 * ```typescript
 * const home = yield* Cloudflare.Worker("Home", {
 *   main: "./src/home.ts",
 *   domain: "api.example.com",
 * });
 * yield* Cloudflare.Worker("Products", {
 *   main: "./src/products.ts",
 *   routes: [{ pattern: "api.example.com/products*" }],
 * });
 * yield* Cloudflare.Worker("Orders", {
 *   main: "./src/orders.ts",
 *   routes: [{ pattern: "api.example.com/orders*" }],
 * });
 * // https://api.example.com/orders/1 runs Orders; /about runs Home.
 * return { url: home.url };
 * ```
 *
 * **Example:** Deploying a prebuilt Worker without bundling
 * When `main` already points at a complete, runtime-ready ESM bundle
 * produced by an external tool (e.g. OpenNext), set `bundle: false` to
 * upload it byte-for-byte. The entry's directory is walked recursively
 * and every file matching the module rules (by default `.js`, `.mjs`,
 * `.wasm`, `.txt`, `.html`, `.sql`, and `.bin`) is uploaded as an
 * additional module named by its path relative to that directory.
 * ```typescript
 * {
 *   main: "./.open-next/worker.js",
 *   bundle: false,
 *   assets: "./.open-next/assets",
 * }
 * ```
 *
 * **Example:** Running a custom workerd binary in dev
 * `dev.workerd` configures the local `workerd` process: `path` swaps
 * the binary from the `workerd` npm package (e.g. on NixOS, where it
 * can't start), `v8Flags` adds V8 flags and `env` adds environment
 * variables. `ALCHEMY_WORKERD_PATH` sets the binary for every workerd
 * process instead, including ones shared across Workers.
 * ```typescript
 * {
 *   main: "./src/worker.ts",
 *   dev: {
 *     workerd: {
 *       path: "workerd",
 *       v8Flags: ["--max-old-space-size=4096"],
 *       env: { TZ: "UTC" },
 *     },
 *   },
 * }
 * ```
 *
 * ### Bundling & Tree-shaking
 * `main` is bundled with rolldown at deploy time. Unused code is
 * tree-shaken. `effect`, alchemy, and `@distilled.cloud` are marked
 * pure so unused parts prune more aggressively. Your app is not
 * marked pure.
 *
 * **Example:** Mark additional packages as pure
 * Only list packages with no top-level side effects.
 * ```typescript
 * {
 *   main: "./src/worker.ts",
 *   build: {
 *     pure: { packages: ["my-lib", "@my-scope/*"] },
 *   },
 * }
 * ```
 *
 * **Example:** Replace Node modules with Worker-compatible stubs
 * Use Rolldown's `build.input.resolve.alias` for module replacements.
 * Aliases apply to imports and static `require()` calls before Node
 * compatibility shims. Use absolute paths for file replacements.
 * Keep bundling enabled: `bundle: false` uploads files unchanged and
 * does not apply aliases. Alternatively, apply aliases in your external
 * build before uploading its output with `bundle: false`.
 * ```typescript
 * import * as Path from "effect/Path";
 *
 * const path = yield* Path.Path;
 * const stub = yield* path.fromFileUrl(
 *   new URL("./.mastra/output/module-stub.mjs", import.meta.url),
 * );
 * const worker = yield* Cloudflare.Worker("Worker", {
 *   main: "./.mastra/output/index.mjs",
 *   compatibility: {
 *     date: "2025-04-01",
 *     flags: ["nodejs_compat", "nodejs_compat_populate_process_env"],
 *   },
 *   build: {
 *     input: { resolve: { alias: { module: stub, "node:module": stub } } },
 *   },
 * });
 * ```
 *
 * **Example:** Turn it off
 * ```typescript
 * {
 *   main: "./src/worker.ts",
 *   build: { pure: false },
 * }
 * ```
 *
 * ### URLs & Domains
 * Every URL that serves the Worker is collected in `worker.urls`, most
 * significant first, and `worker.url` is always `urls[0]`. The ranking:
 * the canonical custom domain (`domain.name`), then aliases in declared
 * order, then the stable `workers.dev` URL, then version preview URLs.
 * Under `alchemy dev`, `urls` is the local dev server's
 * `[localhost, ...LAN]` addresses instead. Redirect hostnames never
 * appear in `urls` — they serve no content.
 *
 * The `workersDev` prop controls the `workers.dev` surface (`true` by
 * default = stable URL + version previews; `false` = neither; object form
 * toggles independently), and the `domain` prop attaches custom domains —
 * DNS records and edge certificates are managed automatically.
 *
 * **Example:** Custom domain with aliases and redirects
 * ```typescript
 * const worker = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   domain: {
 *     name: "example.com",
 *     zoneId: "<YOUR_ZONE_ID>",
 *     aliases: ["www.example.com"],
 *     redirects: ["old.example.com"], // 301 → https://example.com
 *   },
 * });
 * // worker.url  === "https://example.com"
 * // worker.urls === ["https://example.com", "https://www.example.com",
 * //                  "https://<name>.<account>.workers.dev"]
 * ```
 *
 * **Example:** workers.dev toggles
 * ```typescript
 * // No workers.dev URLs at all:
 * { main: "./src/api.ts", workersDev: false, domain: "api.example.com" }
 *
 * // Previews only — each deploy's version preview URL becomes worker.url:
 * { main: "./src/api.ts", workersDev: { enabled: false, previewsEnabled: true } }
 * ```
 *
 * **Example:** All URLs as a CORS allow-list
 * ```typescript
 * const site = yield* Cloudflare.Worker("Site", {
 *   main: "./src/site.ts",
 *   domain: { name: "example.com", aliases: ["www.example.com"] },
 * });
 * const api = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   env: { ALLOWED_ORIGINS: site.urls },
 * });
 * ```
 *
 * **Example:** Route 53 domain through Cloudflare for SaaS
 * ```typescript
 * // Once per SaaS zone (a Cloudflare zone with Cloudflare for SaaS
 * // enabled): an originless proxied record as the fallback origin.
 * const origin = yield* Cloudflare.DNS.Record("SaasOrigin", {
 *   zoneId: "<SAAS_ZONE_ID>",
 *   name: "customers.my-saas.com",
 *   type: "AAAA",
 *   content: "100::",
 *   proxied: true,
 * });
 * const fallback = yield* Cloudflare.CustomHostname.FallbackOrigin(
 *   "SaasFallback",
 *   { zoneId: "<SAAS_ZONE_ID>", origin: origin.name },
 * );
 *
 * // app.example.com's DNS lives in Route 53: Route 53 gets the
 * // verification TXT records and a CNAME to the fallback origin, and the
 * // Worker serves `app.example.com/*` on the SaaS zone.
 * const worker = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   domain: {
 *     name: "app.example.com",
 *     zoneId: "<SAAS_ZONE_ID>",
 *     cnameTarget: fallback.origin,
 *     dns: AWS.Route53.Adapter({ hostedZoneId: "Z1234567890" }),
 *   },
 * });
 * ```
 *
 * ### Worker Previews
 * The `preview` prop maps Cloudflare's
 * [Worker Previews](https://developers.cloudflare.com/workers/previews/) —
 * a named copy of a Worker with its own URL, variables, secrets, bindings,
 * and isolated same-Worker Durable Object state. Use it for branch and
 * pull-request testing. Distinct from {@link version}: a version is an
 * immutable upload onto the parent script (gradual rollouts, canaries);
 * a Preview does not take production traffic.
 *
 * A Preview Worker's `url` is its stable Preview URL
 * (`<name>-<parent>.<subdomain>.workers.dev`, or
 * `<name>.<domain>` when the parent has `domain.previews`). The name
 * defaults to the stack stage (override with `preview.name`). Destroying
 * the Preview Worker deletes the Preview; the parent is untouched.
 *
 * **Example:** PR preview of another stage's Worker
 * ```typescript
 * const parent = yield* Cloudflare.Worker.ref("Api", { stage: "prod" });
 * const preview = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   preview: { of: parent, message: `PR #${process.env.PR_NUMBER}` },
 * });
 * // preview.url -> https://<stage>-<name>.<subdomain>.workers.dev
 * ```
 *
 * **Example:** Custom-domain Preview URLs
 * ```typescript
 * // On the production Worker:
 * yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   domain: { name: "app.example.com", previews: true },
 * });
 * // A Preview of that Worker is then at https://<preview-name>.app.example.com
 * ```
 *
 * ### Versions & Gradual Deployments
 * The `version` prop maps Cloudflare's
 * [versions and gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/)
 * onto Alchemy stages. A Worker with `version.parent` set uploads an
 * immutable *version* to the parent Worker's script instead of creating its
 * own — give it `traffic` to run it as a canary, or use `version.traffic`
 * on a normal Worker to roll out its own deploys gradually. For branch
 * and pull-request testing, use {@link preview} instead.
 *
 * A version worker's `url` is its *aliased* preview URL
 * (`<alias>-<name>.<subdomain>.workers.dev`) — the alias is derived from
 * the stack, stage, and logical id (override with `version.alias`), so the
 * URL is stable across deploys and always points at the latest uploaded
 * version. The per-version URL (`<version-prefix>-...`) is also returned
 * in `domains`. Because the aliased URL is known before the version
 * exists, `Worker.URL` works on version workers and resolves to it.
 *
 * A version carries code, static assets, bindings, and compatibility
 * settings. Script-level settings (routes, domains, crons, tags,
 * observability, …) belong to the parent and are rejected on version workers,
 * as are locally-hosted Durable Object or Workflow classes. Preview URLs
 * require the parent's workers.dev subdomain to be enabled (the default).
 *
 * **Example:** Upload a version without routing traffic
 * ```typescript
 * // Inspect this upload at its Version URL before a gradual rollout.
 * // For branch/PR testing, use `preview.of` instead.
 * yield* Cloudflare.Worker("MyWorker", {
 *   main: "./src/worker.ts",
 *   version: { traffic: 0, tag: process.env.GITHUB_SHA },
 * });
 * ```
 *
 * **Example:** Canary: send 10% of the parent's traffic to a version
 * ```typescript
 * const parent = yield* Cloudflare.Worker.ref("MyWorker", { stage: "prod" });
 * yield* Cloudflare.Worker("MyWorker", {
 *   main: "./src/worker.ts",
 *   version: { parent, traffic: 10 },
 * });
 * ```
 *
 * **Example:** Gradual rollout of a Worker's own deploy
 * ```typescript
 * // The new version takes 25% of traffic; the previously-live version
 * // keeps 75%. Bump traffic (or remove the prop) and re-deploy to promote.
 * yield* Cloudflare.Worker("MyWorker", {
 *   main: "./src/worker.ts",
 *   version: { traffic: 25 },
 * });
 * ```
 *
 * **Example:** Keep users on one version during the rollout
 * ```typescript
 * // Percentages route each request independently; affinity pins users by
 * // filling the Cloudflare-Workers-Version-Key header on zone traffic —
 * // here from the session cookie, falling back to the client IP. Requires
 * // a `domain` or `routes` (with `parent`, the parent's).
 * yield* Cloudflare.Worker("MyWorker", {
 *   main: "./src/worker.ts",
 *   domain: "api.example.com",
 *   version: {
 *     traffic: 25,
 *     affinity: { cookie: "session_id", ip: true },
 *   },
 * });
 * ```
 *
 * ### The Worker's own URL
 * `Worker.URL` injects the URL a Worker is served at as a binding on that
 * same Worker — the first custom `domain` if one is configured, otherwise
 * its `workers.dev` URL, always equal to the resource's `url` attribute.
 * Under `alchemy dev` it resolves to the local dev server's URL.
 *
 * **Example:** Read the Worker's own URL inside a handler
 * ```typescript
 * Cloudflare.Worker(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     // Attaches the binding and returns a deferred accessor.
 *     const url = yield* Cloudflare.Worker.URL;
 *
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const publicUrl = yield* url;
 *         return yield* HttpServerResponse.json({ url: publicUrl });
 *       }),
 *     };
 *   }),
 * );
 * ```
 *
 * **Example:** Inject the URL into an async Worker's env
 * `InferEnv` types the entry as `string`. A `VITE_`-prefixed key on a
 * vite-built Worker is additionally inlined into the client bundle as
 * `import.meta.env.VITE_PUBLIC_URL` at build time.
 * ```typescript
 * export const Worker = Cloudflare.Worker("Worker", {
 *   main: "./src/worker.ts",
 *   env: { PUBLIC_URL: Cloudflare.Worker.URL },
 * });
 *
 * export type WorkerEnv = Cloudflare.InferEnv<typeof Worker>;
 * //   { PUBLIC_URL: string }
 * ```
 *
 * ### Observability
 * Cloudflare Workers Observability is on by default — `logs.enabled` and
 * `logs.invocationLogs` are turned on if you don't pass an `observability`
 * prop. Pass the prop yourself to tune sampling, enable persistence, or
 * turn on the new `traces` channel (the same toggle the dashboard's
 * Observability tab writes).
 *
 * Effect-native Workers should prefer `Cloudflare.Telemetry()` over
 * setting `observability.traces` by hand: providing the Layer enables
 * traces on this Worker and mirrors `Effect.withSpan` into the Cloudflare
 * waterfall. Pin `compatibility: { date: "2026-08-25" }` (or later) until
 * the global default date is raised past 2026-07-28.
 *
 * Field names match the Cloudflare API (camelCased): `headSamplingRate`,
 * `invocationLogs`, etc.
 *
 * **Example:** Enabling logs and traces
 * ```typescript
 * {
 *   main: import.meta.url,
 *   observability: {
 *     enabled: true,
 *     headSamplingRate: 1,
 *     logs: {
 *       enabled: true,
 *       invocationLogs: true,
 *       headSamplingRate: 1,
 *       persist: true,
 *     },
 *     traces: {
 *       enabled: true,
 *       headSamplingRate: 1,
 *       persist: true,
 *     },
 *   },
 * }
 * ```
 *
 * **Example:** Enabling Workers Issues
 * ```typescript
 * const worker = yield* Cloudflare.Worker("Api", {
 *   main: "./src/worker.ts",
 *   observability: {
 *     issues: { enabled: true },
 *   },
 * });
 * ```
 *
 * Workers Issues groups recurring failures in the Cloudflare dashboard.
 * Alchemy includes the flag in upload metadata and reconciles it through
 * script settings after a full deployment so it survives redeploys. Set
 * `issues.enabled` to `false` or remove `issues` to disable detection.
 * Configure logs and traces alongside `issues` when you need those channels.
 * Version-only uploads and gradual rollouts retain the parent's settings.
 *
 * ### Tail Workers
 * A [Tail Worker](https://developers.cloudflare.com/workers/observability/logs/tail-workers/)
 * receives execution traces (console logs, exceptions, event metadata) from
 * other Workers. List it in a producer's `tailConsumers` and export a
 * `tail()` handler from the consumer; Cloudflare delivers each invocation's
 * trace events to every listed consumer after the invocation completes.
 *
 * **Example:** Sending a Worker's traces to a Tail Worker
 * ```typescript
 * const tailWorker = yield* Cloudflare.Worker("TailWorker", {
 *   // exports: export default { async tail(events, env, ctx) { ... } }
 *   main: "./src/tail.ts",
 * });
 *
 * const api = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   tailConsumers: [tailWorker],
 * });
 * ```
 *
 * A *streaming* Tail Worker receives the same invocation's events live,
 * while the producer is still executing: list it in
 * `streamingTailConsumers` and export a `tailStream()` handler that is
 * invoked with the invocation's `onset` event and returns a handler for
 * every subsequent event of the session, ending with the terminal
 * `outcome`.
 *
 * **Example:** Streaming a Worker's events to a streaming Tail Worker
 * ```typescript
 * const streamTailWorker = yield* Cloudflare.Worker("StreamTailWorker", {
 *   // exports: export default {
 *   //   tailStream(onset, env, ctx) {
 *   //     return (event) => { ... }; // log, spanOpen, ..., outcome
 *   //   },
 *   // }
 *   main: "./src/stream-tail.ts",
 * });
 *
 * const api = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   streamingTailConsumers: [streamTailWorker],
 * });
 * ```
 *
 * ### Workers Cache
 * Workers Cache puts a regionally tiered cache in front of the Worker —
 * cache hits are served from the edge without invoking the Worker (and
 * without billing CPU time). In an Effect-native Worker, enable it by
 * yielding `Cloudflare.cache()` in the Construction phase, which also returns the
 * runtime purge client; async Workers use the `cache` prop instead. Control
 * what gets cached from your handlers via standard response headers:
 * `Cache-Control` (including `stale-while-revalidate`), `Cache-Tag` for
 * tag-based purging, and `Vary` for content negotiation.
 *
 * The cache is scoped to a single Worker version by default, so every
 * deploy starts cold. Set `crossVersionCache: true` to share cached
 * responses across versions.
 *
 * **Example:** Enabling and purging the cache in an Effect Worker
 * ```typescript
 * Effect.gen(function* () {
 *   // Construction: enable Workers Cache on this Worker
 *   const { purge } = yield* Cloudflare.cache({ crossVersionCache: true });
 *
 *   return {
 *     fetch: Effect.gen(function* () {
 *       const request = yield* HttpServerRequest;
 *       if (request.url.startsWith("/invalidate")) {
 *         yield* purge({ tags: ["products"] });
 *         return HttpServerResponse.text("purged");
 *       }
 *       return HttpServerResponse.text("hello", {
 *         headers: {
 *           "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
 *           "Cache-Tag": "products,product:123",
 *         },
 *       });
 *     }),
 *   };
 * })
 * ```
 *
 * **Example:** Enabling Workers Cache on an async Worker
 * ```typescript
 * {
 *   main: "./src/worker.ts",
 *   cache: {
 *     enabled: true,
 *     crossVersionCache: true,
 *   },
 * }
 * ```
 *
 * **Example:** Caching one entrypoint behind an uncached gateway
 * ```typescript
 * // alchemy.run.ts
 * const api = yield* Cloudflare.Worker("Api", {
 *   main: "./src/worker.ts",
 *   entrypoints: {
 *     default: { cache: { enabled: false } },
 *     Public: { cache: { enabled: true } },
 *   },
 * });
 * ```
 *
 * ```typescript
 * // src/worker.ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 *
 * export class Public extends WorkerEntrypoint {
 *   async fetch() {
 *     return new Response("hello", {
 *       headers: { "Cache-Control": "public, max-age=300" },
 *     });
 *   }
 * }
 *
 * export default {
 *   // the gateway runs on every request, then forwards to the cached entrypoint
 *   async fetch(request: Request, env: unknown, ctx: ExecutionContext) {
 *     if (!request.headers.get("authorization")) {
 *       return new Response("unauthorized", { status: 401 });
 *     }
 *     return ctx.exports.Public.fetch(request);
 *   },
 * };
 * ```
 *
 * ### TCP Connections
 * Return a `connect` handler to accept raw TCP connections: from a
 * Spectrum application whose origin is the Worker (`trafficType:
 * "worker"`), or from another Worker's `connect()` over a service binding.
 * The handler gets an Effect `Socket` (`socket.raw` is the native one) and
 * the connection stays open until its Effect settles. See
 * [Accept TCP connections](/cloudflare/compute/tcp).
 *
 * **Example:** Echo every line back in capitals
 * ```typescript
 * const decoder = new TextDecoder();
 *
 * export default class Echo extends Cloudflare.Worker<Echo>()(
 *   "Echo",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     return {
 *       connect: (socket) =>
 *         Effect.gen(function* () {
 *           const { pull } = yield* socket.reader;
 *           const writer = yield* socket.writer;
 *           while (true) {
 *             for (const chunk of yield* pull) {
 *               const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
 *               yield* writer.write(text.toUpperCase());
 *             }
 *           }
 *         }).pipe(Effect.catch(() => Effect.void)),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * **Example:** Serve it on a public port with Spectrum
 * ```typescript
 * const echo = yield* Echo;
 * yield* Cloudflare.Spectrum.Application("EchoTcp", {
 *   zoneId: zone.zoneId,
 *   dns: { type: "CNAME", name: "tcp.example.com" },
 *   protocol: "tcp/9000",
 *   trafficType: "worker",
 *   originWorkerId: echo.workerId,
 * });
 * ```
 *
 * ### Background Work & Scopes
 * Each incoming event (fetch, RPC call, scheduled run) gets its own Effect
 * `Scope`. When the handler finishes, the bridge closes that scope and
 * registers the close promise with workerd's `ctx.waitUntil` — so
 * finalizers added with `Effect.addFinalizer` inside a handler run *after*
 * the response is sent, without blocking it, and the Worker stays alive
 * until they settle. A streamed response body or RPC result keeps the
 * scope open until it has been sent.
 *
 * For ad-hoc background work, `Cloudflare.waitUntil(effect)` forks an
 * Effect with the caller's full context and keeps the invocation alive
 * until it settles. The event's scope stays open until then too, so the
 * work can use what the handler acquired on it, and its spans and logs are
 * exported with the event's. What the work acquires itself is released when
 * it finishes. It is `RuntimeContext`-colored, so it can only run inside a
 * handler.
 *
 * The constructor is evaluated once per isolate: the bridge builds the
 * Worker's layer stack on the first event and every later event reuses the
 * built services. Resolve services, bind resources, build handlers there —
 * one-shot I/O that caches a plain value (e.g. fetching a secret for a
 * client) is fine, but nothing disposable: the build scope is never closed
 * (workerd has no isolate-teardown hook), so a finalizer added in the
 * constructor never runs, and I/O-backed objects (sockets, response bodies) are
 * pinned to the request that created them. Anything that needs cleanup
 * belongs in a handler, where `Effect.addFinalizer` attaches to the
 * per-event scope.
 *
 * **Example:** Post-response cleanup with a scope finalizer
 * ```typescript
 * return {
 *   fetch: Effect.gen(function* () {
 *     // runs after this response is sent, kept alive by waitUntil
 *     yield* Effect.addFinalizer(() => flushMetrics().pipe(Effect.ignore));
 *     return HttpServerResponse.text("ok");
 *   }),
 * };
 * ```
 *
 * **Example:** Background work with waitUntil
 * ```typescript
 * return {
 *   fetch: Effect.gen(function* () {
 *     // respond now; the audit write completes in the background
 *     yield* Cloudflare.waitUntil(writeAuditLog(event));
 *     return HttpServerResponse.text("accepted", { status: 202 });
 *   }),
 * };
 * ```
 *
 * ### Self Entrypoints & ctx.props
 * `WorkerExecutionContext.props` reads the `ctx.props` the caller attached
 * to its service binding or stub — an empty object for an external request.
 * `ctx.exports.default({ props })` mints a stub to this Worker's own handlers
 * that delivers those props (`ctx.exports.Name(...)` for a named entrypoint),
 * as workerd's `ctx.exports` does; a Durable Object mints the same stub from
 * `DurableObjectState.exports`. The
 * stub is a `Cloudflare.Fetcher`, so it plugs into APIs that route traffic to
 * a Worker entrypoint, and its `raw` is the native `Fetcher`.
 *
 * **Example:** Read ctx.props in a handler
 * ```typescript
 * // Construction
 * const ctx = yield* Cloudflare.WorkerExecutionContext;
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const { tenant } = yield* ctx.props;
 *     return HttpServerResponse.text(`tenant: ${String(tenant ?? "none")}`);
 *   }),
 * };
 * ```
 *
 * **Example:** Route a container's egress into this Worker with props
 * ```typescript
 * export default class Agent extends Cloudflare.DurableObject<Agent>()(
 *   "Agents",
 *   Effect.gen(function* () {
 *     const ctx = yield* Cloudflare.DurableObjectState;
 *     const sandbox = yield* Sandbox;
 *
 *     return Effect.gen(function* () {
 *       return {
 *         run: (tenant: string) =>
 *           Effect.gen(function* () {
 *             yield* sandbox.start();
 *             // the Worker's fetch handler sees ctx.props = { tenant }
 *             const egress = yield* ctx.exports.default({ props: { tenant } });
 *             yield* sandbox.interceptOutboundHttps("api.example.com", egress);
 *           }),
 *       };
 *     });
 *   }),
 * ) {}
 * ```
 *
 * ### Cross-Stack References
 * `Cloudflare.Worker.ref` references a Worker that another stack or stage
 * deploys. Pass the Worker's declaration instead of its logical id to keep
 * its type, so a service binding to it stays typed. Only the declaration's
 * logical id is read; the referencing stack does not deploy it.
 *
 * **Example:** Bind a Worker owned by another stack
 * ```typescript
 * // Construction
 * const greeter = yield* Cloudflare.Workers.bindWorker(
 *   Cloudflare.Worker.ref(Greeter, { stack: "Greeter" }),
 * );
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     return HttpServerResponse.text(yield* greeter.greet("world"));
 *   }),
 * };
 * ```
 *
 * ### Looking up an existing Worker
 * `Cloudflare.Worker.lookup` finds a Worker that Alchemy doesn't manage
 * (deployed with Wrangler, from the dashboard, or by another pipeline) by
 * its script name. Bind it like a declared Worker; the deploy fails if no
 * Worker has that name, and Alchemy never updates or deletes it.
 *
 * **Example:** Bind a Worker deployed outside Alchemy
 * ```typescript
 * const worker = yield* Cloudflare.Worker("Api", {
 *   main: "./src/api.ts",
 *   env: {
 *     AUTH: Cloudflare.Worker.lookup({ name: "auth-service" }),
 *     ADMIN: Cloudflare.WorkerEntrypoint(
 *       Cloudflare.Worker.lookup({ name: "auth-service" }),
 *       "Admin",
 *     ),
 *   },
 * });
 * ```
 *
 * ### R2 Bucket
 * Bind an R2 bucket in the Construction phase with `Cloudflare.R2.ReadWriteBucket`.
 * The returned handle exposes `get`, `put`, `delete`, and `list`
 * methods you can call in your runtime handlers.
 *
 * **Example:** Binding and using R2
 * ```typescript
 * // Construction
 * const bucket = yield* Cloudflare.R2.ReadWriteBucket(MyBucket);
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const request = yield* HttpServerRequest;
 *     const key = request.url.split("/").pop()!;
 *
 *     if (request.method === "GET") {
 *       const object = yield* bucket.get(key);
 *       return object
 *         ? HttpServerResponse.text(yield* object.text())
 *         : HttpServerResponse.empty({ status: 404 });
 *     }
 *
 *     yield* bucket.put(key, request.stream);
 *     return HttpServerResponse.empty({ status: 201 });
 *   }),
 * };
 * ```
 *
 * ### KV Namespace
 * Bind a KV namespace with `Cloudflare.KV.ReadWriteNamespace`. KV provides
 * eventually-consistent, low-latency key-value reads replicated
 * globally across Cloudflare's edge.
 *
 * **Example:** Binding and using KV
 * ```typescript
 * // Construction
 * const kv = yield* Cloudflare.KV.ReadWriteNamespace(MyKV);
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const value = yield* kv.get("my-key");
 *     return HttpServerResponse.text(value ?? "not found");
 *   }),
 * };
 * ```
 *
 * ### D1 Database
 * Bind a D1 database with `Cloudflare.D1.QueryDatabase`. D1 is a
 * serverless SQLite database — use `prepare` to build parameterized
 * queries and `all`, `first`, or `run` to execute them.
 *
 * **Example:** Binding and querying D1
 * ```typescript
 * // Construction
 * const db = yield* Cloudflare.D1.QueryDatabase(MyDatabase);
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const results = yield* db
 *       .prepare("SELECT * FROM users WHERE id = ?")
 *       .bind(userId)
 *       .all();
 *     return yield* HttpServerResponse.json(results);
 *   }),
 * };
 * ```
 *
 * ### Durable Objects
 * Yield a `DurableObject` class in the Construction phase to get a
 * namespace handle. Call `getByName` or `getById` to get a typed RPC
 * stub, then call its methods from your runtime handlers.
 *
 * `RemovalPolicy.protect()` on the Worker also refuses deletion of inline
 * Durable Object classes during a normal in-place update. To delete a class
 * on purpose, drop `protect()` in the same deploy. `renamedFrom` preserves
 * existing data when renaming a class and remains allowed while protected.
 *
 * **Example:** Using a Durable Object
 * ```typescript
 * // Construction
 * const counters = yield* Counter;
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const counter = counters.getByName("user-123");
 *     const value = yield* counter.increment();
 *     return HttpServerResponse.text(String(value));
 *   }),
 * };
 * ```
 *
 * By default a deploy lets an active Durable Object keep running its
 * current code for up to 5 minutes while it waits to hibernate.
 * `codeUpdateStrategy` changes how long, or applies the new code at once.
 * See [Code updates](/cloudflare/compute/code-updates).
 *
 * **Example:** Shorter deferral for Durable Object code updates
 * ```typescript
 * {
 *   main: import.meta.url,
 *   codeUpdateStrategy: { mode: "deferred", maxDelay: "1 minute" },
 * }
 * ```
 *
 * **Example:** Apply Durable Object code updates immediately
 * ```typescript
 * {
 *   main: import.meta.url,
 *   codeUpdateStrategy: { mode: "immediate" },
 * }
 * ```
 *
 * ### Containers
 * Containers run long-lived processes alongside Durable Objects.
 * `yield* Sandbox` binds the container to the DO and returns its handle
 * without starting it. Call `start()` (a no-op once running) before using
 * its typed methods or `getTcpPort`.
 *
 * **Example:** Running a Container from a Durable Object
 * ```typescript
 * export default class Agent extends Cloudflare.DurableObject<Agent>()(
 *   "Agents",
 *   Effect.gen(function* () {
 *     const sandbox = yield* Sandbox;
 *
 *     return Effect.gen(function* () {
 *       const start = sandbox.start({ enableInternet: true });
 *       return {
 *         shell: (cmd: string) => start.pipe(Effect.andThen(sandbox.shell(cmd))),
 *         health: () =>
 *           Effect.gen(function* () {
 *             yield* start;
 *             const { fetch } = yield* sandbox.getTcpPort(3000);
 *             const res = yield* fetch(
 *               HttpClientRequest.get("http://container/health"),
 *             );
 *             return yield* res.text;
 *           }),
 *       };
 *     });
 *   }),
 * ) {}
 * ```
 *
 * ### Dynamic Workers
 * `WorkerLoader` lets you spin up ephemeral Workers at runtime
 * from inline JavaScript modules. This is useful for sandboxing
 * user-provided code or running untrusted scripts in isolation.
 *
 * **Example:** Loading a dynamic Worker
 * ```typescript
 * // Construction
 * const loader = yield* Cloudflare.WorkerLoader("Loader");
 *
 * return {
 *   fetch: Effect.gen(function* () {
 *     const worker = yield* loader.load({
 *       compatibilityDate: "2026-08-31",
 *       mainModule: "worker.js",
 *       modules: {
 *         "worker.js": `export default {
 *           async fetch(req) { return new Response("sandboxed"); }
 *         }`,
 *       },
 *     });
 *
 *     const res = yield* worker.fetch(
 *       HttpClientRequest.get("https://worker/"),
 *     );
 *     return HttpServerResponse.fromClientResponse(res);
 *   }),
 * };
 * ```
 *
 * @resource
 * @product Workers
 * @category Workers & Compute
 */
export const Worker: ResourceClassLike<Worker> & {
  /**
   * Reference a Worker by its logical id, in the current stack/stage by
   * default or in another via `options`. Another Worker this program
   * declares in the same stack and stage is bound to that declaration (no
   * earlier deploy needed), so a ref breaks a cycle between two Workers that
   * bind each other; any other ref, including one to the Worker itself,
   * reads the deployed Worker from state. Pass
   * the Worker's declaration instead of its logical id to keep its type,
   * including its RPC methods, for service bindings from another stack.
   */
  ref: WorkerRef;
  /**
   * Reference a Worker deployed outside this stack (Wrangler, the dashboard,
   * another pipeline) by its script name, without managing it. Resolves
   * during plan/deploy and fails the deploy when no such Worker exists.
   */
  lookup(props: PropsInput<WorkerLookup>): Worker;
} & Effect.Effect<Worker & WorkerRuntimeContext & RuntimeContext, never, Worker> & {
    <Self, Shape extends WorkerShape, Deps = never>(): {
      <const Id extends string>(
        id: Id,
      ): Effect.Effect<
        Worker & Rpc<Self> & Dependencies<Deps>,
        never,
        Self | Extract<Deps, Container.Application<any>> | Providers
      > &
        Named<Id> &
        PlatformIdentity<Id> & {
          new (_: never): MakeShape<Shape, WorkerShape> & Named<Id> & Tag<WorkerTypeId>;
          of(shape: Shape & WorkerShape): MakeShape<Shape, WorkerShape>;
          make<PropsReq = never, InitReq = never>(
            props:
              | InputProps<WorkerProps>
              | Effect.Effect<InputProps<WorkerProps>, ConfigError, PropsReq>,
            impl: Effect.Effect<Shape, ConfigError, InitReq>,
          ): Layer.Layer<
            Self,
            never,
            | Extract<Deps, Container.Application<any>>
            | Providers
            | Exclude<PropsReq | InitReq, Self | WorkerServices | Tag<WorkerTypeId>>
          >;
        };
    };
    <Self>(): {
      <
        const Id extends string,
        Shape extends WorkerShape,
        Req extends WorkerServices | Container.Application<any> | PlatformServices | Tag,
        PropsReq = never,
      >(
        id: Id,
        props:
          | InputProps<WorkerProps>
          | Effect.Effect<InputProps<WorkerProps>, ConfigError, PropsReq>,
        impl: Effect.Effect<Shape, ConfigError, Req>,
      ): Effect.Effect<
        Worker & Rpc<Self>,
        never,
        Extract<Req, Container.Application<any>> | Providers | PropsReq
      > &
        Named<Id> &
        PlatformIdentity<Id> & {
          new (): MakeShape<Shape, WorkerShape> & Named<Id> & Tag<WorkerTypeId>;
        };
      /**
       * Class form without an implementation — an external Worker (a plain
       * bundled `main`, a raw `script`, or an assets-only Worker with no
       * script at all):
       *
       * ```typescript
       * export class Site extends Cloudflare.Worker<Site>()("Site", {
       *   assets: { directory: "./public" },
       * }) {}
       * ```
       */
      <
        const Id extends string,
        const Bindings extends WorkerBindingProps = {},
        const Assets extends WorkerAssetsConfig | undefined = undefined,
        Req = never,
      >(
        id: Id,
        props:
          | InputProps<WorkerProps<Bindings, Assets>>
          | Effect.Effect<InputProps<WorkerProps<Bindings, Assets>>, ConfigError, Req>,
      ): Effect.Effect<
        ExternalWorker<NormalizedBindings<Bindings, Assets>> & Rpc<{}>,
        never,
        Req | Providers
      > &
        Named<Id> &
        PlatformIdentity<Id> & {
          new (): Named<Id> &
            Tag<WorkerTypeId> & {
              /** @internal phantom */
              readonly "~alchemy/WorkerEnv": NormalizedBindings<Bindings, Assets>;
            };
        };
    };
    <
      const Bindings extends WorkerBindingProps = {},
      const Assets extends WorkerAssetsConfig | undefined = undefined,
      Req = never,
      const Id extends string = string,
    >(
      id: Id,
      props:
        | InputProps<WorkerProps<Bindings, Assets>>
        | Effect.Effect<InputProps<WorkerProps<Bindings, Assets>>, ConfigError, Req>,
    ): Effect.Effect<
      ExternalWorker<{
        [binding in keyof NormalizedBindings<Bindings, Assets>]: NormalizedBindings<
          Bindings,
          Assets
        >[binding];
      }> &
        Rpc<{}>,
      never,
      Req | Providers
    > &
      PlatformIdentity<Id>;
    <
      const Id extends string,
      Shape extends WorkerShape,
      Req extends WorkerServices | Container.Application<any> | PlatformServices,
    >(
      id: Id,
      props: InputProps<WorkerProps> | Effect.Effect<InputProps<WorkerProps>, ConfigError>,
      impl: Effect.Effect<Shape, ConfigError, Req>,
    ): Effect.Effect<
      Worker & Rpc<Shape>,
      never,
      Extract<Req, Container.Application<any>> | Providers
    > &
      Named<Id> &
      PlatformIdentity<Id>;
    /**
     * The Worker's own public URL, injected as a binding on that same Worker.
     * Declare it on `env` (`env: { VITE_PUBLIC_URL: Worker.URL }`) or
     * `yield*` it inside an Effect-native Worker to obtain a deferred
     * accessor. See {@link URLEffect}.
     */
    readonly URL: URLEffect;
  } = withDeclarationRef(
  Platform(
    WorkerTypeId,
    {
      // Binding wiring is deploy-time only and its imports reach the local
      // runtime, so load it on first use: a runtime bundle folds the guard and
      // never reads `WorkerAsyncBindings` (#3227). The lazy import also defers
      // its `isWorker` access until this module has initialized.
      // `props` is `undefined` for a bare tag whose `.make` Layer has not built yet.
      onCreate: (resource, props) =>
        globalThis.__ALCHEMY_RUNTIME__
          ? Effect.void
          : Effect.promise(() => import("./WorkerAsyncBindings.ts")).pipe(
              Effect.flatMap(({ bindWorkerAsyncBindings }) =>
                bindWorkerAsyncBindings(resource as Worker, props ?? {}),
              ),
            ),
      createRuntimeContext: (id) => makeWorkerRuntimeContext(id),
      // Drop a `null` main and normalize a path `main` relative to the cwd,
      // then let `domain.dns` naming a non-Cloudflare DNS host compose
      // Cloudflare for SaaS custom hostnames + records and rewrite `domain`
      // into routes.
      transformProps: (id, props) =>
        transformWorkerDomainProps(
          id,
          globalThis.__ALCHEMY_RUNTIME__ || props === undefined
            ? props
            : props.main === null
              ? { ...props, main: undefined }
              : typeof props.main === "string"
                ? { ...props, main: relativeWorkerMain(props.main, process.cwd()) }
                : props,
        ),
    },
    { URL },
  ),
);

/**
 * `main` as a path relative to `cwd` when it points inside `cwd`. State keeps
 * the Worker's props and `alchemy drift` rebuilds the bundle from them, so an
 * absolute `main` (such as `import.meta.url`) fails once the checkout that
 * deployed it moves or is removed. Paths outside `cwd` are kept as given.
 *
 * @internal exported for unit testing.
 */
export const relativeWorkerMain = (main: string, cwd: string): string => {
  const file = main.startsWith("file:")
    ? decodeURIComponent(new globalThis.URL(main).pathname)
    : main;
  return path.isAbsolute(file) && isPathWithin(cwd, file, cwd) ? path.relative(cwd, file) : main;
};
