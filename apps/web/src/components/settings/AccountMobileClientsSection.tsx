import type { RelayClientDeviceRecord } from "@t3tools/contracts/relay";
import { T, useGT, useMessages } from "gt-react";
import { SmartphoneIcon } from "lucide-react";

import { useManagedRelayDevices } from "../../cloud/managedRelayState";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import {
  mobileClientNotificationDetail,
  mobileClientPlatformLabel,
  mobileClientUpdatedAtLabel,
} from "./AccountMobileClientsSection.logic";
import { AccountItemRow, AccountSectionRefreshButton } from "./AccountSectionLayout";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const MOBILE_CLIENT_SKELETON_ROWS = ["primary", "secondary"] as const;

function MobileClientRow({ device }: { readonly device: RelayClientDeviceRecord }) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const notificationDetail = mobileClientNotificationDetail(device, resolve);
  const pushLabel = device.notifications.enabled ? gt`Push` : gt`Push off`;
  const liveActivitiesLabel = device.liveActivities.enabled
    ? gt`Live Activities`
    : gt`Live Activities off`;

  return (
    <AccountItemRow icon={<SmartphoneIcon className="size-4" />}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
            {device.label}
          </h3>
          <p className="mt-0.5 truncate text-xs leading-4.5 text-muted-foreground">
            {mobileClientPlatformLabel(device)} ·{" "}
            {mobileClientUpdatedAtLabel(device.updatedAt, locale, timestampFormat, resolve)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <SharedTooltipTrigger
            render={
              <span className="inline-flex">
                <Badge variant={device.notifications.enabled ? "success" : "outline"}>
                  {pushLabel}
                </Badge>
              </span>
            }
            label={notificationDetail}
          />
          <Badge variant={device.liveActivities.enabled ? "success" : "outline"}>
            {liveActivitiesLabel}
          </Badge>
        </div>
      </div>
    </AccountItemRow>
  );
}

function MobileClientsSkeleton() {
  const gt = useGT();
  return (
    <div
      aria-label={gt`Loading mobile clients`}
      className="divide-y divide-border/50"
      role="status"
    >
      {MOBILE_CLIENT_SKELETON_ROWS.map((row) => (
        <div key={row} className="px-3 py-3 sm:px-4">
          <div className="flex items-center gap-3">
            <Skeleton shape="card" className="size-8 shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-48" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function AccountMobileClientsSection() {
  const setting = useSearchableSetting();
  const devicesState = useManagedRelayDevices();
  const gt = useGT();
  const devices = devicesState.data ?? [];
  const isInitialLoad =
    !devicesState.accountId || (devicesState.data === null && !devicesState.error);
  const hasErrorWithoutData = devicesState.error !== null && devicesState.data === null;

  return (
    <SettingsSection
      {...setting("account-mobile-clients")}
      headerAction={
        <AccountSectionRefreshButton
          isPending={devicesState.isPending}
          label={gt`Refresh mobile clients`}
          onClick={devicesState.refresh}
        />
      }
    >
      {devicesState.error ? (
        <div
          className="flex flex-col gap-3 px-3 py-3 text-xs sm:flex-row sm:items-center sm:justify-between sm:px-4"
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
        devices.map((device) => <MobileClientRow key={device.deviceId} device={device} />)
      ) : (
        <SettingsRow
          title={gt`No mobile clients`}
          description={gt`Sign in on T3 Code for iOS or Android for push notifications and Live Activities.`}
        />
      )}
    </SettingsSection>
  );
}
