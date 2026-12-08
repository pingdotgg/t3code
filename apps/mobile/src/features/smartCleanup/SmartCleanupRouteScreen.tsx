import { useAtomValue } from "@effect/atom-react";
import {
  finishSmartCleanupCheck,
  SMART_CLEANUP_BUCKETS,
  type SmartCleanupCheckState,
  type SmartCleanupCheckStates,
  type SmartCleanupEntry,
  smartCleanupPullRequestHref,
  startSmartCleanupCheck,
} from "@t3tools/client-runtime/state/smart-cleanup";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { smartCleanupReasonCopy } from "@t3tools/client-runtime/state/smart-cleanup-copy";
import type { SmartCleanupExcerpt, SmartCleanupPullRequest } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clipboard from "expo-clipboard";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { environmentProjects } from "../../state/projects";
import { smartCleanup } from "../../state/smartCleanup";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenThread } from "../threads/thread-inspector-navigation";

type Bucket = SmartCleanupEntry["bucket"];

const BUCKET_LABELS: Record<Bucket, string> = {
  ready: msg("Ready to settle"),
  needs_you: msg("Needs you"),
  gap: msg("Not proven"),
  changed: msg("Changed since this report"),
  waiting: msg("Waiting"),
};

/** Rows a section mounts at first, and adds with each "Show more". */
const SECTION_PAGE = 50;

/** Times in the app's formatting locale and the system clock style, as chat shows them. */
const useTimeLabel = () => {
  const format = useMessageTimeFormatter();
  return (value: DateTime.Utc | string) =>
    format(typeof value === "string" ? value : DateTime.formatIso(value));
};

/** The read-only Smart cleanup report: which unsettled threads are done, and what the rest need. */
export function SmartCleanupRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const view = useAtomValue(smartCleanup.viewAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const { environments } = useEnvironments();
  // Waits are the long tail; decisions stay open.
  const [closed, setClosed] = useState<ReadonlySet<Bucket>>(new Set(["waiting"]));
  // Kept here so a row keeps its evidence open when a check moves it to another section.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [pages, setPages] = useState<Partial<Record<Bucket, number>>>({});
  // The first scan and a scan from a button do not show the pull indicator.
  const [pulled, setPulled] = useState(false);
  const [wasScanning, setWasScanning] = useState(false);
  // Kept here too: a check can move its row to another section, which mounts the row again.
  const [checks, setChecks] = useState<SmartCleanupCheckStates>(new Map());
  const checkTurns = useRef(0);
  const startCheck = (key: string) => {
    checkTurns.current += 1;
    const turn = checkTurns.current;
    setChecks((current) => startSmartCleanupCheck(current, key, turn));
    return turn;
  };
  const finishCheck = (key: string, turn: number, failed: boolean) =>
    setChecks((current) => finishSmartCleanupCheck(current, key, turn, failed));
  const scannable = useAtomValue(smartCleanup.scannedEnvironmentIdsAtom);
  const toggleExpanded = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const hostLabel = (environmentId: string) =>
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const projectTitles = new Map(
    projects.map((entry) => [`${entry.environmentId}:${entry.id}`, entry.title]),
  );
  const scanning = view.scanning;
  // A scan that ends takes the pull indicator with it, so a later scan does not show it again.
  if (wasScanning !== scanning) {
    setWasScanning(scanning);
    if (!scanning) setPulled(false);
  }
  const anyScanned = view.environments.some((environment) => environment.status === "scanned");
  // An offline machine still has the feature on: it is named and not counted.
  const anyScan = view.environments.some((environment) => environment.status !== "off");
  const scan = (byPull: boolean) => {
    setPulled(byPull);
    setExpanded(new Set());
    setChecks(new Map());
    for (const environmentId of scannable) {
      appAtomRegistry.refresh(smartCleanup.reportAtom(environmentId));
    }
  };
  const refresh = () => scan(false);
  // The header button is not on every platform, and the "Scan again" line shows only for a
  // report that is out of date. A pull also retries a scan that failed.
  const pullToScan = () => {
    // A second scan on top of one in progress would mark unchanged rows as changed.
    if (!scanning) scan(true);
  };
  return (
    <SettingsScreen
      title={gt`Smart cleanup`}
      refresh={{
        accessibilityLabel: gt`Scan again`,
        onPress: refresh,
        disabled: scanning || scannable.length === 0,
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          scannable.length > 0 ? (
            <RefreshControl refreshing={pulled && scanning} onRefresh={pullToScan} />
          ) : undefined
        }
      >
        {!anyScan ? (
          <Text className="text-sm text-foreground-muted">
            {gt`Smart cleanup is off. Turn it on for a connected machine in Settings, Labs.`}
          </Text>
        ) : (
          <>
            <View className="gap-1">
              {anyScanned ? (
                <>
                  <Text textRole="title" className="font-t3-bold text-foreground">
                    {gt`${plural(
                      { count: view.counts.ready },
                      {
                        one: part`${{ count: view.counts.ready }} ready to settle.`,
                        other: part`${{ count: view.counts.ready }} ready to settle.`,
                      },
                    )}`}{" "}
                    {gt`${plural(
                      { count: view.counts.needs_you },
                      {
                        one: part`${{ count: view.counts.needs_you }} needs you.`,
                        other: part`${{ count: view.counts.needs_you }} need you.`,
                      },
                    )}`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`Threads: ${{ total: view.total }} · Assessed: ${{
                      assessed: view.counts.ready + view.counts.needs_you + view.counts.waiting,
                    }} · Not proven: ${{ gaps: view.counts.gap }} · Changed: ${{
                      changed: view.counts.changed,
                    }}`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`This report only reads. It changed no thread.`}
                  </Text>
                </>
              ) : null}
              {view.complete && view.environments.length < 2 ? null : (
                <Text className="text-sm text-foreground-muted">
                  {view.environments
                    .map((environment) => {
                      const name = hostLabel(environment.environmentId);
                      switch (environment.status) {
                        case "scanned":
                          return `${name}: ${environment.threadCount}`;
                        case "scanning":
                          return gt`${{ name }}: scanning`;
                        case "failed":
                          return gt`${{ name }}: could not be read, not counted`;
                        case "offline":
                          return gt`${{ name }}: offline, not counted`;
                        case "off":
                          return gt`${{ name }}: off in Labs, not counted`;
                      }
                    })
                    .join(" · ")}
                </Text>
              )}
            </View>

            {view.outdated > 0 ? (
              <View className="gap-2">
                <Text className="text-sm text-foreground">
                  {gt`${plural(
                    { count: view.outdated },
                    {
                      one: part`${{ count: view.outdated }} thread changed after this report.`,
                      other: part`${{ count: view.outdated }} threads changed after this report.`,
                    },
                  )}`}
                </Text>
                <Button
                  size="compact"
                  label={gt`Scan again`}
                  loading={scanning}
                  onPress={refresh}
                />
              </View>
            ) : null}

            {SMART_CLEANUP_BUCKETS.map((bucket) => {
              const entries = view.entries.filter((entry) => entry.bucket === bucket);
              if (entries.length === 0) return null;
              // A section stays open for a row whose evidence is open, so a check that moves
              // the row here does not hide what the user asked to see.
              const open = !closed.has(bucket) || entries.some((entry) => expanded.has(entry.key));
              return (
                <View key={bucket} className="gap-1">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open }}
                    className="flex-row items-center gap-2 py-1.5 active:opacity-70"
                    onPress={() => {
                      const next = new Set(closed);
                      if (open) next.add(bucket);
                      else next.delete(bucket);
                      setClosed(next);
                      if (open) {
                        const keys = new Set(entries.map((entry) => entry.key));
                        setExpanded(
                          (current) => new Set([...current].filter((key) => !keys.has(key))),
                        );
                      }
                    }}
                  >
                    <SymbolView
                      name={open ? "chevron.down" : "chevron.right"}
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text className="font-t3-medium text-foreground">
                      {m(BUCKET_LABELS[bucket])}
                    </Text>
                    <Text className="text-foreground-muted">{entries.length}</Text>
                  </Pressable>
                  {open
                    ? entries
                        // A row with open evidence stays listed past the page.
                        .filter(
                          (entry, index) =>
                            index < (pages[bucket] ?? SECTION_PAGE) || expanded.has(entry.key),
                        )
                        .map((entry) => (
                          <SmartCleanupRowView
                            key={entry.key}
                            entry={entry}
                            expanded={expanded}
                            onToggleExpanded={toggleExpanded}
                            scanning={scanning}
                            checkState={checks.get(entry.key)}
                            onCheckStart={startCheck}
                            onCheckEnd={finishCheck}
                            place={[
                              entry.parentTitle === null
                                ? undefined
                                : gt`Part of ${{ parent: entry.parentTitle }}`,
                              projectTitles.get(`${entry.environmentId}:${entry.row.projectId}`),
                              view.environments.length > 1
                                ? hostLabel(entry.environmentId)
                                : undefined,
                            ]
                              .filter((value) => value !== undefined)
                              .join(" · ")}
                          />
                        ))
                    : null}
                  {open && entries.length > (pages[bucket] ?? SECTION_PAGE) ? (
                    <Button
                      tone="text"
                      size="compact"
                      label={gt`Show more`}
                      onPress={() =>
                        setPages({
                          ...pages,
                          [bucket]: (pages[bucket] ?? SECTION_PAGE) + SECTION_PAGE,
                        })
                      }
                    />
                  ) : null}
                </View>
              );
            })}

            {/* An out-of-date report has the "Scan again" line in place of a verdict. */}
            {view.total === 0 && (scanning || (anyScanned && view.outdated === 0)) ? (
              <Text className="text-sm text-foreground-muted">
                {scanning ? gt`Scanning threads.` : gt`No unsettled threads.`}
              </Text>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function SmartCleanupRowView({
  entry,
  expanded: expandedKeys,
  onToggleExpanded,
  place,
  scanning,
  checkState,
  onCheckStart,
  onCheckEnd,
}: {
  readonly entry: SmartCleanupEntry;
  readonly expanded: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  readonly checkState: SmartCleanupCheckState | undefined;
  /** Returns the turn to pass to `onCheckEnd`. */
  readonly onCheckStart: (key: string) => number;
  readonly onCheckEnd: (key: string, turn: number, failed: boolean) => void;
  /** Parent thread, project and machine. */
  readonly place: string;
  /** A check started now would be for the report this scan replaces, so none starts. */
  readonly scanning: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const inspect = useAtomCommand(smartCleanup.inspect, { label: "Smart cleanup check" });
  const checking = (checkState?.pending.length ?? 0) > 0;
  const checkFailed = checkState?.failed ?? false;
  const { row } = entry;
  const expanded = expandedKeys.has(entry.key);
  const copy = smartCleanupReasonCopy(row.reason, m);
  // With several linked pull requests, the one the next step is about.
  const subject = row.pullRequests.find(
    (pullRequest) => pullRequest.url === row.reasonPullRequestUrl,
  );
  const changed = entry.bucket === "changed";
  const nextStep = copy.next;

  // Reads the thread again, and its unmerged pull requests from their host.
  const check = async () => {
    const turn = onCheckStart(entry.key);
    const result = await inspect({
      environmentId: entry.environmentId,
      input: { threadId: entry.threadId },
    });
    // A failed check leaves the old verdict on the row, so the row says so.
    onCheckEnd(entry.key, turn, result._tag === "Failure");
  };
  const toggle = () => {
    onToggleExpanded(entry.key);
    // Opening the proof reads the row again, so a verdict is never older than its evidence.
    if (!expanded) void check();
  };

  return (
    <View className="gap-1 border-t border-separator py-3">
      <Text className="font-t3-medium text-foreground" numberOfLines={2}>
        {row.title}
      </Text>
      <Text className="text-sm text-foreground">
        {changed
          ? gt`This thread changed after it was assessed. Scan again.`
          : (nextStep ?? copy.why)}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {[
          changed || nextStep === null ? undefined : copy.why,
          changed || subject === undefined ? undefined : `${subject.repository}#${subject.number}`,
          place === "" ? undefined : place,
        ]
          .filter((value) => value !== undefined)
          .join(" · ")}
      </Text>
      <View className="flex-row flex-wrap items-center gap-x-4 pt-1">
        <Button
          tone="text"
          size="compact"
          label={gt`Why?`}
          accessibilityHint={gt`Shows the evidence for this row`}
          disabled={scanning && !expanded}
          onPress={toggle}
        />
        {nextStep === null || changed ? null : (
          <Button
            tone="text"
            size="compact"
            label={gt`Copy next step`}
            onPress={() =>
              void Clipboard.setStringAsync(
                subject === undefined ? nextStep : `${nextStep} ${subject.url}`,
              ).catch(() => undefined)
            }
          />
        )}
        <Button
          tone="text"
          size="compact"
          label={gt`Open thread`}
          onPress={() =>
            openThread({
              environmentId: String(entry.environmentId),
              threadId: String(entry.threadId),
            })
          }
        />
      </View>
      {expanded ? (
        <SmartCleanupEvidence
          entry={entry}
          checking={checking || scanning}
          checkFailed={checkFailed}
          onCheckAgain={() => void check()}
        />
      ) : null}
    </View>
  );
}

function SmartCleanupEvidence({
  entry,
  checking,
  checkFailed,
  onCheckAgain,
}: {
  readonly entry: SmartCleanupEntry;
  readonly checking: boolean;
  readonly checkFailed: boolean;
  readonly onCheckAgain: () => void;
}) {
  const gt = useGT();
  const at = useTimeLabel();
  const inspected = useAtomValue(smartCleanup.inspectedThreadAtom(entry.key));
  const { row } = entry;
  const pullRequestLine = (pullRequest: SmartCleanupPullRequest) => {
    const read = pullRequest.observedAt === null ? null : at(pullRequest.observedAt);
    const ended = pullRequest.endedAt === null ? null : at(pullRequest.endedAt);
    if (pullRequest.state === null || read === null) return gt`not read from the host`;
    if (pullRequest.state === "open") return gt`open, read ${{ read }}`;
    if (ended === null) {
      return pullRequest.state === "merged"
        ? gt`merged, read ${{ read }}`
        : gt`closed, read ${{ read }}`;
    }
    return pullRequest.state === "merged"
      ? gt`merged ${{ ended }}, read ${{ read }}`
      : gt`closed ${{ ended }}, read ${{ read }}`;
  };
  const facts = [
    // The quoted request and reply carry these times once they load.
    row.requestAt === null || inspected?.request != null
      ? null
      : gt`Last request: ${{ time: at(row.requestAt) }}`,
    row.resultAt === null || inspected?.reply != null
      ? null
      : gt`Last run ended: ${{ time: at(row.resultAt) }}`,
    row.reason === "snoozed" && row.reasonAt !== null
      ? isIndefiniteSnooze(DateTime.formatIso(row.reasonAt))
        ? gt`Snoozed until you wake it`
        : gt`Snoozed until ${{ time: at(row.reasonAt) }}`
      : null,
    (row.reason === "usage_limit" || row.reason === "usage_limit_reset") && row.reasonAt !== null
      ? gt`The limit resets ${{ time: at(row.reasonAt) }}`
      : null,
    row.protections.includes("pinned") ? gt`You pinned this thread.` : null,
    row.protections.includes("never_auto_settle") ? gt`Auto-settle is off for this thread.` : null,
    row.protections.includes("reactivated") ? gt`You moved this thread back to Active.` : null,
  ].filter((fact) => fact !== null);

  return (
    <View className="gap-2 border-s border-separator ps-3 pt-1">
      {checkFailed ? (
        <Text className="text-sm text-danger-foreground">
          {gt`This check failed. The row can be out of date.`}
        </Text>
      ) : null}
      <SmartCleanupQuote label={gt`Last request`} excerpt={inspected?.request ?? null} />
      <SmartCleanupQuote label={gt`Last reply`} excerpt={inspected?.reply ?? null} />
      {row.errorMessage === undefined ? null : (
        <Text className="text-sm text-danger-foreground">{row.errorMessage}</Text>
      )}
      {facts.map((fact) => (
        <Text key={fact} className="text-sm text-foreground-muted">
          {fact}
        </Text>
      ))}
      {row.pullRequests.map((pullRequest) => {
        const href = smartCleanupPullRequestHref(pullRequest.url);
        return (
          <Text
            key={pullRequest.url}
            accessibilityRole={href === null ? "text" : "link"}
            className="text-sm text-foreground-muted"
            {...(href === null
              ? {}
              : { onPress: () => void Linking.openURL(href).catch(() => undefined) })}
          >
            {`${pullRequest.repository}#${pullRequest.number}: ${pullRequestLine(pullRequest)}`}
          </Text>
        );
      })}
      {entry.bucket === "ready" ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Settling closes idle terminals, stops actions set to stop, ends pull request watches, and can run the project's settle action. Un-settle does not undo these.`}
        </Text>
      ) : null}
      <Button size="compact" label={gt`Check again`} loading={checking} onPress={onCheckAgain} />
    </View>
  );
}

function SmartCleanupQuote({
  label,
  excerpt,
}: {
  readonly label: string;
  readonly excerpt: SmartCleanupExcerpt | null;
}) {
  const at = useTimeLabel();
  if (excerpt === null) return null;
  return (
    <View>
      <Text className="text-xs text-foreground-muted">{`${label} · ${at(excerpt.at)}`}</Text>
      <Text className="text-sm text-foreground" numberOfLines={5}>
        {excerpt.text}
      </Text>
    </View>
  );
}
