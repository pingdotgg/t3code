import { useWorkstreamAvailability } from "./availability";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { briefContext, briefWriteState, briefDigestsReady } from "./engineHelpers";
import { RelativeAge } from "./RelativeAge";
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
  const ids = useConnectedEnvironmentIds();
  const availability = useWorkstreamAvailability(
    data.organizer ?? workstream.threads[0]!.environmentId,
  );
  const write = useAtomCommand(commands.briefWrite, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const attempted = useRef(false);
  const brief = data.briefs[workstream.name];
  const activity = coveredActivity(workstream.threads, workstream.prs);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a workstream requests a read when its cached brief is stale
  useEffect(() => {
    useWorkstreamState.setState((s) => {
      if ((s.briefRechecks.get(workstream.name)?.remaining ?? 0) > 0) return s;
      return {
        briefRechecks: new Map(s.briefRechecks).set(workstream.name, {
          remaining: 1,
          nextAt: Date.now(),
          staleOnly: true,
        }),
      };
    });
  }, [workstream.name]);
  const refresh = useStableCallback(async (manual: boolean) => {
    if (
      !getClientSettings().workstreamsEnabled ||
      workstream.section === "settled" ||
      !data.organizer ||
      data.organizerStatus?.state !== "ready" ||
      (!brief && data.briefMissing.get(workstream.name) !== data.organizer) ||
      busy ||
      !availability.canOperate ||
      (!manual &&
        Date.now() - (useWorkstreamState.getState().briefAttempts.get(workstream.name) ?? 0) <
          600_000)
    )
      return;
    useWorkstreamState.setState((s) => ({
      briefAttempts: new Map(s.briefAttempts).set(workstream.name, Date.now()),
    }));
    setBusy(true);
    const newest = workstream.threads
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 12);
    const result = await write({
      environmentId: data.organizer,
      input: {
        name: workstream.name,
        activity,
        ...briefContext(newest, data.digests, ids),
        prs: workstream.prs,
        refresh: manual,
      },
    });
    useWorkstreamState.setState((s) =>
      briefWriteState(workstream.name, result._tag === "Success" ? result.value : null, s),
    );
    setBusy(false);
  });
  const digestsReady = briefDigestsReady(workstream.threads, data, ids);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- first page open requests a missing brief after bounded digest context arrives
  useEffect(() => {
    if (
      attempted.current ||
      brief !== null ||
      !data.organizer ||
      data.briefMissing.get(workstream.name) !== data.organizer ||
      !digestsReady ||
      data.organizerStatus?.state !== "ready" ||
      workstream.section === "settled"
    )
      return;
    attempted.current = true;
    void refresh(false);
  }, [
    brief,
    data.organizer,
    digestsReady,
    data.briefMissing,
    workstream.name,
    data.organizerStatus?.state,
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
              {brief.model} · <RelativeAge time={brief.writtenAt} />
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
                        size="sm-multiline"
                        variant="outline"
                        className="max-w-full shrink text-left"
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
          <>
            {data.goals[workstream.name] ? (
              <p className="text-base">{data.goals[workstream.name]}</p>
            ) : null}
            {busy ? <p className="text-sm text-muted-foreground">{gt`Writing brief…`}</p> : null}
          </>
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
        {availability.reason ? (
          <p className="text-xs text-muted-foreground">{availability.reason}</p>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={
            busy ||
            !data.organizer ||
            (!brief && data.briefMissing.get(workstream.name) !== data.organizer) ||
            !availability.canOperate ||
            data.organizerStatus?.state !== "ready" ||
            workstream.section === "settled"
          }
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
