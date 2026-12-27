import { lazy, Suspense, type ComponentType } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";

// Capitalized: React Compiler inlines aliases, and JSX reads a lowercase name as an HTML tag.
let LoadedConnectOnboardingDialog: ComponentType | null = null;
let loadPromise: Promise<{ default: ComponentType }> | null = null;

function loadConnectOnboardingDialog(): Promise<{ default: ComponentType }> {
  loadPromise ??= import("./ConnectOnboardingDialog").then(
    (module) => {
      LoadedConnectOnboardingDialog = module.ConnectOnboardingDialog;
      return { default: module.ConnectOnboardingDialog };
    },
    (error) => {
      loadPromise = null;
      throw error;
    },
  );
  return loadPromise;
}

/** Preloads the onboarding dialog before React mounts in cloud builds so sign-in transitions are never missed. */
export function preloadConnectOnboardingDialog(): Promise<void> {
  return loadConnectOnboardingDialog().then(() => undefined);
}

const LazyConnectOnboardingDialog = lazy(loadConnectOnboardingDialog);

export function ConnectOnboardingDialogHost() {
  if (!hasCloudPublicConfig()) return null;

  if (LoadedConnectOnboardingDialog !== null) {
    return <LoadedConnectOnboardingDialog />;
  }

  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialog />
    </Suspense>
  );
}
