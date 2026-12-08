import { WorkstreamColumns } from "./Layout";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { RelativeAge } from "./RelativeAge";
import { useWorkstreamState } from "./state";
import { useWorkstreamAvailability } from "./availability";
import { WorkstreamBrief } from "./Brief";
import {
  WorkstreamHeaderActions,
  Moves,
  ThreadComposer,
  AskWorkstream,
  BabysitPrs,
  ThreadControls,
} from "./Actions";
import { Link, Navigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import type { WorkstreamThread, ThreadPullRequestLink } from "@t3tools/contracts";
import {
  threadKey,
  readWorkstreamTag,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { SidebarInset, SidebarTrigger } from "../../components/ui/sidebar";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useWorkstreams } from "./hooks";
import { StateDot, WorkstreamNull, WorkstreamAvailability } from "./Chrome";
import { OrganizeDialog } from "./OrganizeDialog";

export function Panel({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-lg border bg-card p-4 wrap-anywhere">
      <h2 className="mb-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}
export function ThreadLink({
  thread,
  children,
}: {
  thread: WorkstreamThread;
  children?: ReactNode;
}) {
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.threadId))}
      className="hover:underline"
    >
      {children ?? thread.title}
    </Link>
  );
}
export function PrState({ pr }: { pr: ThreadPullRequestLink }) {
  const gt = useGT();
  const s = pr.snapshot;
  const labels = !s
    ? [gt`Not loaded yet`]
    : [
        s.state === "merged"
          ? gt`Merged`
          : s.state === "closed"
            ? gt`Closed without merging`
            : s.isDraft
              ? gt`Draft`
              : gt`Open`,
        s.reviewDecision === "approved"
          ? gt`Approved`
          : s.reviewDecision === "changes-requested"
            ? gt`Changes requested`
            : "",
        s.checksState === "failing"
          ? gt`Failing checks`
          : s.checksState === "pending"
            ? gt`Checks running`
            : s.checksState === "passing"
              ? gt`Checks passed`
              : "",
        s.mergeability === "conflicting" ? gt`Conflicts` : "",
      ];
  return (
    <span className="text-xs text-muted-foreground">{labels.filter(Boolean).join(" · ")}</span>
  );
}
function PrRows({
  prs,
  automation = [],
}: {
  prs: readonly ThreadPullRequestLink[];
  automation?: readonly WorkstreamThread[];
}) {
  const { now } = useWorkstreams();
  const gt = useGT();
  return (
    <div className="divide-y">
      {prs.map((p) => (
        <div
          key={`${p.host}/${p.repository}#${p.number}`}
          className="flex flex-wrap items-baseline gap-2 py-2"
        >
          <a
            href={p.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 flex-1 text-sm hover:underline"
          >
            #{p.number} · {p.snapshot?.title ?? p.repository}
          </a>
          <PrState pr={p} />
          {automation
            .filter((t) =>
              t.pullRequests.some(
                (q) => q.host === p.host && q.repository === p.repository && q.number === p.number,
              ),
            )
            .map((t) => (
              <span key={threadKey(t)} className="w-full text-xs text-muted-foreground">
                <ThreadLink thread={t}>{gt`Automation: ${{ title: t.title }}`}</ThreadLink>
              </span>
            ))}
          {p.snapshot && now - Date.parse(p.snapshot.syncedAt) > 3600_000 ? (
            <span className="text-xs text-muted-foreground">{gt`Checked ${{ time: formatRelativeTimeLabel(p.snapshot.syncedAt, now) }}`}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
function Lanes({ workstream }: { workstream: Workstream }) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  const steps = [
    gt`Investigate`,
    gt`Dive`,
    gt`Architect`,
    gt`Full send`,
    gt`Babysit`,
    gt`Follow-ups`,
  ];
  const laneColors = {
    you: "text-warning",
    blocked: "text-destructive",
    moving: "text-success",
    idle: "text-info",
    done: "text-muted-foreground",
  };
  const tones = {
    you: gt`Waiting on you`,
    blocked: gt`Blocked`,
    moving: gt`Moving`,
    idle: gt`Idle`,
    done: gt`Done`,
  };
  return (
    <Panel title={gt`Where it is`}>
      <div className="grid grid-cols-6 gap-2 text-center text-3xs text-muted-foreground">
        {steps.map((s) => (
          <span key={s} className="truncate" aria-label={s}>
            {s}
          </span>
        ))}
      </div>
      <div className="divide-y">
        {workstream.lanes.slice(0, all ? undefined : 8).map((lane) => (
          <div key={lane.key} className="py-3">
            <div className="flex items-center gap-2 text-sm">
              <StateDot tone={lane.tone} />
              <span>{lane.title}</span>
              {lane.pr ? (
                <a
                  href={lane.pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-muted-foreground"
                >
                  #{lane.pr.number}
                </a>
              ) : null}
            </div>
            <div
              className="my-2 grid grid-cols-6"
              role="img"
              aria-label={`${lane.title}: ${steps[lane.step]}, ${tones[lane.tone]}`}
            >
              {steps.map((s, i) => (
                <div key={s} className="relative flex h-5 items-center justify-center">
                  <span className="absolute inset-x-0 top-1/2 border-t border-border" />
                  <span
                    className={`relative z-1 rounded-full ${i === lane.step ? `size-3 border-2 border-current bg-card ${laneColors[lane.tone]}` : "size-1.5 bg-muted-foreground/40"}`}
                  />
                  {i === lane.step ? (
                    <span className="absolute top-5 text-3xs text-muted-foreground">
                      {tones[lane.tone]}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      {!all && workstream.lanes.length > 8 ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setAll(true)}
        >{gt`Show ${{ count: workstream.lanes.length - 8 }} more`}</Button>
      ) : null}
    </Panel>
  );
}
function ThreadRows({
  threads,
  selectable = false,
  name,
}: {
  threads: readonly WorkstreamThread[];
  selectable?: boolean;
  name?: string;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [moving, setMoving] = useState<readonly WorkstreamThread[] | null>(null);
  return (
    <>
      <div className="divide-y">
        {threads.map((t) => {
          const placement = data.status?.placements.find(
            (p) => threadKey(p) === threadKey(t) && p.name === readWorkstreamTag(t.tags),
          );
          const via = placement?.via
            ? data.threads.find((t) => threadKey(t) === threadKey(placement.via!))
            : undefined;
          const shared = via
            ? t.pullRequests.find((p) =>
                via.pullRequests.some(
                  (q) =>
                    q.host === p.host && q.repository === p.repository && q.number === p.number,
                ),
              )
            : undefined;
          const reason = t.tags.some((tag) => tag.startsWith("ws:"))
            ? readWorkstreamTag(t.tags) === null
              ? gt`You removed it`
              : gt`You added it`
            : placement?.reason === "model"
              ? gt`Sorted by ${{ model: placement.model }}`
              : placement?.reason === "rule"
                ? placement.rule === "branch"
                  ? gt`Same branch`
                  : placement.rule === "pr" && shared
                    ? gt`Shares #${{ number: shared.number }}`
                    : placement.rule === "launch" && via && (!via.excluded || via.movedAway)
                      ? gt`Launched by ${{ title: via.title }}`
                      : gt`Sorted automatically`
                : typeof readWorkstreamTag(t.tags) === "string"
                  ? gt`Sorted automatically`
                  : gt`Ungrouped`;
          return (
            <div
              key={threadKey(t)}
              className="flex flex-wrap items-center gap-2 py-2 data-[offline=true]:opacity-50"
              data-offline={
                data.environments.presentationById.get(t.environmentId)?.connection.phase !==
                  "connected" || undefined
              }
            >
              {selectable ? (
                <Checkbox
                  aria-label={gt`Select ${{ title: t.title }}`}
                  checked={selected.includes(threadKey(t))}
                  onCheckedChange={(checked) =>
                    setSelected(
                      checked
                        ? [...selected, threadKey(t)]
                        : selected.filter((k) => k !== threadKey(t)),
                    )
                  }
                />
              ) : null}
              <div className="min-w-0 flex-1 text-sm">
                <ThreadLink thread={t} />
                <p className="text-xs text-muted-foreground">
                  {data.environments.presentationById.get(t.environmentId)?.entry.target.label ??
                    gt`Unknown machine`}{" "}
                  · {reason}
                  {t.snoozed ? ` · ${gt`Snoozed`}` : ""} · <RelativeAge time={t.updatedAt} />
                </p>
              </div>
              <ThreadControls thread={t} {...(name ? { name } : {})} />
              <MoveButton thread={t} selectable={selectable} onClick={() => setMoving([t])} />
            </div>
          );
        })}
      </div>
      {selected.length ? (
        <Button
          size="sm"
          disabled={!threads.some((t) => selected.includes(threadKey(t)) && t.automaticEligible)}
          onClick={() => setMoving(threads.filter((t) => selected.includes(threadKey(t))))}
        >
          <T>Add selected to workstream</T>
        </Button>
      ) : null}
      {moving ? (
        <OrganizeDialog
          threads={moving}
          close={() => {
            setMoving(null);
            setSelected([]);
          }}
        />
      ) : null}
    </>
  );
}
function MoveButton({
  thread,
  selectable,
  onClick,
}: {
  thread: WorkstreamThread;
  selectable: boolean;
  onClick: () => void;
}) {
  const a = useWorkstreamAvailability(thread.environmentId);
  const gt = useGT();
  return (
    <span aria-description={a.reason ?? undefined}>
      <Button size="sm" variant="ghost" disabled={!a.canOperate} onClick={onClick}>
        {selectable ? gt`Add to workstream` : gt`Move`}
      </Button>
    </span>
  );
}
function Recent({ workstream }: { workstream: Workstream }) {
  const events = [
    ...workstream.threads.map((t) => ({ key: threadKey(t), title: t.title, time: t.updatedAt })),
    ...workstream.prs.map((p) => ({
      key: p.url,
      title: `#${p.number} ${p.snapshot?.title ?? ""}`,
      time: p.snapshot?.updatedAt ?? p.linkedAt,
    })),
  ].sort((a, b) => b.time.localeCompare(a.time));
  return (
    <Panel title={<T>Recent</T>}>
      <ul>
        {events.slice(0, 12).map((e) => (
          <li key={e.key} className="flex gap-3 py-1 text-xs">
            <span className="shrink-0 text-muted-foreground">
              <RelativeAge time={e.time} />
            </span>
            <span>{e.title}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
export function WorkstreamPage({
  name,
  ungrouped = false,
}: {
  name?: string;
  ungrouped?: boolean;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const [rename, setRename] = useState<readonly WorkstreamThread[] | null>(null);
  const w = data.workstreams.find((w) => w.name === name);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the page's workstream as sidebar context after opening any member or automation thread
  useEffect(() => {
    if (data.enabled) useWorkstreamState.setState({ activeName: name ?? null });
  }, [data.enabled, name]);
  const title = name ?? (ungrouped ? gt`Ungrouped threads` : gt`Needs you`);
  if (!data.enabled) return <Navigate to="/" replace />;
  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden">
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b px-3">
        <SidebarTrigger />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
        {w ? <WorkstreamHeaderActions workstream={w} /> : null}
        {w ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!w.threads.some((t) => t.automaticEligible)}
            onClick={() => setRename(w.threads)}
          >
            <T>Rename</T>
          </Button>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both p-3 sm:p-5">
        <div className="mx-auto min-w-0 max-w-6xl space-y-4">
          {data.status?.state === "unconfigured" ? (
            <WorkstreamNull />
          ) : (
            <>
              <WorkstreamAvailability />
              {name ? (
                w ? (
                  <>
                    <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                      {[...new Set(w.threads.map((t) => t.project))].map((p) => (
                        <span key={p}>{p}</span>
                      ))}
                      <span>{gt`${{ count: w.threads.length }} threads · ${{ prs: w.prs.length }} PRs`}</span>
                    </div>
                    <WorkstreamBrief key={w.name} workstream={w} />
                    {w.lanes.length ? <Lanes workstream={w} /> : null}
                    <WorkstreamColumns>
                      <div className="min-w-0 space-y-4">
                        <Panel title={gt`To pick it back up`}>
                          <Moves threads={w.threads} name={w.name} />
                          <BabysitPrs workstream={w} />
                        </Panel>
                        {w.prs.length ? (
                          <Panel title={gt`PRs`}>
                            <PrRows prs={w.prs} automation={w.automation} />
                          </Panel>
                        ) : null}
                        <Panel title={gt`Threads`}>
                          <ThreadRows threads={w.threads} name={w.name} />
                        </Panel>
                      </div>
                      <div className="min-w-0 space-y-4">
                        <AskWorkstream workstream={w} />
                        <ThreadComposer workstream={w} />
                        <Recent workstream={w} />
                      </div>
                    </WorkstreamColumns>
                  </>
                ) : (
                  <Panel title={gt`Workstream unavailable`}>
                    <p className="text-sm text-muted-foreground">
                      <T>Not found among loaded threads.</T>
                    </p>
                    <Link to="/workstreams">
                      <T>Back to the list</T>
                    </Link>
                  </Panel>
                )
              ) : ungrouped ? (
                <>
                  <Panel title={gt`Work`}>
                    <ThreadRows selectable threads={data.ungrouped.filter((t) => !t.personal)} />
                  </Panel>
                  <Panel title={gt`Personal chats`}>
                    <ThreadRows selectable threads={data.ungrouped.filter((t) => t.personal)} />
                  </Panel>
                </>
              ) : (
                <>
                  <Panel title={gt`Threads waiting on you`}>
                    <Moves threads={data.needsYou} />
                    {!data.needsYou.length ? (
                      <p className="text-sm text-muted-foreground">
                        <T>Nothing is waiting on you.</T>
                      </p>
                    ) : null}
                  </Panel>
                  <Panel title={gt`Your PRs nobody is working on`}>
                    <BabysitPrs />
                  </Panel>
                </>
              )}
            </>
          )}
        </div>
      </div>
      {rename && name ? (
        <OrganizeDialog threads={rename} rename={name} close={() => setRename(null)} />
      ) : null}
    </SidebarInset>
  );
}
