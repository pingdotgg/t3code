import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { KIN_RETRY, kinFailureText } from "@t3tools/client-runtime/kin/kinAnswers";
import { kinFeedViewer } from "@t3tools/client-runtime/kin/kinChatFeed";
import { kinIsDealKey } from "@t3tools/client-runtime/kin/kinDeals";
import {
  KIN_FOLLOW_UP_COPY,
  KIN_WATCH_COPY,
  KIN_WATCH_LOG_INTRO,
  KIN_WATCH_LOG_TITLE,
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
  EnvironmentId,
  formatKinWhen,
  KinOrgId,
  KinRecordKey,
  type KinWatchesLogResult,
  type KinWatchLogLook,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinWorkFrame, KinWorkLoading } from "./components/KinWorkPieces";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { useKinIsOwnerLevel } from "./state/kinChatOnly";
import { kinClient } from "./state/kinClient";
import { useKinHostAt } from "./state/useKinHost";
import { useKinWorkZone, type KinWorkTarget } from "./state/useKinWork";

export type KinWatchLogParams = { readonly environmentId: string; readonly orgId: string };

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const isRecordKey = Schema.is(KinRecordKey);
const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * What Kin checked, from Settings or a watch line: today in full; Earlier adds the day before as
 * one counted row that opens in place. The host decides whose looks a reader sees.
 */
export function KinWatchLogScreen({ route }: StaticScreenProps<KinWatchLogParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  // Days added by Earlier, newest first.
  const [earlier, setEarlier] = useState<ReadonlyArray<string>>([]);
  return (
    <KinWorkFrame title={KIN_WATCH_LOG_TITLE} onBack={() => navigation.goBack()}>
      <Text textRole="footnote" className="px-4 text-foreground-muted">
        {KIN_WATCH_LOG_INTRO}
      </Text>
      {environmentId === null || orgId === null ? null : (
        <>
          <KinFollowUps environmentId={environmentId} orgId={orgId} />
          <KinWatchLogDay
            environmentId={environmentId}
            orgId={orgId}
            {...(earlier.length === 0 ? { onEarlier: (next: string) => setEarlier([next]) } : {})}
          />
          {earlier.length === 0 ? null : (
            <ListSection title={KIN_WATCH_COPY.earlier}>
              {earlier.map((day, index) => (
                <KinWatchLogEarlierDay
                  key={day}
                  environmentId={environmentId}
                  orgId={orgId}
                  day={day}
                  {...(index === earlier.length - 1
                    ? { onEarlier: (next: string) => setEarlier([...earlier, next]) }
                    : {})}
                />
              ))}
            </ListSection>
          )}
        </>
      )}
    </KinWorkFrame>
  );
}

/** The one-time follow-ups agents promised, each with Stop for whoever may stop it. None: no part. */
function KinFollowUps(props: KinWorkTarget) {
  const { environmentId, orgId } = props;
  const atom = kinClient.followUps({ environmentId, input: { orgId } });
  const result = useAtomValue(atom);
  const ownerLevel = useKinIsOwnerLevel(environmentId);
  const host = useKinHostAt(environmentId);
  const { personId } = kinFeedViewer(
    host._tag === "host" && host.probe._tag === "ready" ? host.probe.orgs : null,
    orgId,
  );
  const { zone } = useKinWorkZone(props);
  const mayStop = useAtomValue(kinClient.stopFollowUp.permissionAtom(environmentId));
  const stop = useAtomCommand(kinClient.stopFollowUp, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const followUps = Option.getOrNull(AsyncResult.value(result))?.followUps ?? null;

  if (followUps === null)
    return AsyncResult.isFailure(result) ? (
      <ListSection title={KIN_FOLLOW_UP_COPY.title}>
        <KinLoadFailed
          variant="card"
          title={KIN_FOLLOW_UP_COPY.unreadable}
          cause={result}
          onRetry={() => appAtomRegistry.refresh(atom)}
        />
      </ListSection>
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
    <ListSection title={KIN_FOLLOW_UP_COPY.title}>
      {followUps.map((followUp) => {
        const view = kinFollowUpView(
          followUp,
          { ownerLevel, personId },
          zone === null ? {} : { zone },
        );
        return (
          <View key={view.itemId} className="bg-grouped-card">
            <ListRowLayout
              label={view.title}
              description={view.lines.join(" ")}
              accessory={
                view.stop && mayStop ? (
                  <Button
                    tone="outline"
                    size="compact"
                    label={KIN_FOLLOW_UP_COPY.stop}
                    accessibilityLabel={KIN_FOLLOW_UP_COPY.stopFor(view.title)}
                    loading={busy === view.itemId}
                    disabled={busy !== null && busy !== view.itemId}
                    onPress={() => void onStop(followUp.itemId)}
                  />
                ) : undefined
              }
            />
          </View>
        );
      })}
      {problem === null ? null : (
        <Text accessibilityRole="alert" className="px-4 py-2 text-sm text-danger-foreground">
          {problem}
        </Text>
      )}
    </ListSection>
  );
}

/** One day's read of the log, kept on this device, and how to open what a look was about. */
function useKinWatchLogRead(props: KinWorkTarget & { readonly day?: string }) {
  const { environmentId, orgId } = props;
  const navigation = useNavigation();
  const [timeZone] = useState(zone);
  const atom = kinClient.watchLog({
    environmentId,
    input: { orgId, timeZone, ...(props.day === undefined ? {} : { day: props.day }) },
  });
  const result = useAtomValue(atom);
  const open = (look: KinWatchLogLook) => {
    const key = look.recordKey;
    if (key === null || !isRecordKey(key)) return undefined;
    return () =>
      kinIsDealKey(key)
        ? navigation.navigate("KinDeal", { environmentId, orgId, deal: key })
        : navigation.navigate("KinWorkItem", { environmentId, orgId, task: key });
  };
  return {
    held: kinWatchLogHeld(`${environmentId}/${orgId}/${props.day ?? "today"}`, result),
    result,
    retry: () => appAtomRegistry.refresh(atom),
    open,
  };
}

/** Kin's computer didn't answer: the list stays, with when it is from and Try again. */
function KinWatchLogNoAnswer(props: { readonly since: number; readonly onRetry: () => void }) {
  return (
    <ListActionRow
      label={KIN_WATCH_COPY.noAnswer(formatKinWhen(props.since, "time"))}
      labelWholeWords
      description={KIN_RETRY}
      onPress={props.onRetry}
    />
  );
}

/** A day's rows: what it says when empty or held by the daily limit, then each look or fold. */
function KinWatchLogDayRows(props: {
  readonly log: KinWatchesLogResult;
  readonly open: (look: KinWatchLogLook) => (() => void) | undefined;
  readonly empty: string | null;
}) {
  const lines = kinWatchLogLines(props.log.rows);
  const limitFrom = kinWatchLimitFrom(props.log.rows);
  return (
    <>
      {props.log.rows.length === 0 && props.empty !== null ? (
        <View className="bg-grouped-card">
          <ListRowLayout label={props.empty} />
        </View>
      ) : null}
      {limitFrom === null ? null : (
        <View className="bg-grouped-card">
          <ListRowLayout label={kinWatchLimitLine(limitFrom)} />
        </View>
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

// Each day reads its own page, so a look landing today redraws today's section alone.
function KinWatchLogDay(props: KinWorkTarget & { readonly onEarlier?: (day: string) => void }) {
  const { environmentId, orgId } = props;
  const read = useKinWatchLogRead(props);
  const now = useNowMinuteMs();
  const ownerLevel = useKinIsOwnerLevel(environmentId);
  const followUps =
    Option.getOrNull(
      AsyncResult.value(useAtomValue(kinClient.followUps({ environmentId, input: { orgId } }))),
    )?.followUps.length ?? 0;
  const { held, result } = read;
  const title = held === null ? "Today" : kinWatchLogDay(held.log.day, now);

  if (held === null)
    return (
      <ListSection title={title}>
        {AsyncResult.isFailure(result) ? (
          <KinLoadFailed
            variant="card"
            title={KIN_WATCH_COPY.unreadable}
            cause={result}
            onRetry={read.retry}
          />
        ) : (
          <KinWorkLoading label={KIN_WATCH_LOG_TITLE} />
        )}
      </ListSection>
    );

  const { log } = held;
  const { onEarlier } = props;
  return (
    <ListSection title={title}>
      {held.since === null ? null : <KinWatchLogNoAnswer since={held.since} onRetry={read.retry} />}
      <KinWatchLogDayRows
        log={log}
        open={read.open}
        empty={kinWatchEmptyLine(log, { ownerLevel, followUps })}
      />
      {onEarlier !== undefined && log.earlier !== null ? (
        <ListActionRow label={KIN_WATCH_COPY.earlier} onPress={() => onEarlier(log.earlier!)} />
      ) : null}
    </ListSection>
  );
}

/** An earlier day as one counted row, grey when Kin did nothing; it opens in place. */
function KinWatchLogEarlierDay(
  props: KinWorkTarget & { readonly day: string; readonly onEarlier?: (day: string) => void },
) {
  const read = useKinWatchLogRead(props);
  const now = useNowMinuteMs();
  const [opened, setOpened] = useState(false);
  const { held, result } = read;
  const title = kinWatchLogDay(held?.log.day ?? props.day, now);
  if (held === null)
    return AsyncResult.isFailure(result) ? (
      <KinLoadFailed
        variant="card"
        title={KIN_WATCH_COPY.unreadable}
        cause={result}
        onRetry={read.retry}
      />
    ) : (
      <KinWorkLoading label={title} />
    );
  const { log } = held;
  const summary = kinWatchLogDaySummary(log.rows);
  const { onEarlier } = props;
  return (
    <View>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${summary.line}`}
        accessibilityState={{ expanded: opened }}
        onPress={() => setOpened(!opened)}
        className="bg-grouped-card"
      >
        {/* A day Kin did nothing reads grey, so the days it acted stand out. */}
        <ListRowLayout label={title} description={summary.line} disabled={summary.quiet} />
      </RowPressable>
      {held.since === null ? null : <KinWatchLogNoAnswer since={held.since} onRetry={read.retry} />}
      {opened ? (
        <View className="ps-6 bg-grouped-card">
          <KinWatchLogDayRows log={log} open={read.open} empty={null} />
        </View>
      ) : null}
      {onEarlier === undefined ? null : log.earlier === null ? (
        <View className="bg-grouped-card">
          <ListRowLayout label={KIN_WATCH_COPY.noEarlier} disabled />
        </View>
      ) : (
        <ListActionRow label={KIN_WATCH_COPY.earlier} onPress={() => onEarlier(log.earlier!)} />
      )}
    </View>
  );
}

/** A look, opening its thing; or a fold of nothing-new looks that opens to its list. */
function KinWatchLogRowView(props: {
  readonly line: KinWatchLogLine;
  readonly open: (look: KinWatchLogLook) => (() => void) | undefined;
}) {
  const [unfolded, setUnfolded] = useState(false);
  const { row, title, detail } = props.line;
  if (row._tag === "look")
    return <KinWatchLookRow line={props.line} onPress={props.open(row.look)} />;
  const looks = kinWatchLogLines(row.folded.looks.map((look) => ({ _tag: "look", look }) as const));
  return (
    <>
      <ListActionRow label={title} description={detail} onPress={() => setUnfolded(!unfolded)} />
      {unfolded
        ? looks.map((look) => (
            <View
              key={look.row._tag === "look" ? look.row.look.lookId : look.title}
              className="ps-6 bg-grouped-card"
            >
              <KinWatchLookRow
                line={look}
                onPress={look.row._tag === "look" ? props.open(look.row.look) : undefined}
              />
            </View>
          ))
        : null}
    </>
  );
}

function KinWatchLookRow(props: {
  readonly line: KinWatchLogLine;
  readonly onPress: (() => void) | undefined;
}) {
  const { title, detail } = props.line;
  return props.onPress === undefined ? (
    <View className="bg-grouped-card">
      <ListRowLayout label={title} description={detail} />
    </View>
  ) : (
    <ListActionRow label={title} description={detail} onPress={props.onPress} />
  );
}
