// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ComponentProps } from "react";
import "./security-surface.css";

export const SECURITY_SURFACE_PROPS = { "data-security-surface": "" } as const;

export function SecuritySurface(props: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={
        props.role === "alertdialog"
          ? props.className
          : `flex min-w-0 flex-col gap-2.5 rounded-xl border p-3 text-xs ${props.className ?? ""}`
      }
      data-security-surface=""
    />
  );
}
