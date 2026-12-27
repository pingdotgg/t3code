import type { CabriCodeAdminOverview } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { AuditTable } from "../components/AuditTable";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { useAdmin, useOrgFilter } from "../lib/admin";
import { overviewQuery } from "../lib/queries";
import { cn } from "../lib/utils";

const METRICS = [
  { key: "orgs", label: "Organizations", to: "/organizations" },
  { key: "users", label: "Users", to: "/users" },
  { key: "environments", label: "Linked environments", to: "/environments" },
  { key: "onlineTunnels", label: "Online tunnels", to: "/environments" },
  { key: "activeGrants", label: "Active grants", to: "/environments" },
  { key: "recentAuditEvents", label: "Recent audit events", to: "/audit-logs" },
] as const;

function Metrics({ counts }: { readonly counts: CabriCodeAdminOverview["counts"] }) {
  const { isSuperadmin } = useAdmin();
  return (
    <ul
      aria-label="Totals"
      className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] overflow-hidden rounded-md border border-border bg-panel"
    >
      {METRICS.filter(({ key }) => isSuperadmin || key !== "users").map(({ key, label, to }) => (
        <li key={key} className="-mr-px -mb-px border-r border-b border-border">
          <Link
            to={to}
            className="flex h-full flex-col gap-1 p-4 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <span className="text-muted-foreground">{label}</span>
            <span className="flex items-center gap-2 text-2xl font-semibold tabular-nums">
              {counts[key]}
              {key === "onlineTunnels" && (
                <span
                  aria-hidden
                  className={cn(
                    "size-2 rounded-full",
                    counts.onlineTunnels > 0 ? "bg-success" : "bg-muted-foreground",
                  )}
                />
              )}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function OverviewPage() {
  const [orgId] = useOrgFilter();
  const overview = useQuery(overviewQuery(orgId));
  return (
    <Page
      title="Overview"
      description={
        orgId ? "One organization at a glance." : "Everything you administer at a glance."
      }
    >
      <QueryState query={overview}>
        {({ counts, recentAuditLogs }) => (
          <>
            <Metrics counts={counts} />
            <section className="flex flex-col gap-2 pt-2">
              <div className="flex items-baseline justify-between">
                <h2 className="font-semibold">Recent audit events</h2>
                <Link to="/audit-logs" className="text-muted-foreground underline">
                  All audit logs
                </Link>
              </div>
              <AuditTable logs={recentAuditLogs} />
            </section>
          </>
        )}
      </QueryState>
    </Page>
  );
}
