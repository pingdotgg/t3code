import { lazy, Suspense } from "react";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";

const LazyConnectOnboardingDialogContent = lazy(() => import("./ConnectOnboardingDialogContent"));

export function ConnectOnboardingDialog() {
  if (!hasCloudPublicConfig()) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialogContent />
    </Suspense>
  );
}
