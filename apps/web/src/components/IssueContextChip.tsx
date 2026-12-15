import {
  issueLaunchGapNote,
  issueTrackerName,
  type IssueLaunchContextRecord,
} from "@t3tools/client-runtime/issue-launch";
import { IssueStateType, type IssueState, type IssueTrackerKind } from "@t3tools/contracts";
import { issueExtrasSummary } from "@t3tools/shared/issueLaunch";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import ChatMarkdown from "./ChatMarkdown";
import { cn } from "~/lib/utils";
import { IssueStateIcon, issueTrackerPresentation } from "./issue/issuePresentation";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";

const isStateType = Schema.is(IssueStateType);
const CLOSED_TYPES: ReadonlyArray<string> = ["completed", "canceled", "duplicate"];

interface RelatedSnapshot {
  readonly displayKey: string;
  readonly title: string;
  readonly stateType: string;
}

/** One shape for both record kinds; `linear-issue` is what launches wrote before other trackers. */
function issueSnapshotView(record: IssueLaunchContextRecord) {
  if (record.kind === "issue") {
    return {
      tracker: record.tracker,
      trackerName: record.trackerName,
      displayKey: record.displayKey,
      crumbs: record.containers.map((container) => container.name),
      subIssues: record.subIssues,
      blockedBy: record.blockedBy,
    };
  }
  const related = (
    entries: ReadonlyArray<{ identifier: string; title: string; stateType: string }>,
  ) => entries.map((entry) => ({ ...entry, displayKey: entry.identifier }));
  return {
    tracker: "linear",
    trackerName: issueTrackerName("linear"),
    displayKey: record.identifier,
    crumbs: [record.teamName, record.projectName, record.milestoneName].filter(
      (part): part is string => part !== null && part.length > 0,
    ),
    subIssues: related(record.subIssues),
    blockedBy: record.blockedBy === undefined ? [] : related(record.blockedBy),
  };
}

/**
 * Linear's workflow type draws its glyph; any other tracker's snapshot carries `open`,
 * `completed` or `canceled`, drawn as the open or closed icon.
 */
function snapshotState(tracker: string, type: string, name: string): IssueState {
  if (tracker === "linear" && isStateType(type)) {
    return { category: CLOSED_TYPES.includes(type) ? "closed" : "open", name, type };
  }
  if (type === "open") return { category: "open", name };
  return { category: "closed", name, closeReason: type === "completed" ? "completed" : type };
}

function SnapshotStateIcon(props: {
  readonly tracker: string;
  readonly type: string;
  readonly name: string;
  readonly className?: string;
}) {
  return (
    <IssueStateIcon
      state={snapshotState(props.tracker, props.type, props.name || props.type)}
      className={cn("size-3.5", props.className)}
    />
  );
}

function RelatedSection(props: {
  readonly tracker: string;
  readonly title: string;
  readonly issues: ReadonlyArray<RelatedSnapshot>;
}) {
  if (props.issues.length === 0) return null;
  return (
    <div className="space-y-0.5">
      <div className="text-2xs font-medium text-muted-foreground">{props.title}</div>
      {props.issues.slice(0, 5).map((issue) => (
        <div key={issue.displayKey} className="flex items-center gap-1.5">
          <SnapshotStateIcon
            tracker={props.tracker}
            type={issue.stateType}
            name={issue.stateType}
          />
          <span className="font-mono text-muted-foreground">{issue.displayKey}</span>
          <span className="truncate">{issue.title}</span>
        </div>
      ))}
      {props.issues.length > 5 ? (
        <div className="text-2xs text-muted-foreground">
          <T>
            and <Var>{props.issues.length - 5}</Var> more
          </T>
        </div>
      ) : null}
    </div>
  );
}

function IssuePreview({ record }: { readonly record: IssueLaunchContextRecord }) {
  const gt = useGT();
  const messages = useMessages();
  const view = issueSnapshotView(record);
  const meta = [record.priorityLabel, record.assigneeName].filter(
    (part): part is string => part !== null && part.length > 0,
  );
  const excerpt = record.description.trim().slice(0, 600);
  // Only a generic record can lack these: the tracker does not report them.
  const gapNote =
    record.kind === "issue"
      ? issueLaunchGapNote(
          {
            tracker: record.tracker as IssueTrackerKind,
            subIssues: record.subIssues === undefined ? undefined : [],
            blockedBy: record.blockedBy === undefined ? undefined : [],
          },
          messages,
        )
      : null;
  const tracker = view.trackerName;
  return (
    <div className="w-96 max-w-full space-y-2 p-3 text-xs">
      {view.crumbs.length > 0 ? (
        <div className="truncate text-2xs text-muted-foreground">{view.crumbs.join(" › ")}</div>
      ) : null}
      <div className="flex items-start gap-1.5">
        <SnapshotStateIcon
          tracker={view.tracker}
          type={record.stateType}
          name={record.stateName}
          className="mt-0.5"
        />
        <div className="min-w-0">
          <div className="font-medium text-foreground">
            <span className="font-mono text-muted-foreground">{view.displayKey}</span>{" "}
            {record.title}
          </div>
          <div className="text-muted-foreground">{[record.stateName, ...meta].join(" · ")}</div>
        </div>
      </div>
      {record.labels.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {record.labels.map((label) => (
            <span
              key={label}
              className="rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground"
            >
              {label}
            </span>
          ))}
        </div>
      ) : null}
      {excerpt ? (
        <div className="max-h-32 overflow-hidden text-foreground [mask-image:linear-gradient(to_bottom,black_70%,transparent)]">
          <ChatMarkdown text={excerpt} cwd={undefined} />
        </div>
      ) : null}
      <RelatedSection
        tracker={view.tracker}
        title={gt`Sub-issues (${{ count: view.subIssues?.length ?? 0 }})`}
        issues={view.subIssues ?? []}
      />
      <RelatedSection
        tracker={view.tracker}
        title={gt`Blocked by (${{ count: view.blockedBy?.length ?? 0 }})`}
        issues={view.blockedBy ?? []}
      />
      {record.comments.length > 0 ? (
        <div className="space-y-0.5">
          <div className="text-2xs font-medium text-muted-foreground">
            <T>
              Comments (<Var>{record.comments.length}</Var>)
            </T>
          </div>
          {record.comments.slice(-2).map((comment) => (
            <div key={comment.createdAt + (comment.author ?? "")} className="line-clamp-2">
              <span className="font-medium">
                {comment.author ?? gt({ context: "comment author" })`Unknown`}
              </span>{" "}
              <span className="text-muted-foreground">{comment.body.trim()}</span>
            </div>
          ))}
        </div>
      ) : null}
      {gapNote !== null ? <div className="text-2xs text-muted-foreground">{gapNote}</div> : null}
      <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
        <span>
          <T>
            Snapshot taken when attached; later edits in <Var>{tracker}</Var> are not included.
          </T>
        </span>
        <a
          href={record.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex shrink-0 items-center gap-1 text-foreground hover:underline"
        >
          <ExternalLinkIcon aria-hidden className="size-3" />
          <T>
            Open in <Var>{tracker}</Var>
          </T>
        </a>
      </div>
    </div>
  );
}

/** Inline chip for an attached issue from any tracker, with a hover card of what the agent reads. */
export function IssueContextChip(props: {
  record: IssueLaunchContextRecord;
  copyMarkdown?: string;
}) {
  const { record } = props;
  const gt = useGT();
  const view = issueSnapshotView(record);
  const { Icon } = issueTrackerPresentation(view.tracker);
  const extras = issueExtrasSummary({ subIssues: view.subIssues, comments: record.comments });
  return (
    <PreviewCard>
      <PreviewCardTrigger
        delay={200}
        render={
          <ContextChip
            kind={record.kind}
            tabIndex={0}
            render={<a href={record.url} target="_blank" rel="noreferrer" />}
            aria-label={gt`${{ tracker: view.trackerName }} issue, ${{ identifier: view.displayKey }}: ${{ title: record.title }}`}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            <Icon className="size-[1em]" />
            <ContextChipLabel>{`${view.displayKey} · ${record.title}`}</ContextChipLabel>
            {extras ? (
              <span className="shrink-0 pl-1 font-normal text-muted-foreground">{extras}</span>
            ) : null}
          </ContextChip>
        }
      />
      <PreviewCardPopup side="top" align="start">
        <IssuePreview record={record} />
      </PreviewCardPopup>
    </PreviewCard>
  );
}
