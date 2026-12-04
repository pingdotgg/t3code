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
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, plural, part, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { smartCleanup } from "../../state/smartCleanup";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Button, InlineButton } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageContainer } from "../WorkspacePageContainer";

type Bucket = SmartCleanupEntry["bucket"];

const BUCKET_LABELS: Record<Bucket, string> = {
  ready: msg("Ready to settle"),
  needs_you: msg("Needs you"),
  gap: msg("Not proven"),
  changed: msg("Changed since this report"),
  waiting: msg("Waiting"),
};

const ALL = "all";
/** Rows a section mounts at first, and adds with each "Show more". */
const SECTION_PAGE = 50;

/** The read-only Smart cleanup report: which unsettled threads are done, and what the rest need. */
export function SmartCleanupPage() {
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(smartCleanup.viewAtom);
  const hosts = useAtomValue(environmentSummaries.identitiesAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [selectedHost, setHost] = useState(ALL);
  const [selectedProject, setProject] = useState(ALL);
  // Waits are the long tail; decisions stay open.
  const [closed, setClosed] = useState<ReadonlySet<Bucket>>(new Set(["waiting"]));
  // Kept here so a row keeps its evidence open when a check moves it to another section.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [pages, setPages] = useState<Partial<Record<Bucket, number>>>({});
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
    hosts.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const projectKey = (entry: Pick<SmartCleanupEntry, "environmentId" | "row">) =>
    `${entry.environmentId}:${entry.row.projectId}`;
  const projectTitles = new Map(
    projects.map((entry) => [`${entry.environmentId}:${entry.id}`, entry.title]),
  );
  const scannedHosts = view.environments.filter((environment) => environment.status === "scanned");
  // A choice whose selector is gone no longer filters, or its rows could not be brought back.
  const host =
    scannedHosts.length > 1 &&
    scannedHosts.some((environment) => environment.environmentId === selectedHost)
      ? selectedHost
      : ALL;
  const onHost = view.entries.filter((entry) => host === ALL || entry.environmentId === host);
  // Only the selected machine's projects, so the two filters cannot exclude every row.
  const listedProjects = [...new Set(onHost.map(projectKey))].filter((key) =>
    projectTitles.has(key),
  );
  const project =
    listedProjects.length > 1 && listedProjects.includes(selectedProject) ? selectedProject : ALL;
  const shown = onHost.filter((entry) => project === ALL || projectKey(entry) === project);
  // The headline counts what the filters show, so it never contradicts the sections below.
  const count = (bucket: Bucket) => shown.filter((entry) => entry.bucket === bucket).length;
  const scanning = view.scanning;
  // An offline machine still has the feature on: it is named and not counted.
  const anyScan = view.environments.some((environment) => environment.status !== "off");

  const refresh = () => {
    setExpanded(new Set());
    setChecks(new Map());
    for (const environmentId of scannable) {
      appAtomRegistry.refresh(smartCleanup.reportAtom(environmentId));
    }
  };
  return (
    <AppRouteModal label={gt`Smart cleanup`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
            <T>Smart cleanup</T>
          </h1>
          {scannedHosts.length > 1 ? (
            <Select value={host} onValueChange={(value) => setHost(value ?? ALL)}>
              <SelectTrigger
                aria-label={gt`Machine`}
                size="compact"
                variant="ghost"
                className="w-auto min-w-0"
              >
                <SelectValue>{host === ALL ? gt`All machines` : hostLabel(host)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={ALL}>
                  <T>All machines</T>
                </SelectItem>
                {scannedHosts.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {hostLabel(environment.environmentId)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {listedProjects.length > 1 ? (
            <Select value={project} onValueChange={(value) => setProject(value ?? ALL)}>
              <SelectTrigger
                aria-label={gt`Project`}
                size="compact"
                variant="ghost"
                className="w-auto min-w-0"
              >
                <SelectValue>
                  {project === ALL ? gt`All projects` : projectTitles.get(project)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={ALL}>
                  <T>All projects</T>
                </SelectItem>
                {listedProjects.map((key) => (
                  <SelectItem key={key} value={key}>
                    {projectTitles.get(key)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            onClick={refresh}
            aria-label={gt`Scan again`}
            aria-busy={scanning}
            disabled={scanning || scannable.length === 0}
            size="icon-sm"
            variant="ghost"
          >
            <RefreshIcon size="sm" refreshing={scanning} />
          </Button>
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer>
            {!anyScan ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  Smart cleanup is off. Turn it on for a connected machine in{" "}
                  <InlineButton render={<Link to="/settings/labs" />}>Settings, Labs</InlineButton>.
                </T>
              </p>
            ) : (
              <>
                <div className="space-y-1">
                  {scannedHosts.length === 0 ? null : (
                    <>
                      <p className="text-xl font-semibold">
                        {gt`${plural(
                          { count: count("ready") },
                          {
                            one: part`${{ count: count("ready") }} ready to settle.`,
                            other: part`${{ count: count("ready") }} ready to settle.`,
                          },
                        )}`}{" "}
                        {gt`${plural(
                          { count: count("needs_you") },
                          {
                            one: part`${{ count: count("needs_you") }} needs you.`,
                            other: part`${{ count: count("needs_you") }} need you.`,
                          },
                        )}`}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {gt`Threads: ${{ total: shown.length }} · Assessed: ${{
                          assessed: count("ready") + count("needs_you") + count("waiting"),
                        }} · Not proven: ${{ gaps: count("gap") }} · Changed: ${{
                          changed: count("changed"),
                        }}`}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        <T>This report only reads. It changed no thread.</T>
                      </p>
                    </>
                  )}
                  {view.complete && view.environments.length < 2 ? null : (
                    <p className="text-sm text-muted-foreground">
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
                    </p>
                  )}
                </div>

                {view.outdated > 0 ? (
                  <div className="flex items-center gap-3 text-sm">
                    <span>
                      {gt`${plural(
                        { count: view.outdated },
                        {
                          one: part`${{ count: view.outdated }} thread changed after this report.`,
                          other: part`${{ count: view.outdated }} threads changed after this report.`,
                        },
                      )}`}
                    </span>
                    <Button size="compact" variant="outline" disabled={scanning} onClick={refresh}>
                      <T>Scan again</T>
                    </Button>
                  </div>
                ) : null}

                {SMART_CLEANUP_BUCKETS.map((bucket) => {
                  const entries = shown.filter((entry) => entry.bucket === bucket);
                  if (entries.length === 0) return null;
                  // A section stays open for a row whose evidence is open, so a check that
                  // moves the row here does not hide what the user asked to see.
                  const open =
                    !closed.has(bucket) || entries.some((entry) => expanded.has(entry.key));
                  return (
                    <section key={bucket} aria-label={m(BUCKET_LABELS[bucket])}>
                      <button
                        type="button"
                        aria-expanded={open}
                        className="flex w-full cursor-pointer items-center gap-1.5 py-1.5 text-start text-sm font-medium"
                        onClick={() => {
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
                        {open ? (
                          <ChevronDownIcon className="size-4 text-muted-foreground" />
                        ) : (
                          <ChevronRightIcon className="size-4 text-muted-foreground rtl:rotate-180" />
                        )}
                        {m(BUCKET_LABELS[bucket])}
                        <span className="text-muted-foreground tabular-nums">{entries.length}</span>
                      </button>
                      {open ? (
                        <ul className="divide-y border-y">
                          {entries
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
                                  projectTitles.get(projectKey(entry)),
                                  view.environments.length > 1
                                    ? hostLabel(entry.environmentId)
                                    : undefined,
                                ]
                                  .filter((part) => part !== undefined)
                                  .join(" · ")}
                              />
                            ))}
                        </ul>
                      ) : null}
                      {open && entries.length > (pages[bucket] ?? SECTION_PAGE) ? (
                        <Button
                          size="compact"
                          variant="ghost"
                          onClick={() =>
                            setPages({
                              ...pages,
                              [bucket]: (pages[bucket] ?? SECTION_PAGE) + SECTION_PAGE,
                            })
                          }
                        >
                          {gt`Show more`}
                        </Button>
                      ) : null}
                    </section>
                  );
                })}

                {/* An out-of-date report has the "Scan again" line in place of a verdict. */}
                {shown.length === 0 &&
                (scanning || (scannedHosts.length > 0 && view.outdated === 0)) ? (
                  <p className="text-sm text-muted-foreground">
                    {scanning ? <T>Scanning threads.</T> : <T>No unsettled threads.</T>}
                  </p>
                ) : null}
              </>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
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
  const inspect = useAtomCommand(smartCleanup.inspect, { label: "Smart cleanup check" });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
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
    <li className="py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="truncate text-sm font-medium">{row.title}</p>
          <p className="text-sm">
            {changed
              ? gt`This thread changed after it was assessed. Scan again.`
              : (copy.next ?? copy.why)}
          </p>
          <p className="text-xs text-muted-foreground">
            {[
              changed || copy.next === null ? undefined : copy.why,
              changed || subject === undefined
                ? undefined
                : `${subject.repository}#${subject.number}`,
              place === "" ? undefined : place,
            ]
              .filter((part) => part !== undefined)
              .join(" · ")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Button
            size="compact"
            variant="ghost"
            aria-expanded={expanded}
            disabled={scanning && !expanded}
            onClick={toggle}
          >
            <T>Why?</T>
          </Button>
          {copy.next === null || changed ? null : (
            <Button
              size="compact"
              variant="ghost"
              onClick={() =>
                copyToClipboard(
                  [copy.next, subject?.url].filter((part) => part != null).join(" "),
                  undefined,
                )
              }
            >
              {isCopied ? <T>Copied</T> : <T>Copy next step</T>}
            </Button>
          )}
          <Button
            size="compact"
            variant="outline"
            render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(entry)} />}
          >
            <T>Open thread</T>
          </Button>
        </div>
      </div>
      {expanded ? (
        <SmartCleanupEvidence
          entry={entry}
          checking={checking || scanning}
          checkFailed={checkFailed}
          onCheckAgain={() => void check()}
        />
      ) : null}
    </li>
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
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const inspected = useAtomValue(smartCleanup.inspectedThreadAtom(entry.key));
  const { row } = entry;
  const at = (value: DateTime.Utc | string) =>
    formatUpcomingTimestamp(
      typeof value === "string" ? value : DateTime.formatIso(value),
      timestampFormat,
      undefined,
      undefined,
      m,
    );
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
    <div className="mt-2 space-y-2 border-s ps-3 text-sm">
      {checkFailed ? (
        <p className="text-destructive-foreground">
          <T>This check failed. The row can be out of date.</T>
        </p>
      ) : null}
      <SmartCleanupQuote label={gt`Last request`} excerpt={inspected?.request ?? null} at={at} />
      <SmartCleanupQuote label={gt`Last reply`} excerpt={inspected?.reply ?? null} at={at} />
      {row.errorMessage === undefined ? null : (
        <p className="break-words text-destructive-foreground">{row.errorMessage}</p>
      )}
      <ul className="space-y-0.5 text-muted-foreground">
        {facts.map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
        {row.pullRequests.map((pullRequest) => {
          const href = smartCleanupPullRequestHref(pullRequest.url);
          const name = `${pullRequest.repository}#${pullRequest.number}`;
          return (
            <li key={pullRequest.url}>
              {href === null ? (
                name
              ) : (
                <InlineButton
                  tone="muted"
                  render={<a href={href} target="_blank" rel="noopener noreferrer" />}
                >
                  {name}
                </InlineButton>
              )}
              {`: ${pullRequestLine(pullRequest)}`}
            </li>
          );
        })}
      </ul>
      {entry.bucket === "ready" ? (
        <p className="text-muted-foreground">
          <T>
            Settling closes idle terminals, stops actions set to stop, ends pull request watches,
            and can run the project's settle action. Un-settle does not undo these.
          </T>
        </p>
      ) : null}
      <Button size="compact" variant="outline" disabled={checking} onClick={onCheckAgain}>
        {checking ? <T>Checking</T> : <T>Check again</T>}
      </Button>
    </div>
  );
}

function SmartCleanupQuote({
  label,
  excerpt,
  at,
}: {
  readonly label: string;
  readonly excerpt: SmartCleanupExcerpt | null;
  readonly at: (value: DateTime.Utc) => string;
}) {
  if (excerpt === null) return null;
  return (
    <div>
      <p className="text-xs text-muted-foreground">{`${label} · ${at(excerpt.at)}`}</p>
      <p className="line-clamp-5 whitespace-pre-wrap break-words">{excerpt.text}</p>
    </div>
  );
}
