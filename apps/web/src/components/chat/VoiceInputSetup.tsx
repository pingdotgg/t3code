import { lazy, Suspense } from "react";

import type { VoiceInputSetupProps } from "./VoiceInputSetupContent";

const LazyVoiceInputSetupContent = lazy(() => import("./VoiceInputSetupContent"));

export function VoiceInputSetup(props: VoiceInputSetupProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyVoiceInputSetupContent {...props} />
    </Suspense>
  );
}
