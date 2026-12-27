// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ComponentProps } from "react";
import { useState, useEffect } from "react";
import { ActivityIndicator } from "../ui/ActivityIndicator.tsx";

export function DeferredSpinner({
  delayMs = 200,
  ...props
}: ComponentProps<typeof ActivityIndicator> & { readonly delayMs?: number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);
  return visible ? <ActivityIndicator {...props} /> : null;
}
