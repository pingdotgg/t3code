import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BotIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CpuIcon,
  FolderIcon,
  PlusIcon,
  SearchIcon,
  UserRoundIcon,
} from "lucide-react";
import { useState } from "react";

import { useCaptainsStore } from "../../capy/captainsStore";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { cn } from "../../lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { compactAge } from "../../capy/compactAge";
import { CaptainAvatar } from "./CaptainAvatar";
import {
  CapyBadge,
  CapyEmpty,
  CapyFilterChip,
  CapyGroup,
  CapyIconButton,
  CapyPageHeader,
  CapyPageShell,
  CapyRow,
  CapyScroll,
  CapySegmented,
  CapyToolbar,
} from "./CapyPage";

type ThreadsView = "mine" | "all" | "archived";

function isSettled(thread: EnvironmentThreadShell): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

function isAutomation(thread: EnvironmentThreadShell): boolean {
  return thread.workflowRun !== null || thread.delegatedFrom !== null;
}

function ThreadStatusGlyph({ thread }: { thread: EnvironmentThreadShell }) {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return <CircleDotIcon className="size-3.5 text-primary" />;
  }
  if (thread.runtime !== null) {
    return <CircleDashedIcon className="size-3.5 animate-spin text-warning" />;
  }
  if (isSettled(thread)) return <CircleCheckIcon className="size-3.5 text-success" />;
  return <CircleDashedIcon className="size-3.5 text-muted-foreground" />;
}

/** Capy's Threads page: every thread, grouped into Captains, active threads and Settled. */
export function ThreadsPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const captains = useCaptainsStore((state) => state.captains);
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();
  const [view, setView] = useState<ThreadsView>("mine");
  const [hideAutomations, setHideAutomations] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");

  const projectTitle = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const normalizedQuery = query.trim().toLowerCase();
  const visible = threads
    .filter((thread) => thread.archivedAt === null)
    .filter((thread) => !(view === "mine" && hideAutomations && isAutomation(thread)))
    .filter((thread) =>
      normalizedQuery ? thread.title.toLowerCase().includes(normalizedQuery) : true,
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const captainThreads = visible.filter((thread) => captains[keyOf(thread)] !== undefined);
  const rest = visible.filter((thread) => captains[keyOf(thread)] === undefined);
  const active = rest.filter((thread) => !isSettled(thread));
  const settled = rest.filter(isSettled);

  const open = (thread: EnvironmentThreadShell) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.id },
    });

  const renderRow = (thread: EnvironmentThreadShell) => {
    const captain = captains[keyOf(thread)];
    const project = projectTitle.get(`${thread.environmentId}:${thread.projectId}`);
    const unread = thread.hasPendingApprovals || thread.hasPendingUserInput;
    return (
      <CapyRow
        key={keyOf(thread)}
        onClick={() => open(thread)}
        leading={
          captain ? (
            <CaptainAvatar
              name={captain.name}
              avatar={captain.avatar}
              className="size-4 text-3xs"
            />
          ) : (
            <ThreadStatusGlyph thread={thread} />
          )
        }
        trailing={
          <>
            {project ? <CapyBadge icon={FolderIcon}>{project}</CapyBadge> : null}
            {thread.modelSelection ? (
              <CapyBadge icon={CpuIcon}>{String(thread.modelSelection.model)}</CapyBadge>
            ) : null}
            <span className="w-10 text-right tabular-nums">{compactAge(thread.updatedAt)}</span>
          </>
        }
      >
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {thread.id
            .replace(/[^a-z0-9]/gi, "")
            .slice(-5)
            .toUpperCase()}
        </span>
        <span className="truncate text-foreground">{captain ? captain.name : thread.title}</span>
        {captain ? <span className="truncate text-muted-foreground">{thread.title}</span> : null}
        {unread ? <span className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
      </CapyRow>
    );
  };

  return (
    <CapyPageShell>
      <CapyPageHeader
        title={gt`Threads`}
        actions={
          <>
            <CapyIconButton
              label={gt`Search threads`}
              icon={SearchIcon}
              active={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            />
            <CapyIconButton
              label={gt`New thread`}
              icon={PlusIcon}
              onClick={() => {
                if (defaultProjectRef) void handleNewThread(defaultProjectRef);
              }}
            />
          </>
        }
      />
      <CapyToolbar>
        <CapySegmented<ThreadsView>
          value={view}
          onChange={(next) => {
            if (next === "archived") {
              void navigate({ to: "/settings/archived" });
              return;
            }
            setView(next);
          }}
          options={[
            { value: "mine", label: gt`My threads` },
            { value: "all", label: gt`All threads` },
            { value: "archived", label: gt`Archived` },
          ]}
        />
        {searchOpen ? (
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Search threads`}
            className="h-8 rounded-md border border-border bg-card px-3 text-ui outline-none focus:ring-1 focus:ring-ring focus:ring-inset"
          />
        ) : null}
        <div className="flex flex-wrap gap-1.5">
          <CapyFilterChip
            icon={UserRoundIcon}
            field={gt`Participants`}
            operator={gt`is`}
            value={view === "mine" ? gt`Me` : gt`Anyone`}
          />
          {view === "mine" && hideAutomations ? (
            <CapyFilterChip
              icon={BotIcon}
              field={gt`Automations`}
              operator={gt`are`}
              value={gt`Hidden`}
              onRemove={() => setHideAutomations(false)}
            />
          ) : null}
        </div>
      </CapyToolbar>
      <CapyScroll>
        {visible.length === 0 ? (
          <CapyEmpty>{normalizedQuery ? gt`No threads match` : gt`No threads yet`}</CapyEmpty>
        ) : null}
        {captainThreads.length > 0 ? (
          <CapyGroup title={gt`Captains`} count={captainThreads.length}>
            {captainThreads.map(renderRow)}
          </CapyGroup>
        ) : null}
        {active.length > 0 ? (
          <CapyGroup title={gt`Threads`} count={active.length}>
            {active.map(renderRow)}
          </CapyGroup>
        ) : null}
        {settled.length > 0 ? (
          <CapyGroup title={gt`Settled`} count={settled.length} defaultOpen={false}>
            <div className={cn("flex flex-col")}>{settled.map(renderRow)}</div>
          </CapyGroup>
        ) : null}
      </CapyScroll>
    </CapyPageShell>
  );
}
