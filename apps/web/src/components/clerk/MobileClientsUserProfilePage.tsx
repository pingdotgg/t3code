import type { RelayClientDeviceRecord } from "@t3tools/contracts/relay";
import { T, useGT, useMessages } from "gt-react";
import { SmartphoneIcon } from "lucide-react";

import { useManagedRelayDevices } from "../../cloud/managedRelayState";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import {
  mobileClientNotificationDetail,
  mobileClientPlatformLabel,
  mobileClientUpdatedAtLabel,
} from "./MobileClientsUserProfilePage.logic";
import {
  ClerkUserProfilePage,
  ClerkUserProfileRefreshButton,
  ClerkUserProfileRow,
} from "./ClerkUserProfilePage";
import { definePluginComponent } from "~/plugins/features";

const MobileClientStatusBadge = definePluginComponent(
  "component:components/clerk/MobileClientsUserProfilePage/MobileClientStatusBadge",
  PluginOriginalMobileClientStatusBadge,
);
const MobileClientRow = definePluginComponent(
  "component:components/clerk/MobileClientsUserProfilePage/MobileClientRow",
  PluginOriginalMobileClientRow,
);
const MobileClientsSkeleton = definePluginComponent(
  "component:components/clerk/MobileClientsUserProfilePage/MobileClientsSkeleton",
  PluginOriginalMobileClientsSkeleton,
);
const EmptyMobileClients = definePluginComponent(
  "component:components/clerk/MobileClientsUserProfilePage/EmptyMobileClients",
  PluginOriginalEmptyMobileClients,
);
export const MobileClientsUserProfilePage = definePluginComponent(
  "component:components/clerk/MobileClientsUserProfilePage/MobileClientsUserProfilePage",
  PluginOriginalMobileClientsUserProfilePage,
);

const MOBILE_CLIENT_SKELETON_ROWS = ["primary", "secondary"] as const;

function PluginOriginalMobileClientStatusBadge({
  enabled,
  label,
}: {
  readonly enabled: boolean;
  readonly label: string;
}) {
  const gt = useGT();
  return (
    <Badge variant={enabled ? "success" : "outline"}>
      {enabled
        ? gt("{label}: On", { label, $context: "a setting is on" })
        : gt("{label}: Off", { label, $context: "a setting is off" })}
    </Badge>
  );
}

function PluginOriginalMobileClientRow({ device }: { readonly device: RelayClientDeviceRecord }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <ClerkUserProfileRow icon={<SmartphoneIcon className="size-4" />}>
      <div className="flex flex-col gap-0.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
            {device.label}
          </h3>
          <p className="text-xs leading-4.5 text-muted-foreground">
            {mobileClientPlatformLabel(device)}
          </p>
        </div>
        <p className="shrink-0 text-2xs leading-4 text-muted-foreground/75">
          {mobileClientUpdatedAtLabel(device.updatedAt, locale, m)}
        </p>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <MobileClientStatusBadge
          enabled={device.notifications.enabled}
          label={gt("Push notifications")}
        />
        <MobileClientStatusBadge
          enabled={device.liveActivities.enabled}
          label={gt("Live Activities")}
        />
      </div>
      <p className="mt-1.5 text-xs leading-4.5 text-muted-foreground/80">
        {mobileClientNotificationDetail(device, m)}
      </p>
    </ClerkUserProfileRow>
  );
}

function PluginOriginalMobileClientsSkeleton() {
  const gt = useGT();
  return (
    <div aria-label={gt("Loading mobile clients")} className="divide-y border-t" role="status">
      {MOBILE_CLIENT_SKELETON_ROWS.map((row) => (
        <div key={row} className="py-4">
          <div className="flex gap-3">
            <Skeleton shape="card" className="size-8 shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-28" />
              <div className="flex gap-2">
                <Skeleton className="h-4.5 w-28" />
                <Skeleton className="h-4.5 w-24" />
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function PluginOriginalEmptyMobileClients() {
  return (
    <Empty size="compact">
      <EmptyMedia variant="icon">
        <SmartphoneIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No mobile clients</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Install T3 Code on your phone and sign in to T3 Connect to get push notifications and
            Live Activities.
          </T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function PluginOriginalMobileClientsUserProfilePage() {
  const devicesState = useManagedRelayDevices();
  const gt = useGT();
  const devices = devicesState.data ?? [];
  const isInitialLoad =
    !devicesState.accountId || (devicesState.data === null && !devicesState.error);
  const hasErrorWithoutData = devicesState.error !== null && devicesState.data === null;

  return (
    <ClerkUserProfilePage
      title={gt("Mobile clients")}
      description={gt("Mobile devices that get notifications from your environments.")}
      action={
        <ClerkUserProfileRefreshButton
          isPending={devicesState.isPending}
          onClick={devicesState.refresh}
        />
      }
    >
      <div>
        {devicesState.error ? (
          <div
            className="mb-4 flex flex-col gap-3 border-t border-destructive/35 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
            role="alert"
          >
            <div>
              <p className="font-medium text-destructive-foreground">
                <T>Could not load mobile clients</T>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">{devicesState.error}</p>
            </div>
            <Button size="xs" variant="outline" onClick={devicesState.refresh}>
              <T>Try again</T>
            </Button>
          </div>
        ) : null}

        {isInitialLoad ? (
          <MobileClientsSkeleton />
        ) : hasErrorWithoutData ? null : devices.length > 0 ? (
          <ul className="border-t">
            {devices.map((device) => (
              <MobileClientRow key={device.deviceId} device={device} />
            ))}
          </ul>
        ) : (
          <div className="border-t">
            <EmptyMobileClients />
          </div>
        )}
      </div>
    </ClerkUserProfilePage>
  );
}
