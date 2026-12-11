import { lazy, Suspense, useState } from "react";

import type { VoiceInputSetupProps } from "./VoiceInputSetupContent";

const LazyVoiceInputSetupContent = lazy(() => import("./VoiceInputSetupContent"));

export function VoiceInputSetup(props: VoiceInputSetupProps) {
  const [hasOpened, setHasOpened] = useState(props.open);
  if (props.open && !hasOpened) setHasOpened(true);
  if (!hasOpened && !props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyVoiceInputSetupContent {...props} />
    </Suspense>
  );
}
