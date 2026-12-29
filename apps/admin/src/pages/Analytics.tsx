import { Tabs } from "@base-ui/react/tabs";
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type {
  CabriCodeAnalyticsDays,
  CabriCodeAnalyticsExportQuery,
  CabriCodeAnalyticsQuery,
  CabriCodeAnalyticsSummary,
} from "@t3tools/contracts/cabricodeAdmin";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { Budgets } from "../components/Budgets";
import { TEXT_LINK, UserLink } from "../components/links";
import { LoadMore } from "../components/LoadMore";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { UsageChart } from "../components/UsageChart";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Field, Input } from "../components/ui/field";
import { SEGMENTED_CHOICE, SEGMENTED_LIST } from "../components/ui/segmented";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { Tab, TabList } from "../components/ui/tabs";
import { toast } from "../components/ui/toast";
import { useOrgFilter } from "../lib/admin";
import { callAdmin, errorMessage } from "../lib/adminApi";
import { text } from "../lib/formFields";
import { analyticsQuery, seatsQuery } from "../lib/queries";
import { saveFile } from "../lib/saveFile";
import { formatCount, formatTokens, formatUsd } from "../lib/usageFormat";
import { cn } from "../lib/utils";

const route = getRouteApi("/analytics");
export const ANALYTICS_DAYS: ReadonlyArray<CabriCodeAnalyticsDays> = [7, 30, 90];
const DEFAULT_DAYS = 30;

/** The file as the server wrote it. */
export const exportAnalytics = (query: CabriCodeAnalyticsExportQuery) =>
  callAdmin((client) =>
    client.analytics
      .export({ query, responseMode: "decoded-and-response" })
      .pipe(Effect.flatMap(([, response]) => response.text)),
  );

function ExportButton({ query }: { readonly query: CabriCodeAnalyticsExportQuery }) {
  const { format, days } = query;
  const download = useMutation({
    mutationFn: () => exportAnalytics(query),
    onSuccess: (content) => {
      saveFile(`cabricode-usage-${days}d.${format}`, content, format);
      toast.success("Usage exported");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <Button disabled={download.isPending} onClick={() => download.mutate()}>
      <DownloadIcon aria-hidden />
      Export {format.toUpperCase()}
    </Button>
  );
}

function OptInNotice({ totalOrgs }: { readonly totalOrgs: number }) {
  return (
    <Alert role="note" className="flex flex-col gap-1">
      <p className="font-medium">
        {totalOrgs === 1
          ? "Usage analytics is off for this organization."
          : "No organization has turned on usage analytics."}
      </p>
      <p className="text-muted-foreground">
        Turn it on under{" "}
        <Link
          to="/organizations"
          className="rounded-sm font-medium text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Organizations → Settings
        </Link>
        . Linked machines then report daily counts of turns, tokens and estimated cost per person
        and model. The reports hold no prompts, source code, file paths or thread titles: those stay
        on the machine.
      </p>
    </Alert>
  );
}

function Totals({ totals }: { readonly totals: CabriCodeAnalyticsSummary["totals"] }) {
  const cards = [
    {
      label: "Active seats",
      value: formatCount(totals.activeUsers),
      of: ` / ${formatCount(totals.totalMembers)}`,
    },
    { label: "Dormant seats", value: formatCount(totals.dormantUsers) },
    { label: "Total turns", value: formatCount(totals.totalTurns) },
    { label: "Total tokens", value: formatTokens(totals.totalTokens) },
    { label: "Estimated cost", value: formatUsd(totals.estimatedCostUsdMicros) },
  ];
  return (
    <ul aria-label="Totals" className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
      {cards.map(({ label, value, of }) => (
        <li key={label} className="flex flex-col gap-2 rounded-xl border bg-card p-4 shadow-xs/5">
          <span className="text-xs font-medium text-muted-foreground">{label}</span>
          <span className="text-2xl font-semibold">
            {value}
            {of && <span className="text-base font-medium text-muted-foreground">{of}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

const NUMBER = "whitespace-nowrap tabular-nums";

function Tokens({ value }: { readonly value: number }) {
  return <Cell className={NUMBER}>{formatTokens(value)}</Cell>;
}

const MODEL_COLUMNS = [
  "Provider",
  "Model",
  "Active users",
  "Turns",
  "Input tokens",
  "Output tokens",
  "Cache read",
  "Cache write",
  "Estimated cost",
];

function Models({ models }: { readonly models: CabriCodeAnalyticsSummary["byProviderModel"] }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">Providers &amp; models</h2>
      <Table label="Usage by model" columns={MODEL_COLUMNS}>
        {models.length === 0 && (
          <EmptyRow columns={MODEL_COLUMNS.length}>No model was used in this period.</EmptyRow>
        )}
        {models.map((row) => (
          <tr key={JSON.stringify([row.provider, row.model])}>
            <Cell className="whitespace-nowrap">{row.provider}</Cell>
            <Cell className="font-mono text-xs whitespace-nowrap">{row.model}</Cell>
            <Cell className={NUMBER}>{formatCount(row.activeUsers)}</Cell>
            <Cell className={NUMBER}>{formatCount(row.turnCount)}</Cell>
            <Tokens value={row.inputTokens} />
            <Tokens value={row.outputTokens} />
            <Tokens value={row.cacheReadTokens} />
            <Tokens value={row.cacheWriteTokens} />
            <Cell className={NUMBER}>{formatUsd(row.estimatedCostUsdMicros)}</Cell>
          </tr>
        ))}
      </Table>
    </section>
  );
}

const SEAT_COLUMNS = ["Member", "Status", "Turns", "Tokens", "Estimated cost", "Last active", ""];
const SEAT_FILTERS = [
  { value: "all", label: "All", none: "There are no members." },
  { value: "active", label: "Active", none: "Nobody was active in this period." },
  { value: "dormant", label: "Dormant", none: "Every member was active in this period." },
] as const;

function SeatTable({
  filters,
  none,
}: {
  readonly filters: Parameters<typeof seatsQuery>[0];
  readonly none: string;
}) {
  const seats = useInfiniteQuery(seatsQuery(filters));
  return (
    <div
      aria-busy={seats.isPlaceholderData}
      className={cn("flex flex-col gap-5", seats.isPlaceholderData && "opacity-60")}
    >
      <QueryState query={seats}>
        {({ pages }) => (
          <Table label="Seats" columns={SEAT_COLUMNS}>
            {pages[0]?.items.length === 0 && (
              <EmptyRow columns={SEAT_COLUMNS.length}>
                {filters.query === undefined ? none : "Nobody here matches this search."}
              </EmptyRow>
            )}
            {pages
              .flatMap(({ items }) => items)
              .map((member) => (
                <tr key={member.userId}>
                  <Cell>
                    <div className="font-medium">{member.name}</div>
                    <div className="text-xs text-muted-foreground">
                      <UserLink email={member.email} />
                    </div>
                  </Cell>
                  <Cell>
                    <Badge dot tone={member.active ? "success" : "neutral"}>
                      {member.active ? "Active" : "Dormant"}
                    </Badge>
                  </Cell>
                  <Cell className={NUMBER}>{formatCount(member.turnCount)}</Cell>
                  <Tokens value={member.totalTokens} />
                  <Cell className={NUMBER}>{formatUsd(member.estimatedCostUsdMicros)}</Cell>
                  <Cell className={NUMBER}>{member.lastActiveDate ?? "Never"}</Cell>
                  <Cell className="text-right text-xs whitespace-nowrap">
                    <Link
                      to="/audit-logs"
                      search={{ actorUserId: member.userId }}
                      aria-label={`Audit logs of ${member.email}`}
                      className={TEXT_LINK}
                    >
                      Audit logs
                    </Link>
                  </Cell>
                </tr>
              ))}
          </Table>
        )}
      </QueryState>
      <LoadMore query={seats} />
    </div>
  );
}

function Seats(period: CabriCodeAnalyticsQuery) {
  const { query: search } = route.useSearch();
  const navigate = route.useNavigate();
  return (
    <section>
      <Tabs.Root defaultValue="all">
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <h2 className="mb-3 text-base font-semibold">Seat adoption</h2>
          <TabList>
            {SEAT_FILTERS.map(({ value, label }) => (
              <Tab key={value} value={value}>
                {label}
              </Tab>
            ))}
          </TabList>
        </div>
        <form
          // The field starts from the URL, so the back button has to start it again.
          key={search}
          role="search"
          aria-label="Seats"
          className="mb-3 flex items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const query = text(new FormData(event.currentTarget), "query");
            void navigate({
              search: (current) => ({ ...current, query: query || undefined }),
              resetScroll: false,
            });
          }}
        >
          <Field label="Name or email" className="w-72">
            <Input name="query" type="search" defaultValue={search} maxLength={320} />
          </Field>
          <Button type="submit">Search</Button>
        </form>
        {SEAT_FILTERS.map(({ value, none }) => (
          <Tabs.Panel key={value} value={value}>
            <SeatTable
              filters={{ ...period, query: search, status: value === "all" ? undefined : value }}
              none={none}
            />
          </Tabs.Panel>
        ))}
      </Tabs.Root>
    </section>
  );
}

function UsageActions({ days }: { readonly days: CabriCodeAnalyticsDays }) {
  const navigate = route.useNavigate();
  const [orgId] = useOrgFilter();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ToggleGroup<string>
        aria-label="Period"
        className={SEGMENTED_LIST}
        value={[String(days)]}
        onValueChange={([next]) => {
          const chosen = ANALYTICS_DAYS.find((value) => String(value) === next);
          if (chosen) void navigate({ search: (current) => ({ ...current, days: chosen }) });
        }}
      >
        {ANALYTICS_DAYS.map((value) => (
          <Toggle
            key={value}
            value={String(value)}
            aria-label={`Last ${value} days`}
            className={SEGMENTED_CHOICE}
          >
            {value}d
          </Toggle>
        ))}
      </ToggleGroup>
      <ExportButton query={{ orgId, days, format: "csv" }} />
      <ExportButton query={{ orgId, days, format: "json" }} />
    </div>
  );
}

function Usage({ days }: { readonly days: CabriCodeAnalyticsDays }) {
  const [orgId] = useOrgFilter();
  const query = useQuery(analyticsQuery({ orgId, days }));
  return (
    <QueryState query={query}>
      {(summary) => (
        <div
          aria-busy={query.isPlaceholderData}
          className={cn("flex flex-col gap-5", query.isPlaceholderData && "opacity-60")}
        >
          {summary.reportingEnabledOrgs === 0 && <OptInNotice totalOrgs={summary.totalOrgs} />}
          <Totals totals={summary.totals} />
          <UsageChart summary={summary} />
          <Models models={summary.byProviderModel} />
          <Seats orgId={orgId} days={days} />
          <p className="text-xs text-muted-foreground">
            {formatCount(summary.reportingEnabledOrgs)} of {formatCount(summary.totalOrgs)}{" "}
            {summary.totalOrgs === 1 ? "organization reports" : "organizations report"} usage. A
            turn is one answer of a model, as its provider recorded it. Machines report the counts
            themselves, and costs are estimates, not an invoice.
          </p>
        </div>
      )}
    </QueryState>
  );
}

export function AnalyticsPage() {
  const { days = DEFAULT_DAYS } = route.useSearch();
  const [tab, setTab] = useState("usage");
  return (
    <Page
      title="Analytics"
      description="Who uses which models, and about what it costs. Days are in UTC."
      actions={tab === "usage" && <UsageActions days={days} />}
    >
      <Tabs.Root value={tab} onValueChange={setTab}>
        <TabList>
          <Tab value="usage">Usage</Tab>
          <Tab value="budgets">Budgets &amp; Alerts</Tab>
        </TabList>
        <Tabs.Panel value="usage">
          <Usage days={days} />
        </Tabs.Panel>
        <Tabs.Panel value="budgets">
          <Budgets />
        </Tabs.Panel>
      </Tabs.Root>
    </Page>
  );
}
