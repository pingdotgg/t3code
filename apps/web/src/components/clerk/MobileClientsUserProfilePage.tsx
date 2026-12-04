import { tables } from "@t3tools/spacetime-relay/bindings";
import { T, useGT, useMessages } from "gt-react";
import { SmartphoneIcon } from "lucide-react";
import { useSpacetimeDB, useTable } from "spacetimedb/react";

import { connectLiveAgents, useLiveAgentsGiveUp } from "../../cloud/liveAgents";
import { LiveAgentsProvider } from "../../cloud/LiveAgentsProvider";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { ClerkUserProfilePage, ClerkUserProfileRow } from "./ClerkUserProfilePage";
import { mobileClientUpdatedAtLabel } from "./MobileClientsUserProfilePage.logic";

const MOBILE_CLIENT_SKELETON_ROWS = ["primary", "secondary"] as const;

function MobileClientsSkeleton() {
  const gt = useGT();
  return (
    <div aria-label={gt`Loading mobile clients`} className="divide-y border-t" role="status">
      {MOBILE_CLIENT_SKELETON_ROWS.map((row) => (
        <div key={row} className="py-4">
          <div className="flex gap-3">
            <Skeleton shape="card" className="size-8 shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-4.5 w-28" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyMobileClients({ description }: { readonly description: string }) {
  return (
    <div className="border-t">
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <SmartphoneIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>No mobile clients</T>
          </EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

// Phones register with Live agents while signed in, so the account's
// identity sees them through its `my_push_devices` view.
function MobileClientList() {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { connectionError } = useSpacetimeDB();
  const [devices, isReady] = useTable(tables.myPushDevices);
  const giveUp = useLiveAgentsGiveUp(isReady);
  if (!isReady && (connectionError || giveUp.stalled)) {
    return (
      <div className="border-t border-destructive/35 py-3 text-xs" role="alert">
        <p className="font-medium text-destructive-foreground">
          <T>Could not load mobile clients</T>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {connectionError
            ? connectionError.message || gt`Live agents is unreachable.`
            : gt`Live agents did not respond.`}
        </p>
        <div className="mt-3">
          <Button size="sm" variant="outline" onClick={giveUp.retry}>
            <T>Try again</T>
          </Button>
        </div>
      </div>
    );
  }
  if (!isReady) return <MobileClientsSkeleton />;
  if (devices.length === 0) {
    return (
      <EmptyMobileClients
        description={gt`Sign in to T3 Code on your phone and turn on notifications to register it for push notifications and Live Activities.`}
      />
    );
  }
  return (
    <ul className="border-t">
      {devices.map((device) => {
        const os =
          device.platform === "android"
            ? gt`Android`
            : device.osVersion
              ? gt`iOS ${{ version: device.osVersion }}`
              : gt`iOS`;
        const activityLabel =
          device.platform === "android" ? gt`Ongoing activity` : gt`Live Activities`;
        return (
          <ClerkUserProfileRow key={device.deviceId} icon={<SmartphoneIcon className="size-4" />}>
            <div className="flex flex-col gap-0.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
                  {device.label}
                </h3>
                <p className="text-xs leading-4.5 text-muted-foreground">
                  {device.appVersion
                    ? gt`${{ os }} · T3 Code ${{ version: device.appVersion }}`
                    : os}
                </p>
                <p className="text-xs leading-4.5 text-muted-foreground">
                  {device.pushNotifications
                    ? gt`Alerts for approvals, input requests, completions, and failures.`
                    : gt`Push notifications are off on this device.`}
                </p>
              </div>
              <p className="shrink-0 text-2xs leading-4 text-muted-foreground/75">
                {mobileClientUpdatedAtLabel(device.updatedAt.toDate(), locale, timestampFormat, m)}
              </p>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Badge variant={device.liveActivitiesEnabled ? "success" : "outline"}>
                {device.liveActivitiesEnabled
                  ? gt`${{ label: activityLabel }}: On`
                  : gt`${{ label: activityLabel }}: Off`}
              </Badge>
              {device.hasLiveActivity ? (
                <Badge variant="outline">
                  <T>Card showing</T>
                </Badge>
              ) : null}
            </div>
          </ClerkUserProfileRow>
        );
      })}
    </ul>
  );
}

export function MobileClientsUserProfilePage() {
  const gt = useGT();
  return (
    <ClerkUserProfilePage
      title={gt`Mobile clients`}
      description={gt`Mobile devices that get notifications from your environments.`}
    >
      {connectLiveAgents ? (
        <LiveAgentsProvider fallback={null}>
          <MobileClientList />
        </LiveAgentsProvider>
      ) : (
        <EmptyMobileClients
          description={gt`Mobile push notifications need Live agents, which is not configured for this app.`}
        />
      )}
    </ClerkUserProfilePage>
  );
}
