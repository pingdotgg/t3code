import {
  type ConnectionTarget,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import { mSource, msg, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { MessageResolver } from "../../i18n/messages";
import { textDirection } from "~/textDirection";

const T3_CONNECT_NAME = "T3 Connect";

export function formatDesktopSshTarget(target: DesktopSshEnvironmentTarget): string {
  const host =
    target.port && target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
  const authority = target.username ? `${target.username}@${host}` : host;
  return target.port ? `${authority}:${target.port}` : authority;
}

export function environmentTransportLabel(
  environment: EnvironmentPresentation,
  activeTarget: ConnectionTarget | null = null,
  resolve: MessageResolver = mSource,
): string {
  const { entry } = environment;
  if (entry.target._tag === "PrimaryConnectionTarget") return resolve(msg("This machine"));
  const routes = connectionRoutes(entry);
  if (routes.length > 1) {
    const active =
      activeTarget === null
        ? undefined
        : routes.find(
            (route) => connectionRouteId(route.target) === connectionRouteId(activeTarget),
          );
    return active === undefined
      ? connectionRouteLabelText(routes[0]!, resolve)
      : resolve(msg`via ${{ route: connectionRouteLabelText(active, resolve) }}`);
  }
  if (environment.relayManaged) return T3_CONNECT_NAME;
  if (isDesktopLocalConnectionTarget(entry.target)) return "WSL";
  if (
    entry.target._tag === "SshConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "SshConnectionProfile"
  ) {
    return `SSH ${formatDesktopSshTarget(entry.profile.value.target)}`;
  }
  return environment.displayUrl ?? resolve(msg("Remote link"));
}

export function useEnvironmentTransportLabel(environment: EnvironmentPresentation): string {
  const prepared = usePreparedConnection(environment.environmentId);
  const resolve = useMessages();
  return environmentTransportLabel(
    environment,
    environment.connection.phase === "connected" && prepared._tag === "Some"
      ? prepared.value.target
      : null,
    resolve,
  );
}

export function EnvironmentTransportLabel(props: {
  readonly environment: EnvironmentPresentation;
}) {
  return useEnvironmentTransportLabel(props.environment);
}

export function EnvironmentRow({
  kind,
  label,
  subtitle,
  below,
  detail,
  dimmed = false,
  className,
  children,
}: {
  readonly kind: EnvironmentMachineKind;
  readonly label: string;
  readonly subtitle: ReactNode;
  readonly below?: ReactNode;
  readonly detail?: ReactNode;
  readonly dimmed?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "group/env-row grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-2.5 sm:px-4",
        className,
      )}
    >
      {/* Dim only identity so switched-off controls remain readable and distinct from disabled controls. */}
      <EnvironmentMachineIcon
        aria-hidden
        kind={kind}
        className={cn("size-4 text-muted-foreground", dimmed && "opacity-60")}
      />
      <div className={cn("min-w-0", dimmed && "opacity-60")}>
        <p
          className="truncate text-left text-sm font-medium text-foreground"
          dir={textDirection(label)}
        >
          {label}
        </p>
        <div className="truncate text-xs text-muted-foreground max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]">
          {subtitle}
        </div>
        {below}
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
      {detail ? <div className="col-span-2 col-start-2 min-w-0">{detail}</div> : null}
    </div>
  );
}
