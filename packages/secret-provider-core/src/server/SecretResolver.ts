// Reads secrets that settings point at through a configured secret provider. Each read, including
// a failed one, is held for the server's life so rebuilds never re-prompt an unlock; `invalidate`
// (the Settings refresh) and a `fresh` read are the only ways to read again.
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { SecretProviderDriver, SecretProviderDriverServices } from "./driver.ts";

export class SecretResolver extends Context.Service<
  SecretResolver,
  {
    /**
     * Values in input order; `undefined` marks a reference that could not be read. `fresh` asks the
     * provider again and returns what it answered, but an unreadable or empty answer does not
     * replace a value that is already held.
     */
    readonly read: (
      references: ReadonlyArray<SecretReference>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ReadonlyArray<string | undefined>>;
    /** Forgets the given references, or every reference, so the next read asks the provider again. */
    readonly invalidate: (references?: ReadonlyArray<SecretReference>) => Effect.Effect<void>;
    /** The name the user gave a secret provider, or its id when it has none or is gone. */
    readonly label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
    readonly readFailureHint?: (reference: SecretReference) => Effect.Effect<string | undefined>;
    /** First checks every reference. An interactive source or a failed read leaves the cache intact. */
    readonly refreshUnattended: (
      references: ReadonlyArray<SecretReference>,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>>;
  }
>()("@t3tools/secret-provider-core/server/SecretResolver") {}

const cacheKey = (reference: SecretReference) =>
  `${reference.provider}\u0000${reference.reference}`;

interface CachedSecret {
  // A provider whose config changed, such as another account, reads again.
  readonly config: string;
  readonly value: string | undefined;
}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

interface ReadablePlan {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly configKey: string;
}

export const make = Effect.fn("SecretResolver.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"]>;
}) {
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const driversByKind = new Map(
    options.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  const cache = new Map<string, CachedSecret>();
  const semaphore = yield* Semaphore.make(1);

  // Only a provider this build can read is cached; anything else fails fast and is checked again
  // on the next read.
  const planFor = (
    providers: ServerSettings["secretProviders"],
    reference: SecretReference,
  ): ReadablePlan | undefined => {
    const provider = providers[reference.provider];
    const entry = provider === undefined ? undefined : driversByKind.get(provider.kind);
    if (provider === undefined || entry === undefined) return undefined;
    const { driver, decodeConfig } = entry;
    if (!driver.definition.isReference(reference.reference)) return undefined;
    const config = decodeConfig(provider.config);
    return Option.isNone(config)
      ? undefined
      : { driver, config: config.value, configKey: JSON.stringify(config.value) };
  };

  const isCached = (reference: SecretReference, plan: ReadablePlan) =>
    cache.get(cacheKey(reference))?.config === plan.configKey;

  const answer = (
    references: ReadonlyArray<SecretReference>,
    plans: ReadonlyArray<ReadablePlan | undefined>,
  ) =>
    references.map((reference, index) => {
      const plan = plans[index];
      return plan !== undefined && isCached(reference, plan)
        ? cache.get(cacheKey(reference))?.value
        : undefined;
    });

  // Cache hits answer without the lock, so a read waiting on an unlock never stalls a cached one.
  const read: SecretResolver["Service"]["read"] = Effect.fn("SecretResolver.read")(function* (
    references,
    readOptions,
  ) {
    const fresh = readOptions?.fresh === true;
    const providers = yield* options.secretProviders;
    const plans = references.map((reference) => planFor(providers, reference));
    const isMissing = (reference: SecretReference, index: number) => {
      const plan = plans[index];
      return plan !== undefined && (fresh || !isCached(reference, plan));
    };
    if (!references.some(isMissing)) return answer(references, plans);

    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const wanted = new Map<
          string,
          {
            readonly plan: ReadablePlan;
            readonly byReference: Map<string, Array<SecretReference>>;
          }
        >();
        references.forEach((reference, index) => {
          const plan = plans[index];
          if (plan === undefined || !isMissing(reference, index)) return;
          const group = wanted.get(reference.provider) ?? { plan, byReference: new Map() };
          group.byReference.set(reference.reference, [
            ...(group.byReference.get(reference.reference) ?? []),
            reference,
          ]);
          wanted.set(reference.provider, group);
        });
        const answered = new Map<string, string | undefined>();
        for (const { plan, byReference } of wanted.values()) {
          const values = yield* plan.driver.read(plan.config, [...byReference.keys()]);
          [...byReference.values()].forEach((sameReference, index) => {
            const value = values[index];
            const readable = value !== undefined && value.trim() !== "";
            for (const reference of sameReference) {
              answered.set(cacheKey(reference), value);
              if (!fresh || readable || !isCached(reference, plan)) {
                cache.set(cacheKey(reference), { config: plan.configKey, value });
              }
            }
          });
        }
        return fresh
          ? references.map((reference) => answered.get(cacheKey(reference)))
          : answer(references, plans);
      }),
    );
  }, Effect.provideContext(context));

  const invalidate: SecretResolver["Service"]["invalidate"] = (references) =>
    semaphore.withPermits(1)(
      Effect.sync(() => {
        if (references === undefined) cache.clear();
        else for (const reference of references) cache.delete(cacheKey(reference));
      }),
    );

  const label: SecretResolver["Service"]["label"] = (provider) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers) =>
          (Object.hasOwn(providers, provider) ? providers[provider]?.label.trim() : undefined) ||
          provider,
      ),
    );

  const refreshUnattended: SecretResolver["Service"]["refreshUnattended"] = Effect.fn(
    "SecretResolver.refreshUnattended",
  )(function* (references) {
    if (references.length === 0) return Option.none();
    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const providers = yield* options.secretProviders;
        const groups = new Map<
          string,
          { plan: ReadablePlan; references: Array<SecretReference> }
        >();
        for (const reference of references) {
          const plan = planFor(providers, reference);
          if (plan?.driver.unattended?.(plan.config) !== true) return Option.none();
          const group = groups.get(reference.provider) ?? { plan, references: [] };
          group.references.push(reference);
          groups.set(reference.provider, group);
        }

        const refreshed = new Map<string, CachedSecret & { value: string }>();
        for (const { plan, references: selected } of groups.values()) {
          const unique = [...new Set(selected.map(({ reference }) => reference))];
          const values = yield* plan.driver.read(plan.config, unique);
          const byReference = new Map(unique.map((reference, index) => [reference, values[index]]));
          for (const reference of selected) {
            const value = byReference.get(reference.reference);
            if (value === undefined) return Option.none();
            refreshed.set(cacheKey(reference), { config: plan.configKey, value });
          }
        }
        for (const [key, secret] of refreshed) cache.set(key, secret);
        return Option.some(
          references.map((reference) => refreshed.get(cacheKey(reference))!.value),
        );
      }),
    );
  }, Effect.provideContext(context));

  const readFailureHint = (reference: SecretReference) =>
    options.secretProviders.pipe(
      Effect.map((providers) => {
        const plan = planFor(providers, reference);
        return plan?.driver.readFailureHint?.(plan.config);
      }),
    );

  return SecretResolver.of({ read, invalidate, label, readFailureHint, refreshUnattended });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretResolver, make(options));

export const failureDetails = Effect.fn("SecretResolver.failureDetails")(function* (
  resolver: SecretResolver["Service"],
  reference: SecretReference,
) {
  const provider = yield* resolver.label(reference.provider);
  const readFailureHint = resolver.readFailureHint
    ? yield* resolver.readFailureHint(reference)
    : undefined;
  return { provider, ...(readFailureHint ? { readFailureHint } : {}) };
});
