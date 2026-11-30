import { useAtomValue } from "@effect/atom-react";
import { kinFailureText } from "@t3tools/client-runtime/kin/kinAnswers";
import {
  KIN_FOLLOW_UP_COPY,
  KIN_WATCH_COPY,
  KIN_WATCH_LOG_INTRO,
  kinWatchLimitFrom,
  kinWatchLimitLine,
  kinWatchLogDay,
  kinWatchLogDaySummary,
  kinWatchLogHeld,
  kinWatchLogLines,
  type KinWatchLogLine,
  kinWatchEmptyLine,
  kinFollowUpView,
} from "@t3tools/client-runtime/kin/kinWatches";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatKinWhen,
  KinRecordKey,
  type KinWatchesLogResult,
  type KinWatchLogLook,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAtomCommand } from "../../state/use-atom-command";
import { useKinMe } from "../KinProfileSheet";
import { kinClient } from "../kinClient";
import { kinRecordPlace } from "../kinPlaces";
import { useNowMinuteMs } from "../useKinClock";
import { useKinOwnerLevel } from "../useKinOwnerLevel";
import { useKinWorkZone } from "../useKinWork";
import {
  KinSettingsEmpty,
  KinSettingsLoadFailed,
  KinSettingsLoading,
  KinSettingsPage,
  KinSettingsRow,
  KinSettingsSection,
  KinSettingsShowAll,
} from "./KinSettingsLayout";
import type { KinSettingsTarget } from "./kinSettingsTarget";

const isRecordKey = Schema.is(KinRecordKey);
const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Settings → What Kin checked: today in full; Earlier adds the day before as one counted row that
 * opens in place. The host decides whose looks a reader sees, so a teammate's page holds only their
 * own things.
 */
export function KinWatchLogPage(props: KinSettingsTarget) {
  // Days added by Earlier, newest first.
  const [earlier, setEarlier] = useState<ReadonlyArray<string>>([]);
  return (
    <KinSettingsPage purpose={KIN_WATCH_LOG_INTRO}>
      <KinFollowUps {...props} />
      <KinWatchLogDay
        {...props}
        {...(earlier.length === 0 ? { onEarlier: (next: string) => setEarlier([next]) } : {})}
      />
      {earlier.length === 0 ? null : (
        <KinSettingsSection title={KIN_WATCH_COPY.earlier}>
          {earlier.map((day, index) => (
            <KinWatchLogEarlierDay
              key={day}
              {...props}
              day={day}
              {...(index === earlier.length - 1
                ? { onEarlier: (next: string) => setEarlier([...earlier, next]) }
                : {})}
            />
          ))}
        </KinSettingsSection>
      )}
    </KinSettingsPage>
  );
}

/** The one-time follow-ups agents promised, each with Stop for whoever may stop it. None: no part. */
function KinFollowUps(props: KinSettingsTarget) {
  const { environmentId, orgId } = props;
  const atom = kinClient.followUps({ environmentId, input: { orgId } });
  const result = useAtomValue(atom);
  const ownerLevel = useKinOwnerLevel(environmentId);
  const personId = useKinMe(environmentId, orgId);
  const { zone } = useKinWorkZone(props);
  const mayStop = useAtomValue(kinClient.stopFollowUp.permissionAtom(environmentId));
  const stop = useAtomCommand(kinClient.stopFollowUp, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const followUps = Option.getOrNull(AsyncResult.value(result))?.followUps ?? null;

  if (followUps === null)
    return AsyncResult.isFailure(result) ? (
      <KinSettingsSection title={KIN_FOLLOW_UP_COPY.title}>
        <KinSettingsLoadFailed onRetry={() => appAtomRegistry.refresh(atom)}>
          {KIN_FOLLOW_UP_COPY.unreadable}
        </KinSettingsLoadFailed>
      </KinSettingsSection>
    ) : null;
  if (followUps.length === 0) return null;

  const onStop = async (itemId: (typeof followUps)[number]["itemId"]) => {
    if (busy !== null) return;
    setBusy(itemId);
    setProblem(null);
    const done = await stop({ environmentId, input: { orgId, itemId } });
    setBusy(null);
    if (!AsyncResult.isSuccess(done))
      setProblem(kinFailureText(squashAtomCommandFailure(done), KIN_FOLLOW_UP_COPY.failed));
    appAtomRegistry.refresh(atom);
  };
  return (
    <KinSettingsSection title={KIN_FOLLOW_UP_COPY.title} problem={problem}>
      {followUps.map((followUp) => {
        const view = kinFollowUpView(
          followUp,
          { ownerLevel, personId },
          zone === null ? {} : { zone },
        );
        return (
          <KinSettingsRow
            key={view.itemId}
            wrap
            title={view.title}
            detail={view.lines.join(" ")}
            control={
              view.stop && mayStop ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy !== null}
                  aria-label={KIN_FOLLOW_UP_COPY.stopFor(view.title)}
                  aria-busy={busy === view.itemId || undefined}
                  onClick={() => void onStop(followUp.itemId)}
                >
                  {KIN_FOLLOW_UP_COPY.stop}
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </KinSettingsSection>
  );
}

/** One day's read of the log, kept on this device, and how to open what a look was about. */
function useKinWatchLogRead(props: KinSettingsTarget & { readonly day?: string }) {
  const { environmentId, orgId } = props;
  const [timeZone] = useState(zone);
  const atom = kinClient.watchLog({
    environmentId,
    input: { orgId, timeZone, ...(props.day === undefined ? {} : { day: props.day }) },
  });
  const result = useAtomValue(atom);
  const held = kinWatchLogHeld(`${environmentId}/${orgId}/${props.day ?? "today"}`, result);
  const navigate = useNavigate();
  const open = (look: KinWatchLogLook) => {
    const key = look.recordKey;
    if (key === null || !isRecordKey(key)) return {};
    const kind = look.kind === "invoice_paid" ? ("entry" as const) : ("task" as const);
    return {
      onOpen: () =>
        void navigate({ ...kinRecordPlace({ key, kind }), params: { environmentId, orgId } }),
    };
  };
  return {
    held,
    failed: AsyncResult.isFailure(result),
    retry: () => appAtomRegistry.refresh(atom),
    open,
  };
}

/** Kin's computer didn't answer: the list stays, with when it is from and Try again. */
function KinWatchLogNoAnswer(props: { readonly since: number; readonly onRetry: () => void }) {
  return (
    <KinSettingsLoadFailed onRetry={props.onRetry}>
      {KIN_WATCH_COPY.noAnswer(formatKinWhen(props.since, "time"))}
    </KinSettingsLoadFailed>
  );
}

/** A day's rows: what it says when empty or held by the daily limit, then each look or fold. */
function KinWatchLogDayRows(props: {
  readonly log: KinWatchesLogResult;
  readonly open: (look: KinWatchLogLook) => { readonly onOpen?: () => void };
  readonly empty: string | null;
}) {
  const lines = kinWatchLogLines(props.log.rows);
  const limitFrom = kinWatchLimitFrom(props.log.rows);
  return (
    <>
      {props.log.rows.length === 0 && props.empty !== null ? (
        <KinSettingsEmpty>{props.empty}</KinSettingsEmpty>
      ) : null}
      {limitFrom === null ? null : (
        <KinSettingsEmpty>{kinWatchLimitLine(limitFrom)}</KinSettingsEmpty>
      )}
      {lines.map((line) => (
        <KinWatchLogRowView
          key={line.row._tag === "look" ? line.row.look.lookId : `fold:${line.row.folded.at}`}
          line={line}
          open={props.open}
        />
      ))}
    </>
  );
}

// Each day reads its own page, so a look landing today redraws today's card alone.
function KinWatchLogDay(props: KinSettingsTarget & { readonly onEarlier?: (day: string) => void }) {
  const { environmentId, orgId } = props;
  const read = useKinWatchLogRead(props);
  const now = useNowMinuteMs();
  const ownerLevel = useKinOwnerLevel(environmentId);
  const followUps =
    Option.getOrNull(
      AsyncResult.value(useAtomValue(kinClient.followUps({ environmentId, input: { orgId } }))),
    )?.followUps.length ?? 0;
  const held = read.held;
  const title = held === null ? "Today" : kinWatchLogDay(held.log.day, now);

  if (held === null)
    return (
      <KinSettingsSection title={title}>
        {read.failed ? (
          <KinSettingsLoadFailed onRetry={read.retry}>
            {KIN_WATCH_COPY.unreadable}
          </KinSettingsLoadFailed>
        ) : (
          <KinSettingsLoading rows={4} />
        )}
      </KinSettingsSection>
    );

  const { log } = held;
  const { onEarlier } = props;
  return (
    <KinSettingsSection title={title}>
      {held.since === null ? null : <KinWatchLogNoAnswer since={held.since} onRetry={read.retry} />}
      <KinWatchLogDayRows
        log={log}
        open={read.open}
        empty={kinWatchEmptyLine(log, { ownerLevel, followUps })}
      />
      {onEarlier !== undefined && log.earlier !== null ? (
        <KinSettingsShowAll label={KIN_WATCH_COPY.earlier} onShow={() => onEarlier(log.earlier!)} />
      ) : null}
    </KinSettingsSection>
  );
}

/** An earlier day as one counted row, grey when Kin did nothing; it opens in place. */
function KinWatchLogEarlierDay(
  props: KinSettingsTarget & { readonly day: string; readonly onEarlier?: (day: string) => void },
) {
  const read = useKinWatchLogRead(props);
  const now = useNowMinuteMs();
  const [opened, setOpened] = useState(false);
  const held = read.held;
  const title = kinWatchLogDay(held?.log.day ?? props.day, now);
  if (held === null)
    return read.failed ? (
      <KinSettingsLoadFailed onRetry={read.retry}>
        {KIN_WATCH_COPY.unreadable}
      </KinSettingsLoadFailed>
    ) : (
      <KinSettingsLoading rows={1} />
    );
  const { log } = held;
  const summary = kinWatchLogDaySummary(log.rows);
  const { onEarlier } = props;
  return (
    <>
      <KinSettingsRow
        wrap
        title={summary.quiet ? <span className="text-muted-foreground">{title}</span> : title}
        detail={summary.line}
        openLabel={`${title}: ${summary.line}`}
        onOpen={() => setOpened(!opened)}
      />
      {held.since === null ? null : <KinWatchLogNoAnswer since={held.since} onRetry={read.retry} />}
      {opened ? (
        <div className="divide-y divide-border/50 ps-6">
          <KinWatchLogDayRows log={log} open={read.open} empty={null} />
        </div>
      ) : null}
      {onEarlier === undefined ? null : log.earlier === null ? (
        <KinSettingsEmpty>{KIN_WATCH_COPY.noEarlier}</KinSettingsEmpty>
      ) : (
        <KinSettingsShowAll label={KIN_WATCH_COPY.earlier} onShow={() => onEarlier(log.earlier!)} />
      )}
    </>
  );
}

/** A look, linked to its thing; or a fold of nothing-new looks that opens to its list. */
function KinWatchLogRowView(props: {
  readonly line: KinWatchLogLine;
  readonly open: (look: KinWatchLogLook) => { readonly onOpen?: () => void };
}) {
  const [unfolded, setUnfolded] = useState(false);
  const { row, title, detail } = props.line;
  if (row._tag === "look")
    return <KinSettingsRow wrap title={title} detail={detail} {...props.open(row.look)} />;
  const looks = kinWatchLogLines(row.folded.looks.map((look) => ({ _tag: "look", look }) as const));
  return (
    <>
      <KinSettingsRow wrap title={title} detail={detail} onOpen={() => setUnfolded(!unfolded)} />
      {unfolded ? (
        <div className="divide-y divide-border/50 ps-6">
          {looks.map((look) => (
            <KinSettingsRow
              key={look.row._tag === "look" ? look.row.look.lookId : look.title}
              wrap
              title={<span className="font-normal">{look.title}</span>}
              detail={look.detail}
              {...(look.row._tag === "look" ? props.open(look.row.look) : {})}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}
