import { lazy, Suspense, useState } from "react";
import { useConnectOnboardingTriggerStore } from "~/cloud/connectOnboarding";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";

const LazyConnectOnboardingDialogContent = lazy(() => import("./ConnectOnboardingDialogContent"));

export function ConnectOnboardingDialog() {
  const requestedAccount = useConnectOnboardingTriggerStore((state) => state.requestedAccount);
  const [everRequested, setEverRequested] = useState(false);

  if (requestedAccount !== null && !everRequested) {
    setEverRequested(true);
  }

  if (!hasCloudPublicConfig() || !everRequested) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialogContent />
    </Suspense>
  );
}
