import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadRoutePathname } from "../../threadRoutes";
import { useWorkstreamWriteAccess } from "./availability";
import { useClientSettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { RelativeAge } from "./RelativeAge";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { Link, useNavigate, useLocation } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { SquarePenIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "../../components/ui/sidebar";
import { useUiStateStore, persistState } from "../../uiStateStore";
import { useWorkstreams } from "./hooks";
import { PendingDraftTags } from "./PendingDraftTags";
import { WorkstreamEngine } from "./Engine";
import { type Tone } from "@t3tools/client-runtime/mtalk/workstreams";
function setSidebarView(sidebarView: "threads" | "workstreams") {
  useUiStateStore.setState({ sidebarView });
  persistState(useUiStateStore.getState());
}
const toneClasses: Record<Tone, string> = {
  you: "bg-warning",
  blocked: "bg-destructive",
  moving: "bg-success",
  idle: "bg-info",
  done: "bg-muted-foreground",
};
export function StateDot({ tone }: { tone: Tone }) {
  return (
    <span
      aria-hidden
      className={`inline-block size-2 shrink-0 rounded-full ${toneClasses[tone]}`}
    />
  );
}
export function WorkstreamNull() {
  return (
    <div className="space-y-4 p-4 text-sm text-muted-foreground">
      <p>
        <T>
          Workstreams needs Luna, Haiku or Hydrogen. Sign in to Codex, Claude or Antigravity in
          Settings → Providers.
        </T>
      </p>
      <Button render={<Link to="/settings/providers" />} variant="outline" size="sm">
        <T>Open Providers</T>
      </Button>
    </div>
  );
}
export function WorkstreamAvailability() {
  const { status, organizerStatus } = useWorkstreams();
  const ids = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const gt = useGT();
  if (!status) return null;
  if (!ids.length || !operable.size)
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {ids.length ? (
          <T>This device can view workstreams but not sort them.</T>
        ) : (
          <T>Sorting paused: no connected machine is available to sort workstreams.</T>
        )}
      </p>
    );
  return organizerStatus?.state === "paused" ? (
    <p className="p-3 text-xs text-muted-foreground">{gt`Sorting paused: ${{ model: organizerStatus.model ?? "" }} is unavailable until ${{ time: organizerStatus.unavailableUntil ? formatUpcomingTimestamp(organizerStatus.unavailableUntil, timestampFormat) : gt`it recovers` }}`}</p>
  ) : null;
}
export function WorkstreamSwitch() {
  const { enabled, needsYou } = useWorkstreams();
  const view = useUiStateStore((s) => s.sidebarView);
  if (!enabled) return null;
  return (
    <>
      <WorkstreamEngine />
      <PendingDraftTags />
      <div className="mx-2 mb-1 flex shrink-0 gap-1 rounded-lg bg-secondary p-0.5" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === "threads"}
          className="flex-1 rounded-md px-2 py-1 text-xs font-medium aria-selected:bg-sidebar-row-active"
          onClick={() => setSidebarView("threads")}
        >
          <T>Threads</T>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "workstreams"}
          className="flex-1 rounded-md px-2 py-1 text-xs font-medium aria-selected:bg-sidebar-row-active"
          onClick={() => setSidebarView("workstreams")}
        >
          <T>Workstreams</T>{" "}
          {needsYou.length ? (
            <span className="rounded-full bg-warning/20 px-1 text-warning">{needsYou.length}</span>
          ) : null}
        </button>
      </div>
    </>
  );
}
export function WorkstreamSidebar({ onNewThread }: { onNewThread: () => void }) {
  const data = useWorkstreams();
  const canWrite = useWorkstreamWriteAccess();
  const pathname = useLocation({ select: (l) => l.pathname });
  const [query, setQuery] = useState("");
  const gt = useGT();
  const { setOpenMobile } = useSidebarMobile();
  const close = () => setOpenMobile(false);
  const filtered = data.workstreams.filter((w) =>
    `${w.name} ${w.threads.map((t) => t.title).join(" ")} ${w.prs.map((p) => p.snapshot?.title ?? "").join(" ")}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  if (data.status?.state === "unconfigured")
    return (
      <SidebarContent>
        <WorkstreamNull />
      </SidebarContent>
    );
  return (
    <SidebarContent
      fixedHeader={
        <div className="flex items-center gap-1 p-2">
          <Input
            type="search"
            aria-label={gt`Search workstreams`}
            placeholder={gt`Search workstreams`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`New thread`}
            disabled={!canWrite}
            onClick={onNewThread}
          >
            <SquarePenIcon />
          </Button>
        </div>
      }
    >
      <SidebarGroup>
        <WorkstreamAvailability />
        <Link
          to="/workstreams"
          onClick={close}
          className="flex items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-sidebar-row-hover"
        >
          <StateDot tone="you" />
          <span className="flex-1">
            <T>Needs you</T>
          </span>
          {data.needsYou.length}
        </Link>
        {(
          [
            ["working", gt`Working`],
            ["inactive", gt`Not active`],
            ["settled", gt`Settled`],
          ] as const
        ).map(([key, label]) => (
          <details key={key} open={key !== "settled"}>
            <summary className="cursor-pointer py-2 text-xs text-muted-foreground">
              {label} · {filtered.filter((w) => w.section === key).length}
            </summary>
            {filtered
              .filter((w) => w.section === key)
              .map((w) => (
                <Link
                  key={w.name}
                  to="/workstreams/$workstream"
                  params={{ workstream: w.name }}
                  onClick={close}
                  className="block rounded-md px-2 py-2 hover:bg-sidebar-row-hover data-[active=true]:bg-sidebar-row-active"
                  activeProps={{ className: "bg-sidebar-row-active" }}
                  data-active={
                    w.threads
                      .concat(w.automation)
                      .some((t) =>
                        isThreadRoutePathname(
                          pathname,
                          scopeThreadRef(t.environmentId, t.threadId),
                        ),
                      ) || undefined
                  }
                >
                  <div className="flex items-center gap-2 text-sm">
                    <StateDot tone={w.tone} />
                    <span className="flex-1 truncate">{w.name}</span>
                    <span className="text-xs text-muted-foreground">
                      <RelativeAge time={w.updatedAt} />
                    </span>
                  </div>
                  <div className="truncate pl-4 text-xs text-muted-foreground">
                    {w.lanes[0]?.title ?? gt`Nothing waiting on you`}
                  </div>
                </Link>
              ))}
            {key === "settled" ? (
              <p className="p-2 text-xs text-muted-foreground">
                <T>Older settled threads are in Threads → Settled.</T>
              </p>
            ) : null}
          </details>
        ))}
        <Link
          to="/workstreams/ungrouped"
          onClick={close}
          className="mt-2 rounded-md px-2 py-2 text-sm hover:bg-sidebar-row-hover"
        >
          <T>Ungrouped threads</T> · {data.ungrouped.length}
          <p className="text-xs text-muted-foreground">{gt`${{ work: data.ungrouped.filter((t) => !t.personal).length }} work · ${{ personal: data.ungrouped.filter((t) => t.personal).length }} personal chats`}</p>
        </Link>
      </SidebarGroup>
    </SidebarContent>
  );
}
export function useWorkstreamNavigation() {
  const navigate = useNavigate();
  return (name?: string) => {
    setSidebarView("workstreams");
    return name
      ? navigate({ to: "/workstreams/$workstream", params: { workstream: name } })
      : navigate({ to: "/workstreams" });
  };
}
