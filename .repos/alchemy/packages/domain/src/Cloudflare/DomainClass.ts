import type { DurableObjectJurisdiction } from "@alchemy.run/cloudflare/Workers/DurableObject";
import type { RetiringClass } from "@alchemy.run/cloudflare/Workers/DurableObjectRetirement";
import {
  declareHostClass,
  type DurableObjectHostImpl,
  type DurableObjectHostNamespace,
  hostObjectState,
  type ObjectPlacement,
  onDurableObject,
} from "@alchemy.run/cloudflare/Workers/ObjectHost";
import { Worker as CloudflareWorker } from "@alchemy.run/cloudflare/Workers/Worker";
import { WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/WorkerRuntime";
import { Workflow, type WorkflowImpl } from "@alchemy.run/cloudflare/Workflows/Workflow";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Backfill from "../Backfill.ts";
import { type Stub as DomainStub } from "../DurableObjects.ts";
import type { Delivery } from "../Platform.ts";
import { MIGRATION_ROUTE, migration, migrationObject } from "./Migration.ts";
import { legacyObject, router } from "./Router.ts";
import { migrationWorkflowClass, workflowJurisdictionOf } from "./Version.ts";

/**
 * A Domain model's one Durable Object class on a Worker, named after the
 * model: `Billing.Domain`. Each object in it is named `definition/key`
 * (`Billing.AccountAggregate/a-1`) and runs that definition's code (see
 * `Router.ts`). A Worker declares one class per model however many
 * definitions it has, so removing a model deletes its class.
 *
 * `domainClass(random, "Billing", placement)` declares the class the first time a model
 * is provided on a Worker and hands back the same one after: its definitions
 * add their routes to it, and the deploy's migration reaches it (see
 * `Migration.ts`) while a Worker upgraded from an older layout still has
 * the old classes.
 */

export const domainClassName = (modelName: string) =>
  `${modelName}.Domain`.replace(/[^A-Za-z0-9_.]/g, "_");

export type Stub = DomainStub;
export type Namespace = DurableObjectHostNamespace;
export type ObjectImpl = DurableObjectHostImpl;
export const declare = declareHostClass;
export const objectState = hostObjectState;
export const onCloudflare = onDurableObject;

/**
 * A class a route's objects may still be on: its Domain version 0 class
 * (`Billing.AccountAggregate`), or the class it was before versions
 * (`AccountAggregate`), which keeps its name and is reached by a binding of
 * the model's own (`Billing.AccountAggregate.BeforeVersions`). Renaming it
 * would list it twice in the upload, and a Worker with many definitions would
 * pass Cloudflare's limit of 100 exports (#2976).
 */
export interface LegacyClass {
  readonly className: string;
  /** The binding the code reaches the class by. */
  readonly binding: string;
  /** From before Domain versions: that code listed none of its objects. */
  readonly beforeVersions?: boolean;
}

/** The objects of one route, in the shared class. */
export const routeView = (namespace: Namespace, route: string): Namespace => ({
  getByName: (key, options) => namespace.getByName(`${route}/${key}`, options),
  jurisdiction: (jurisdiction) => routeView(namespace.jurisdiction(jurisdiction), route),
});

export interface Classes {
  /** The model's class, `Billing.Domain`: its name and its binding. */
  readonly className: string;
  /** Every route the model hosts, and its implementation. */
  readonly routes: Map<string, ObjectImpl>;
  /** The binding of each route's old class, while the code still moves its objects. */
  readonly movers: Map<string, string>;
  /**
   * The old classes the model's class retires, listed on its export: the
   * Worker deploy moves their objects in, then deletes them. Each model lists
   * its own, so two that take over one class are both seen (see
   * `AmbiguousDomainLegacyData`).
   */
  readonly retiring: Array<RetiringClass>;
  readonly namespace: Namespace;
  /**
   * The jurisdiction the model's objects are kept in: a migration run's own
   * objects, which hold pages of object ids, are kept there too.
   */
  readonly jurisdiction: DurableObjectJurisdiction | undefined;
  /** The migration Workflow's name, as deployed. */
  readonly workflowName: unknown;
  readonly env: Record<string, any> | undefined;
  /** Where the migration run's job tokens come from. */
  readonly random: Random;
  /** How a migration run finds every object of the model: set once the model is built. */
  resolver?: Resolver;
}

/**
 * How a migration run finds every object of a model without Cloudflare's
 * object listing, which lags behind recent writes: the model's directory lists
 * every object, and each source's history names the consumer objects it
 * reached. Routes are class names in the model's class (`Billing.NotifyPolicy`).
 */
export interface Resolver {
  /** The model's class, in the model's jurisdiction. */
  readonly namespace: Namespace;
  /** The route of the model's directory nodes, `Billing.DomainDirectory`. */
  readonly directory: string;
  /**
   * The route of a directory entry's objects, and whether it is a source (an
   * aggregate or view, whose history names consumers); `undefined` for one
   * this code doesn't host.
   */
  readonly entry: (
    ref: Backfill.SourceRef,
  ) => { readonly route: string; readonly source: boolean } | undefined;
  /** A consumer's routes: its keys', and its run's (root, relays and scanners). */
  readonly consumer: (
    target: Delivery["target"],
  ) => { readonly keys: string; readonly run: string } | undefined;
  /** The routes of the streams a projection writes, keyed like the projection. */
  readonly streams: (projection: string) => ReadonlyArray<string>;
  /** The routes of every consumer's run, whose root records its history. */
  readonly runs: () => ReadonlyArray<string>;
  /** The name of a source instance's scanner in a consumer's run. */
  readonly scanner: (ref: Backfill.SourceRef) => string;
}

/** What makes job tokens: the platform's secure random source. */
export type Random = SecureRandom.SecureRandom["Service"];

/**
 * Each model's class, per evaluation of a Worker's construction. Keyed by the
 * evaluation's `RuntimeContext`, not the Worker: a stack that yields a Worker
 * twice evaluates it twice on the same resource, and each evaluation collects
 * the exports its bundle is built from, so each must declare the classes
 * again (#3856).
 */
const workers = new WeakMap<object, Map<string, Classes>>();

/**
 * The migration Workflows of each evaluation, by jurisdiction: one moves the
 * objects of every model kept there, and runs and stores its instances there.
 */
const migrationWorkflows = new WeakMap<object, Map<string, { readonly workflowName: unknown }>>();

/**
 * The class of `modelName` on the host Worker, declared on first use.
 * `placement.jurisdiction` is where the model's objects are kept.
 */
export const domainClass = Effect.fn(function* (
  random: Random,
  modelName: string,
  placement: Pick<ObjectPlacement, "jurisdiction"> = {},
) {
  const jurisdiction = placement.jurisdiction;
  const worker = yield* CloudflareWorker;
  // The Worker always runs its construction with one; the Worker is the
  // fallback for a caller that provides only the host.
  const host: object = Option.getOrElse(yield* Effect.serviceOption(RuntimeContext), () => worker);
  let models = workers.get(host);
  if (models === undefined) workers.set(host, (models = new Map()));
  let classes = models.get(modelName);
  if (classes === undefined) {
    const className = domainClassName(modelName);
    const routes = new Map<string, ObjectImpl>();
    const movers = new Map<string, string>();
    const retiring: Array<RetiringClass> = [];
    const namespace = yield* declare(
      className,
      {},
      router(routes, movers, () => classes!),
      { retiring },
    );
    let workflows = migrationWorkflows.get(host);
    if (workflows === undefined) migrationWorkflows.set(host, (workflows = new Map()));
    const workflowClass = migrationWorkflowClass(jurisdiction);
    let workflow = workflows.get(workflowClass);
    if (workflow === undefined) {
      workflow = (yield* Workflow(
        workflowClass,
        // Its params carry object ids, so its instances stay in the jurisdiction too.
        { jurisdiction: workflowJurisdictionOf(jurisdiction) },
        Effect.succeed(migration(jurisdiction)) as unknown as Effect.Effect<
          WorkflowImpl<any, any, unknown>
        >,
      )) as { readonly workflowName: unknown };
      workflows.set(workflowClass, workflow);
    }
    classes = {
      className,
      routes,
      movers,
      retiring,
      namespace,
      jurisdiction,
      workflowName: workflow.workflowName,
      // The Worker's bindings, at runtime: the old classes' among them.
      env: Option.getOrUndefined(yield* Effect.serviceOption(WorkerEnvironment)),
      random,
    };
    models.set(modelName, classes);
    // The migration run's root and relays: see `migration`.
    routes.set(MIGRATION_ROUTE, onCloudflare(migrationObject(classes)));
  }
  const shared = classes;
  return {
    /** The model's class, `Billing.Domain`. */
    className: shared.className,
    /** How a migration run finds the model's objects. */
    resolve: (resolver: Resolver) =>
      Effect.sync(() => {
        shared.resolver = resolver;
      }),
    /** The migration Workflow's name, as deployed: for the deploy's migration run. */
    workflowName: shared.workflowName,
    /**
     * Host `route`'s objects in the shared class. `legacy` lists the classes
     * they may still be on, declared too and running the same code, so a Worker
     * upgraded from one moves their storage over (see `Router.ts`). Each is
     * declared as retiring (`retiring` says how): it has no binding of its own,
     * and the deploy keeps it only while the Worker has it.
     */
    object: (
      route: string,
      impl: ObjectImpl,
      legacy: ReadonlyArray<LegacyClass> = [],
      retiring: ReadonlyArray<RetiringClass> = [],
    ) =>
      Effect.gen(function* () {
        shared.routes.set(route, impl);
        if (shared.movers.has(route)) return routeView(shared.namespace, route);
        // At deploy time every old class is declared, and the upload keeps the one
        // the Worker has while it still holds objects (see `Migration.ts`). At
        // runtime only a class the upload kept has a binding: declaring another
        // would fail.
        const kept = globalThis.__ALCHEMY_RUNTIME__
          ? legacy.filter(({ binding }) => shared.env?.[binding] !== undefined)
          : legacy;
        const mover = kept[0];
        if (mover === undefined) return routeView(shared.namespace, route);
        shared.movers.set(route, mover.binding);
        shared.retiring.push(...retiring);
        for (const old of kept)
          yield* declare(
            old.binding,
            old.binding === old.className ? {} : { className: old.className },
            legacyObject(shared, route, impl),
            // Bound by the Worker deploy, only while the Worker has it.
            { bind: false },
          );
        return routeView(shared.namespace, route);
      }),
    /** The model's class, unscoped: see `Resolver.namespace`. */
    namespace: shared.namespace,
    /** Every route this code hosts in the model's class. */
    routes: (): ReadonlyArray<string> => [...shared.routes.keys()],
    /** A route's objects, if this code hosts it. */
    bound: (route: string): Namespace | undefined =>
      shared.routes.has(route) ? routeView(shared.namespace, route) : undefined,
  };
});
