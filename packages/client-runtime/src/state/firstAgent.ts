import type {
  EnvironmentId,
  HostPrerequisite,
  HostPrerequisiteKind,
  ServerProvider,
} from "@t3tools/contracts";
import { parseSemver } from "@t3tools/shared/semver";
import { isVendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { turnOnProviderInput } from "../providerClients.ts";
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

function isProviderReadyForPrompt(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status !== "unauthenticated"
  );
}

export function freeStartProvider(
  providers: ReadonlyArray<ServerProvider>,
  attempt?: ServerProvider["instanceId"],
): ServerProvider | null {
  return (
    providers.find((provider) => {
      if (attempt && provider.instanceId !== attempt) return false;
      if (provider.driver !== "opencode" || provider.auth.status === "authenticated") return false;
      if (!provider.installed) return provider.setup?.canInstall === true;
      if (!attempt && provider.status === "error") return false;
      if (provider.enabled && (!attempt || provider.auth.type))
        return provider.auth.type === "opencode-free";
      return (parseSemver(provider.version ?? "")?.major ?? 0) >= 2;
    }) ?? null
  );
}

// A connected account can make any model paid. Only trust the anonymous catalog.
export function freeStartModel(provider: ServerProvider): string | null {
  if (
    provider.driver !== "opencode" ||
    !isProviderReadyForPrompt(provider) ||
    provider.auth.type !== "opencode-free" ||
    provider.auth.status === "authenticated"
  )
    return null;
  const models = provider.models.filter((model) => !model.isCustom);
  return (models.find((model) => model.isDefault) ?? models[0])?.slug ?? null;
}

// A ready catalog can outlive a timed-out account check. Only a known account
// type distinguishes OpenCode 1, a paid account, and an empty anonymous catalog.
export function freeModelsUnavailable(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    (provider.status === "ready" || provider.status === "warning") &&
    (provider.auth.status === "authenticated" ||
      provider.auth.type === "opencode" ||
      (provider.auth.type === "opencode-free" && freeStartModel(provider) === null))
  );
}

export function freeStartNeedsRefresh(provider: ServerProvider): boolean {
  return (
    provider.enabled && provider.installed && (provider.status === "error" || !provider.auth.type)
  );
}

export function freeStartChecked(provider: ServerProvider, previous: ServerProvider): boolean {
  // A failed account or model check ends this attempt, but can't answer a retry.
  if (freeStartNeedsRefresh(provider)) {
    return !previous.installed || provider.checkedAt !== previous.checkedAt;
  }
  return provider.enabled && provider.installed;
}

export function installBlockedBy(
  provider: ServerProvider,
  missing: ReadonlyArray<HostPrerequisite>,
): HostPrerequisiteKind | null {
  if (provider.installed || !isVendorCliInstallDriver(provider.driver)) return null;
  // OpenCode only probes the CLI once enabled.
  if (provider.driver === "opencode" && (!provider.enabled || provider.status === "warning"))
    return null;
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
  attempt?: ServerProvider["instanceId"],
) {
  const noAgentReady = !providers.some(
    (provider) =>
      isProviderReadyForPrompt(provider) &&
      (provider.auth.type !== "opencode-free" || freeStartModel(provider) !== null),
  );
  const candidate =
    canOpenThread && (noAgentReady || attempt) ? freeStartProvider(providers, attempt) : null;
  const free = candidate && !installBlockedBy(candidate, missing) ? candidate : null;
  return {
    noAgentReady,
    free,
    offerFree: free !== null && !freeModelsUnavailable(free),
    tools: missing.map(({ kind }) => HOST_PREREQUISITE_NAMES[kind]).join(", "),
  };
}

/** Both mobile clients use the same setup and scratch project. Each opens its own draft. */
export function createFreeStartCommand<E>(
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms<never, E>>,
    | "mutateProviderInstance"
    | "hostPrerequisites"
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
      const providers = server.providersValueAtom(environmentId);
      const instance = AtomRegistry.toStream(registry, providers).pipe(
        Stream.map((list) => list?.find((item) => item.instanceId === instanceId)),
        Stream.filter((item): item is ServerProvider => item !== undefined && item.enabled),
      );
      if (!provider.enabled) {
        const settings = registry.get(server.settingsValueAtom(environmentId));
        if (!settings) return null;
        yield* server.mutateProviderInstance.run(registry, {
          environmentId,
          input: turnOnProviderInput(provider, settings),
        });
      }
      // Disabled and still-checking snapshots report installed: false even for an existing CLI.
      yield* server.refreshProviders.run(registry, target);
      const checked = yield* instance.pipe(
        Stream.filter((item) => item.installed || item.status !== "warning"),
        Stream.runHead,
      );
      if (Option.isNone(checked)) return null;
      if (!checked.value.installed) {
        const tools = registry.get(server.hostPrerequisites({ environmentId, input: {} }));
        const missing = AsyncResult.getOrElse(tools, () => null)?.missing ?? [];
        if (!checked.value.setup?.canInstall || installBlockedBy(checked.value, missing))
          return null;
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
        yield* server.refreshProviders.run(registry, target);
      }
      const ready = yield* instance.pipe(
        Stream.filter((item) => freeStartChecked(item, provider)),
        Stream.runHead,
      );
      const agent = Option.getOrNull(ready);
      if (!agent || !freeStartModel(agent)) return null;
      yield* Effect.tryPromise({ try: loadDrafts, catch: () => "drafts-unavailable" as const });
      const project = yield* projects.openScratch.run(registry, { environmentId, input: {} });
      const current = registry.get(providers)?.find((item) => item.instanceId === instanceId);
      const model = current && freeStartModel(current);
      return model ? { project, modelSelection: { instanceId, model } } : null;
    }, Effect.timeout("2 minutes")),
  };
}
