import { T, useGT } from "gt-react";
import { CircleCheckIcon, RotateCwIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "../ui/button";

export interface PermissionItem {
  id: string;
  icon: ReactNode;
  title: string;
  description: string;
  granted: boolean;
  /** Allowed in System Settings, but macOS applies it after T3 Code restarts. */
  restartRequired?: boolean;
  onAllow: () => void;
}

export function PermissionChecklist({
  permissions,
  busy = false,
}: {
  permissions: readonly PermissionItem[];
  busy?: boolean;
}) {
  return (
    <div className="space-y-2">
      {permissions.map((permission) => (
        <div key={permission.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
          {permission.icon}
          <div className="min-w-0 flex-1">
            <p className="font-medium">{permission.title}</p>
            <p className="text-xs text-muted-foreground">{permission.description}</p>
          </div>
          {permission.granted ? (
            <span role="status" className="flex items-center gap-1 text-xs text-success">
              <CircleCheckIcon className="size-4" aria-hidden="true" />
              <T context="permission status">Allowed</T>
            </span>
          ) : permission.restartRequired ? (
            <span role="status" className="flex items-center gap-1 text-xs text-warning">
              <RotateCwIcon className="size-4" aria-hidden="true" />
              <T context="permission status">Restart to apply</T>
            </span>
          ) : (
            <Button size="xs" variant="outline" disabled={busy} onClick={permission.onAllow}>
              <T context="verb, grant a permission">Allow</T>
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

export function PermissionContinueButton({
  ready,
  busy = false,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, "disabled"> & { ready: boolean; busy?: boolean }) {
  const gt = useGT();
  return (
    <Button {...props} disabled={!ready || busy}>
      {children ?? gt`Continue`}
    </Button>
  );
}
