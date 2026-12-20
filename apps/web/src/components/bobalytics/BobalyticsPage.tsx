import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, msg, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import {
  BOB_DRIVER,
  bobEnvironmentsAtom,
  bobEnvironmentsPendingAtom,
} from "../../state/bobalytics";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { resolveHour12 } from "../../timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Button, InlineButton } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BobHardHatIcon } from "./BobHardHatIcon";
import { BobalyticsOverview, BobalyticsSkeleton } from "./BobalyticsOverview";
import { BOBALYTICS_RANGES, type BobalyticsRange } from "./bobalytics.logic";

const IBM_BOBALYTICS_URL = "https://bob.ibm.com";

const RANGE_LABELS = {
  "24h": msg("Past 24h"),
  "7d": msg("7 days"),
  "30d": msg("30 days"),
  all: msg({ context: "time range with no start date" })`All`,
};

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function isBobalyticsRange(value: string | null | undefined): value is BobalyticsRange {
  return BOBALYTICS_RANGES.some((range) => range === value);
}

export function BobalyticsPage() {
  const gt = useGT();
  const m = useMessages();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const environments = useAtomValue(bobEnvironmentsAtom);
  const environmentsPending = useAtomValue(bobEnvironmentsPendingAtom);
  const [range, setRange] = useState<BobalyticsRange>("7d");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(null);
  const environment =
    environments.find((entry) => entry.environmentId === selectedEnvironmentId) ??
    environments[0] ??
    null;
  const environmentId = environment?.environmentId ?? null;
  const scopeDenied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const query = useEnvironmentQuery(
    environmentId === null || scopeDenied
      ? null
      : serverEnvironment.providerTaskAnalytics({ environmentId, input: {} }),
    m,
  );
  const unauthorized = scopeDenied || isAuthorizationError(query.failure);
  const reports = (query.data?.reports ?? []).filter((entry) => entry.driver === BOB_DRIVER);
  const report =
    reports.find((entry) => entry.instanceId === selectedInstanceId) ?? reports[0] ?? null;
  const readAt = useRelativeTimeState(
    report === null ? null : new Date(report.generatedAt).toISOString(),
  );
  const canRefresh = environmentId !== null && !unauthorized;

  const refreshButton = (
    <Button
      onClick={() => query.refresh()}
      aria-label={gt`Refresh Bobalytics`}
      aria-busy={query.isPending}
      disabled={!canRefresh || query.isPending}
      size="icon-sm"
      variant="ghost"
    >
      <RefreshIcon size="sm" refreshing={query.isPending} />
    </Button>
  );

  return (
    <AppRouteModal label="Bobalytics">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/bobalytics-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2">
            <WorkspaceBreadcrumb ariaLabel={gt`Bobalytics breadcrumb`} className="min-w-0">
              <WorkspaceBreadcrumbItem current={environments.length < 2 && reports.length < 2}>
                <h1 className="flex items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={BOB_DRIVER}
                    displayName="IBM Bob"
                    iconClassName="size-4"
                  />
                  Bobalytics
                </h1>
              </WorkspaceBreadcrumbItem>
              {environment !== null && environments.length > 1 ? (
                <>
                  <WorkspaceBreadcrumbSeparator />
                  <WorkspaceBreadcrumbItem current={reports.length < 2} className="min-w-10 shrink">
                    <HeaderSelect
                      ariaLabel={gt`Environment`}
                      value={environment.environmentId}
                      options={environments.map((entry) => ({
                        value: entry.environmentId,
                        label: entry.label,
                      }))}
                      onChange={(value) => {
                        setSelectedEnvironmentId(value);
                        setSelectedInstanceId(null);
                      }}
                    />
                  </WorkspaceBreadcrumbItem>
                </>
              ) : null}
              {report !== null && reports.length > 1 ? (
                <>
                  <WorkspaceBreadcrumbSeparator />
                  <WorkspaceBreadcrumbItem current className="min-w-10 shrink">
                    <HeaderSelect
                      ariaLabel={gt`IBM Bob instance`}
                      value={report.instanceId}
                      options={reports.map((entry) => ({
                        value: entry.instanceId,
                        label: entry.displayName,
                      }))}
                      onChange={setSelectedInstanceId}
                    />
                  </WorkspaceBreadcrumbItem>
                </>
              ) : null}
            </WorkspaceBreadcrumb>
            <div className="hidden shrink-0 items-center justify-end gap-2 @2xl/bobalytics-header:flex">
              <ToggleGroup
                aria-label={gt`Time range`}
                variant="segmented"
                value={[range]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (isBobalyticsRange(value)) setRange(value);
                }}
              >
                {BOBALYTICS_RANGES.map((option) => (
                  <Toggle key={option} value={option}>
                    {m(RANGE_LABELS[option])}
                  </Toggle>
                ))}
              </ToggleGroup>
              {refreshButton}
            </div>
            <div className="flex shrink-0 items-center justify-end gap-1 @2xl/bobalytics-header:hidden">
              <HeaderSelect
                ariaLabel={gt`Time range`}
                value={range}
                options={BOBALYTICS_RANGES.map((option) => ({
                  value: option,
                  label: m(RANGE_LABELS[option]),
                }))}
                onChange={setRange}
              />
              {refreshButton}
            </div>
          </div>
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            <div className="flex min-h-4 items-center justify-between gap-3 text-xs text-muted-foreground">
              <span className="truncate tabular-nums">
                {readAt.status === "relative" ? gt`Updated ${{ when: readAt.label }}` : null}
              </span>
              <InlineButton
                tone="muted"
                render={<a href={IBM_BOBALYTICS_URL} target="_blank" rel="noreferrer noopener" />}
              >
                <T>Open IBM Bobalytics</T>
                <ExternalLinkIcon aria-hidden className="size-3" />
              </InlineButton>
            </div>
            {environmentId === null ? (
              environmentsPending ? (
                <BobalyticsSkeleton />
              ) : (
                <BobalyticsNotice
                  title={gt`IBM Bob is not set up`}
                  description={gt`Add IBM Bob to a connected environment to see its spend, threads and tools here.`}
                  action={
                    <Button size="sm" variant="outline" render={<Link to="/settings/providers" />}>
                      {gt`Open provider settings`}
                    </Button>
                  }
                />
              )
            ) : unauthorized ? (
              <BobalyticsNotice
                title={gt`Bobalytics is not available`}
                description={gt`This device does not have permission to manage providers on this environment.`}
              />
            ) : query.data === null ? (
              query.error === null ? (
                <BobalyticsSkeleton />
              ) : (
                <BobalyticsNotice
                  title={gt`Could not read Bobalytics`}
                  description={<span role="alert">{query.error}</span>}
                  action={
                    <Button size="sm" variant="outline" onClick={() => query.refresh()}>
                      {gt`Try again`}
                    </Button>
                  }
                />
              )
            ) : report === null ? (
              <BobalyticsNotice
                title={gt`IBM Bob is not set up`}
                description={gt`This environment has no IBM Bob instance that is turned on.`}
                action={
                  <Button size="sm" variant="outline" render={<Link to="/settings/providers" />}>
                    {gt`Open provider settings`}
                  </Button>
                }
              />
            ) : report.unavailable !== undefined ? (
              <BobalyticsNotice
                title={gt`Could not read Bobalytics`}
                description={<span role="alert">{report.unavailable}</span>}
                action={
                  <Button size="sm" variant="outline" onClick={() => query.refresh()}>
                    {gt`Try again`}
                  </Button>
                }
              />
            ) : report.tasks.length === 0 && report.spend.length === 0 ? (
              <BobalyticsNotice
                title={gt`No tasks yet`}
                description={gt`Start a thread with IBM Bob and its spend, context and tools show up here.`}
              />
            ) : (
              <BobalyticsOverview
                key={report.instanceId}
                report={report}
                environmentId={environmentId}
                range={range}
                hour12={hour12}
              />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function HeaderSelect<Value extends string>({
  ariaLabel,
  value,
  options,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly value: Value;
  readonly options: readonly { readonly value: Value; readonly label: string }[];
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const option = options.find((entry) => entry.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        size="compact"
        variant="ghost"
        className="w-auto min-w-0"
      >
        <SelectValue>{options.find((entry) => entry.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function BobalyticsNotice({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <Empty size="compact">
      <EmptyMedia variant="icon">
        <BobHardHatIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {action}
    </Empty>
  );
}
