import type {
  EnvironmentId,
  HostPrerequisite,
  HostPrerequisiteKind,
  ProviderInstanceConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { isVendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

/** Tool names stay English in every language. */
export const HOST_PREREQUISITE_NAMES: Record<HostPrerequisiteKind, string> = {
  developerTools: "Xcode Command Line Tools",
  git: "Git",
  gitBash: "Git Bash",
  curl: "curl",
  npm: "npm",
};

export function isProviderReadyForPrompt(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status !== "unauthenticated"
  );
}

export function freeStartProvider(providers: ReadonlyArray<ServerProvider>): ServerProvider | null {
  return (
    providers.find(
      (provider) =>
        provider.driver === "opencode" &&
        provider.status !== "error" &&
        provider.auth.status !== "authenticated" &&
        (provider.installed || provider.setup?.canInstall === true),
    ) ?? null
  );
}

// A connected account can make any model paid. Only trust the anonymous catalog.
export function freeStartModel(provider: ServerProvider): string | null {
  if (
    provider.driver !== "opencode" ||
    provider.auth.type !== "opencode-free" ||
    provider.auth.status === "authenticated"
  )
    return null;
  const models = provider.models.filter((model) => !model.isCustom);
  return (models.find((model) => model.isDefault) ?? models[0])?.slug ?? null;
}

// OpenCode reports a warning when discovery succeeds with an empty catalog.
export function freeModelsUnavailable(provider: ServerProvider): boolean {
  return (
    (isProviderReadyForPrompt(provider) ||
      (provider.enabled &&
        provider.installed &&
        provider.status === "warning" &&
        provider.auth.type === "opencode-free")) &&
    freeStartModel(provider) === null
  );
}

export function installBlockedBy(
  provider: ServerProvider,
  missing: ReadonlyArray<HostPrerequisite>,
): HostPrerequisiteKind | null {
  if (provider.installed || !isVendorCliInstallDriver(provider.driver)) return null;
  return (
    missing.find(
      ({ kind }) => kind === "curl" || (kind === "npm" && provider.driver === "opencode"),
    )?.kind ?? null
  );
}

export function firstAgentOffer(
  providers: ReadonlyArray<ServerProvider>,
  missing: ReadonlyArray<HostPrerequisite>,
  canOpenThread: boolean,
) {
  const noAgentReady = !providers.some(
    (provider) =>
      isProviderReadyForPrompt(provider) &&
      (provider.auth.type !== "opencode-free" || freeStartModel(provider) !== null),
  );
  const candidate = noAgentReady && canOpenThread ? freeStartProvider(providers) : null;
  const free = candidate && !installBlockedBy(candidate, missing) ? candidate : null;
  return {
    noAgentReady,
    free,
    offerFree: free !== null && !freeModelsUnavailable(free),
    tools: missing.map(({ kind }) => HOST_PREREQUISITE_NAMES[kind]).join(", "),
  };
}

export function enabledProviderInstance(
  provider: ServerProvider,
  existing: ProviderInstanceConfig | undefined,
): ProviderInstanceConfig {
  return { ...(existing ?? { driver: provider.driver }), enabled: true };
}

/** Both mobile clients use the same setup and scratch project. Each opens its own draft. */
export function createFreeStartCommand<E>(
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms<never, E>>,
    | "mutateProviderInstance"
    | "startProviderInstall"
    | "providerInstallState"
    | "refreshProviders"
    | "providersValueAtom"
    | "settingsValueAtom"
  >,
  projects: Pick<ReturnType<typeof createProjectEnvironmentAtoms<never, E>>, "openScratch">,
  loadDrafts: () => Promise<void>,
) {
  return {
    label: "first-agent:start-free",
    run: Effect.fn("FirstAgent.startFree")(function* (
      registry: AtomRegistry.AtomRegistry,
      { environmentId, provider }: { environmentId: EnvironmentId; provider: ServerProvider },
    ) {
      const instanceId = provider.instanceId;
      const target = { environmentId, input: { instanceId } };
      if (!provider.enabled) {
        const existing = registry.get(server.settingsValueAtom(environmentId))?.providerInstances[
          instanceId
        ];
        yield* server.mutateProviderInstance.run(registry, {
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: enabledProviderInstance(provider, existing),
            },
          },
        });
      }
      if (!provider.installed) {
        const terminal = ["succeeded", "failed", "cancelled"];
        let install = yield* server.startProviderInstall.run(registry, target);
        if (install.operationId && !terminal.includes(install.phase)) {
          const stream = server.providerInstallState(target);
          const { operationId } = install;
          const finished = yield* AtomRegistry.toStream(registry, stream).pipe(
            Stream.map((result) => AsyncResult.getOrElse(result, () => null)),
            Stream.filter(
              (state) => state?.operationId === operationId && terminal.includes(state.phase),
            ),
            Stream.runHead,
          );
          install = Option.getOrNull(finished) ?? install;
        }
        if (install.phase !== "succeeded" && install.phase !== "idle") return null;
      }
      yield* server.refreshProviders.run(registry, target);
      const providers = server.providersValueAtom(environmentId);
      const ready = yield* AtomRegistry.toStream(registry, providers).pipe(
        Stream.map((list) => list?.find((item) => item.instanceId === instanceId)),
        Stream.filter(
          (item) =>
            item !== undefined && (isProviderReadyForPrompt(item) || freeModelsUnavailable(item)),
        ),
        Stream.runHead,
      );
      const agent = Option.getOrNull(ready);
      if (!agent || !freeStartModel(agent)) return null;
      yield* Effect.tryPromise({ try: loadDrafts, catch: () => "drafts-unavailable" as const });
      const project = yield* projects.openScratch.run(registry, { environmentId, input: {} });
      const current = registry.get(providers)?.find((item) => item.instanceId === instanceId);
      const model = current && isProviderReadyForPrompt(current) && freeStartModel(current);
      return model ? { project, modelSelection: { instanceId, model } } : null;
    }, Effect.timeout("2 minutes")),
  };
}
