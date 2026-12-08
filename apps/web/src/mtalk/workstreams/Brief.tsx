import { useEffect, useRef, useState } from "react";
import { T, useGT } from "gt-react";
import {
  threadKey,
  coveredActivity,
  sameActivity,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomCommand } from "../../state/use-atom-command";
import { getClientSettings } from "../../hooks/useSettings";
import { Button } from "../../components/ui/button";
import { commands, useWorkstreamState } from "./state";
import { useWorkstreams } from "./hooks";
import { fillReply } from "./actionState";
import { Panel } from "./Page";
export function WorkstreamBrief({ workstream }: { workstream: Workstream }) {
  const data = useWorkstreams();
  const gt = useGT();
  const write = useAtomCommand(commands.briefWrite, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const attempted = useRef(false);
  const brief = data.briefs[workstream.name];
  const activity = coveredActivity(workstream.threads, workstream.prs);
  const refresh = async (manual: boolean) => {
    if (
      !getClientSettings().workstreamsEnabled ||
      workstream.section === "settled" ||
      !data.organizer ||
      data.status?.state !== "ready" ||
      busy
    )
      return;
    setBusy(true);
    const newest = workstream.threads
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 12);
    const result = await write({
      environmentId: data.organizer,
      input: {
        name: workstream.name,
        activity,
        digests: newest.flatMap((t) => {
          const d = data.digests.find((d) => threadKey(d) === threadKey(t));
          return d ? [d] : [];
        }),
        prs: workstream.prs,
        refresh: manual,
        unavailable: newest
          .filter((t) => !data.digests.some((d) => threadKey(d) === threadKey(t)))
          .map((t) => ({ environmentId: t.environmentId, threadId: t.threadId, title: t.title })),
      },
    });
    useWorkstreamState.setState((s) => ({
      briefs:
        result._tag === "Success" ? { ...s.briefs, [workstream.name]: result.value } : s.briefs,
      briefErrors: { ...s.briefErrors, [workstream.name]: result._tag !== "Success" },
    }));
    setBusy(false);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- first page open requests a missing brief after bounded digest context arrives
  useEffect(() => {
    if (
      attempted.current ||
      brief !== null ||
      !data.organizer ||
      workstream.threads
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 12)
        .some((t) => !data.digests.some((d) => threadKey(d) === threadKey(t))) ||
      data.status?.state !== "ready" ||
      workstream.section === "settled"
    )
      return;
    attempted.current = true;
    void refresh(false);
  }, [
    brief,
    data.organizer,
    data.digests,
    data.status?.state,
    workstream.threads,
    workstream.section,
    refresh,
  ]);
  const error = data.briefErrors[workstream.name];
  return (
    <Panel title={gt`Goal`}>
      <div className="space-y-3">
        {brief ? (
          <>
            <p className="text-base">{brief.goal}</p>
            <p className="text-sm text-muted-foreground">{brief.where}</p>
            <p className="text-sm text-muted-foreground">{gt`Then: ${{ next: brief.nextStep }}`}</p>
            <p className="text-xs text-muted-foreground">
              {brief.model} · {new Date(brief.writtenAt).toLocaleString()}
              {!sameActivity(brief.activity, activity) ? ` · ${gt`Updated since`}` : ""}
            </p>
            <div className="space-y-2">
              {brief.replies.map((r) => {
                const t = workstream.threads.find((t) => threadKey(t) === threadKey(r));
                return t?.reply && !t.waiting ? (
                  <div key={threadKey(r)} className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">{t.title}</span>
                    {r.suggestions.slice(0, 3).map((text) => (
                      <Button
                        key={text}
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          fillReply(
                            workstream.name,
                            scopeThreadRef(r.environmentId, r.threadId),
                            text,
                          )
                        }
                      >
                        {text}
                      </Button>
                    ))}
                  </div>
                ) : null;
              })}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            {busy ? gt`Writing brief…` : gt`No brief yet.`}
          </p>
        )}
        {workstream.threads.some(
          (t) => !data.digests.some((d) => threadKey(d) === threadKey(t)),
        ) ? (
          <p className="text-xs text-muted-foreground">
            <T>Some thread context is unavailable. Refresh uses the available threads.</T>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Couldn't refresh · Retry</T>
          </p>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={busy || data.status?.state !== "ready" || workstream.section === "settled"}
          onClick={() => {
            void refresh(true);
          }}
        >
          {error ? gt`Retry` : gt`Refresh`}
        </Button>
      </div>
    </Panel>
  );
}
