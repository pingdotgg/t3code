import { showBootError } from "./lib/bootError";
import { reloadOnChunkLoadError } from "./lib/chunkReloadGuard";

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

async function readServingOriginProviderSelection(): Promise<unknown> {
  const response = await fetch(new URL("/federation/provider-plugins.json", window.location.href), {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(2_000),
  });
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("application/json")
  )
    return;
  return response.json();
}

async function prepareProviders() {
  const configured = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
  if (configured) {
    const { initializeFederatedProviderClients } = await import("./federation/providerClients");
    return initializeFederatedProviderClients(configured);
  }
  if (import.meta.env.VITE_HOSTED_APP_CHANNEL) return;

  try {
    const selection = await readServingOriginProviderSelection();
    if (selection === undefined) return;
    const { initializeInstalledProviderClients } = await import("./federation/providerClients");
    await initializeInstalledProviderClients(selection);
  } catch {
    console.warn("Could not load the installed provider selection.");
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = prepareProviders()
  .then(async () => {
    const uiPlugins = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim();
    const featurePlugins = import.meta.env.VITE_T3CODE_FEATURE_PLUGINS?.trim();
    if (featurePlugins) {
      const { initializeFederatedFeaturePlugins } = await import("./federation/featurePlugins");
      await initializeFederatedFeaturePlugins(uiPlugins, featurePlugins);
    } else if (uiPlugins) {
      const { initializeFederatedUiPlugins } = await import("./federation/uiPlugins");
      await initializeFederatedUiPlugins(uiPlugins);
    }
    return import(/* webpackChunkName: "app-main" */ "./main");
  })
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!reloadOnChunkLoadError(error)) showBootError(error);
  });
