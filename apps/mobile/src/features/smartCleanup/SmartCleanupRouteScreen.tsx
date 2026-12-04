import { useAtomValue } from "@effect/atom-react";
import {
  SMART_CLEANUP_BUCKETS,
  smartCleanupNeedsPullRequestRefresh,
  type SmartCleanupEntry,
} from "@t3tools/client-runtime/state/smart-cleanup";
import { smartCleanupReasonCopy } from "@t3tools/client-runtime/state/smart-cleanup-copy";
import type { SmartCleanupExcerpt, SmartCleanupPullRequest } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clipboard from "expo-clipboard";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { environmentProjects } from "../../state/projects";
import { smartCleanup } from "../../state/smartCleanup";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { formatMessageTimestamp } from "../threads/messageTimestamp";
import { useOpenThread } from "../threads/thread-inspector-navigation";

type Bucket = SmartCleanupEntry["bucket"];

const BUCKET_LABELS: Record<Bucket, string> = {
  ready: msg("Ready to settle"),
  needs_you: msg("Needs you"),
  gap: msg("Not proven"),
  changed: msg("Changed since this report"),
  waiting: msg("Waiting"),
};

const at = (value: DateTime.Utc | string) =>
  formatMessageTimestamp(typeof value === "string" ? value : DateTime.formatIso(value));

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
  const toggleExpanded = (key: string) => {
    const next = new Set(expanded);
    if (!next.delete(key)) next.add(key);
    setExpanded(next);
  };

  const hostLabel = (environmentId: string) =>
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const projectTitles = new Map(
    projects.map((entry) => [`${entry.environmentId}:${entry.id}`, entry.title]),
  );
  const scanning = view.environments.some((environment) => environment.status === "scanning");
  // An offline machine still has the feature on: it is named and not counted.
  const anyScan = view.environments.some((environment) => environment.status !== "off");
  const refresh = () => {
    for (const environmentId of appAtomRegistry.get(smartCleanup.scannedEnvironmentIdsAtom)) {
      appAtomRegistry.refresh(smartCleanup.reportAtom(environmentId));
    }
  };
  return (
    <SettingsScreen
      title={gt`Smart cleanup`}
      refresh={{
        accessibilityLabel: gt`Scan again`,
        onPress: refresh,
        disabled: scanning || !anyScan,
      }}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!anyScan ? (
          <Text className="text-sm text-foreground-muted">
            {gt`Smart cleanup is off. Turn it on for a connected machine in Settings, Labs.`}
          </Text>
        ) : (
          <>
            <View className="gap-1">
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
              const open = !closed.has(bucket);
              return (
                <View key={bucket} className="gap-1">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open }}
                    className="flex-row items-center gap-2 py-1.5 active:opacity-70"
                    onPress={() => {
                      const next = new Set(closed);
                      if (!next.delete(bucket)) next.add(bucket);
                      setClosed(next);
                    }}
                  >
                    <Text className="font-t3-medium text-foreground">
                      {m(BUCKET_LABELS[bucket])}
                    </Text>
                    <Text className="text-foreground-muted">{entries.length}</Text>
                  </Pressable>
                  {open
                    ? entries.map((entry) => (
                        <SmartCleanupRowView
                          key={entry.key}
                          entry={entry}
                          expanded={expanded}
                          onToggleExpanded={toggleExpanded}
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
                </View>
              );
            })}

            {view.total === 0 &&
            view.environments.some(
              (environment) =>
                environment.status === "scanning" || environment.status === "scanned",
            ) ? (
              <Text className="text-sm text-foreground-muted">
                {scanning ? gt`Scanning threads.` : gt`No unsettled threads.`}
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function SmartCleanupRowView({
  entry,
  expanded: expandedKeys,
  onToggleExpanded,
  place,
}: {
  readonly entry: SmartCleanupEntry;
  readonly expanded: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  /** Parent thread, project and machine. */
  readonly place: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const inspect = useAtomCommand(smartCleanup.inspect, { label: "Smart cleanup check" });
  const [checking, setChecking] = useState(false);
  const { row } = entry;
  const expanded = expandedKeys.has(entry.key);
  const copy = smartCleanupReasonCopy(row.reason, m);
  const changed = entry.bucket === "changed";
  const nextStep = copy.next;

  const check = async (refreshPullRequests: boolean) => {
    setChecking(true);
    await inspect({
      environmentId: entry.environmentId,
      input: { threadId: entry.threadId, refreshPullRequests },
    });
    setChecking(false);
  };
  const toggle = () => {
    onToggleExpanded(entry.key);
    // Opening the proof reads the row again, so a verdict is never older than its evidence.
    if (!expanded) void check(smartCleanupNeedsPullRequestRefresh(row, Date.now()));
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
        {[changed || nextStep === null ? undefined : copy.why, place === "" ? undefined : place]
          .filter((value) => value !== undefined)
          .join(" · ")}
      </Text>
      <View className="flex-row flex-wrap items-center gap-x-4 pt-1">
        <Button
          tone="text"
          size="compact"
          label={gt`Why?`}
          accessibilityHint={gt`Shows the evidence for this row`}
          onPress={toggle}
        />
        {nextStep === null || changed ? null : (
          <Button
            tone="text"
            size="compact"
            label={gt`Copy next step`}
            onPress={() => void Clipboard.setStringAsync(nextStep).catch(() => undefined)}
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
          checking={checking}
          onCheckAgain={() => void check(true)}
        />
      ) : null}
    </View>
  );
}

function SmartCleanupEvidence({
  entry,
  checking,
  onCheckAgain,
}: {
  readonly entry: SmartCleanupEntry;
  readonly checking: boolean;
  readonly onCheckAgain: () => void;
}) {
  const gt = useGT();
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
      ? gt`Snoozed until ${{ time: at(row.reasonAt) }}`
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
      <SmartCleanupQuote label={gt`Your last message`} excerpt={inspected?.request ?? null} />
      <SmartCleanupQuote label={gt`Last reply`} excerpt={inspected?.reply ?? null} />
      {row.errorMessage === undefined ? null : (
        <Text className="text-sm text-danger-foreground">{row.errorMessage}</Text>
      )}
      {facts.map((fact) => (
        <Text key={fact} className="text-sm text-foreground-muted">
          {fact}
        </Text>
      ))}
      {row.pullRequests.map((pullRequest) => (
        <Text
          key={pullRequest.url}
          accessibilityRole="link"
          className="text-sm text-foreground-muted"
          onPress={() => void Linking.openURL(pullRequest.url).catch(() => undefined)}
        >
          {`${pullRequest.repository}#${pullRequest.number}: ${pullRequestLine(pullRequest)}`}
        </Text>
      ))}
      {entry.bucket === "ready" ? (
        <Text className="text-sm text-foreground-muted">
          {row.settleRunsScript
            ? gt`Settling closes idle terminals, stops actions set to stop, and ends pull request watches. This project also runs its settle action in the worktree. Un-settle does not undo these.`
            : gt`Settling closes idle terminals, stops actions set to stop, and ends pull request watches. Un-settle does not undo these.`}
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
