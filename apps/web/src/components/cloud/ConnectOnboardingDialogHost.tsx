import { lazy, Suspense, type ComponentType } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";

let loadedConnectOnboardingDialog: ComponentType | null = null;
let loadPromise: Promise<{ default: ComponentType }> | null = null;

function loadConnectOnboardingDialog(): Promise<{ default: ComponentType }> {
  loadPromise ??= import("./ConnectOnboardingDialog").then(
    (module) => {
      loadedConnectOnboardingDialog = module.ConnectOnboardingDialog;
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

  if (loadedConnectOnboardingDialog !== null) {
    const Loaded = loadedConnectOnboardingDialog;
    return <Loaded />;
  }

  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialog />
    </Suspense>
  );
}
