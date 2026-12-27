// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ComponentProps } from "react";
import "./security-surface.css";

export const SECURITY_SURFACE_PROPS = { "data-security-surface": "" } as const;

export function SecuritySurface({
  unstyled = false,
  ...props
}: ComponentProps<"div"> & { unstyled?: boolean }) {
  return (
    <div
      {...props}
      className={
        unstyled || props.role === "alertdialog"
          ? props.className
          : `flex min-w-0 flex-col gap-2.5 rounded-xl border p-3 text-xs ${props.className ?? ""}`
      }
      data-security-surface=""
    />
  );
}
