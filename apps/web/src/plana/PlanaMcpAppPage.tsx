import { AppWindowIcon, Building2Icon, RefreshCwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useClientSettings } from "../hooks/useSettings";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import {
  keepAliveFrameKeys,
  nextFramePool,
  visibleWorkspaceMcpPage,
  type PooledMcpAppFrame,
} from "./mcpAppFramePool";
import { StandaloneMcpAppFrame } from "./StandaloneMcpAppFrame";
import { fetchWorkspaceMcpApps, useWorkspaceMcpAppsState } from "./workspaceMcpApps";

function WorkspaceMcpAppIcon({ icon, className }: { icon: string; className?: string }): ReactNode {
  return icon === "building-2" ? (
    <Building2Icon className={className} />
  ) : (
    <AppWindowIcon className={className} />
  );
}

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain labels */
export function PlanaMcpAppPage({ slug }: { readonly slug: string }): ReactNode {
  const state = useWorkspaceMcpAppsState();
  const hiddenApps = useClientSettings((settings) => settings.planaHiddenApps);
  const page = visibleWorkspaceMcpPage(state.pages, slug, hiddenApps);
  const [framePool, setFramePool] = useState<ReadonlyArray<PooledMcpAppFrame>>([]);
  const nextPool = nextFramePool(framePool, page, keepAliveFrameKeys(state.pages, hiddenApps));
  if (nextPool !== framePool) setFramePool(nextPool);
  const activeItem =
    state.activeItem && page && state.activeItem.appSlug === page.slug ? state.activeItem : null;
  const contentArea = workspaceAreaProps("home", 1, page?.label ?? "Plana");

  if (!state.loaded && state.loading) {
    return (
      <SidebarInset {...contentArea} role="main" className="h-dvh min-h-0 overflow-hidden">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
          <Spinner className="size-5" />
          <span>Hämtar MCP-Apps via resources/list…</span>
        </div>
      </SidebarInset>
    );
  }

  if (!page) {
    return (
      <SidebarInset {...contentArea} role="main" className="h-dvh min-h-0 overflow-hidden">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
          <p>MCP-Appen "{slug}" hittades inte.</p>
          <Button onClick={() => void fetchWorkspaceMcpApps(true)} size="sm" variant="outline">
            Uppdatera appar
          </Button>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-2">
            <WorkspaceMcpAppIcon icon={page.icon} className="size-4 text-muted-foreground" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              {activeItem ? `${activeItem.label} · ${page.label}` : page.label}
            </h1>
            <Badge size="sm" variant="secondary">
              MCP-App
            </Badge>
          </div>
          <Button
            onClick={() => void fetchWorkspaceMcpApps(true)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon className="size-3.5" />
            Synka
          </Button>
        </header>

        {nextPool.map((entry) => {
          const pooledPage = state.pages.find((candidate) => candidate.uiUrl === entry.key);
          if (!pooledPage) return null;
          const visible = entry.key === page.uiUrl;
          return (
            <div
              key={entry.key}
              className={visible ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
            >
              <StandaloneMcpAppFrame
                page={pooledPage}
                activeItem={visible ? activeItem : null}
                visible={visible}
              />
            </div>
          );
        })}
      </div>
    </SidebarInset>
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
