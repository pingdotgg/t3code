// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ComponentProps } from "react";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { Spinner } from "./spinner";

export function DeferredSpinner({
  delayMs = 200,
  ...props
}: ComponentProps<typeof Spinner> & { readonly delayMs?: number }) {
  const visible = useDelayedStatus("spinner", true, delayMs);
  return visible ? <Spinner {...props} /> : null;
}
