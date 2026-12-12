import type { ReactNode } from "react";
import { FullWindowOverlay } from "react-native-screens";

export function WindowOverlay({ children }: { children: ReactNode }) {
  return (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal>{children}</FullWindowOverlay>
  );
}
