// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ComponentProps } from "react";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { AppActivityIndicator } from "./AppActivityIndicator";

export function DeferredSpinner({
  delayMs = 200,
  ...props
}: ComponentProps<typeof AppActivityIndicator> & { readonly delayMs?: number }) {
  const visible = useDelayedStatus("spinner", true, delayMs);
  return visible ? <AppActivityIndicator {...props} /> : null;
}
